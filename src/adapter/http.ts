/**
 * 宿主 HTTP 路由（Client 面板的数据通路 + 诊断入口）。
 *
 * **为什么走 HTTP 而不是 DSH Remote**（实测结论，DSH 0.1.5-rc.2）：
 * 三方包**无法新增** `ctx.remote.<ns>` 命名空间 —— 客户端可见的命名空间集合是
 * `@deepseek-ai/dsh-api-remotes` 里一份**构建期硬编码的导入清单**（15 个
 * `TYPERT_REMOTE` 贡献），且生成器 `@deepseek-ai/dsh-typert-generator` 未随发行版安装。
 * 而宿主 HTTP 路由是公开 API，且第三方 UI 插件 `dshmarket` 正是这么做的（26 条路由）。
 *
 * 客户端侧用 `new URL(relative, document.baseURI)` 解析，避免反代前缀丢失（见 `client/api.ts`）。
 *
 * 路由一览：
 * | 方法 | 路径 | 用途 |
 * |---|---|---|
 * | GET | `/pm/board` | 看板快照（面板主数据） |
 * | GET | `/pm/projects` | 项目列表 |
 * | DELETE | `/pm/projects` | 删除一个项目（两阶段；不允许删当前绑定的那个） |
 * | GET | `/pm/audit` | 最近写入审计 |
 * | GET | `/pm/health` | 存活与存储路线 |
 * | POST | `/pm/ai/estimate` | AI 建树成本预估（不调模型） |
 * | POST | `/pm/ai/build` | AI 建树（异步：立即回 started，结果走看板 `aiLastBuild`） |
 * | POST | `/pm/ai/repair` | AI 审树（**只提议、不执行**；面板"AI 审树"入口用） |
 * | POST | `/pm/node/action` | 节点菜单动作（FR-50–58b 的面板路径） |
 * | POST | `/pm/branch/remove` | 整枝删除（先 preview 后确认） |
 * | GET | `/pm/snapshots` | 某节点可用的回滚点（`?nodeId=`；菜单要列出快照） |
 * | POST | `/pm/rollback` | 回滚 / 整枝回滚（先 preview 后确认；面板路径） |
 * | GET | `/pm/settings` | 当前生效的设置 + 哪些字段被用户改过 |
 * | POST | `/pm/settings` | 改设置（走官方 `settings.update()`，非法值被拒） |
 * | GET | `/pm/handoffs` | 交接文档清单 |
 * | GET | `/pm/debug` | **诊断页**（HTML；`?format=json` 给机器，`?format=json` 便于脚本） |
 * | GET | `/pm/debug/logs` | 诊断记录（JSON） |
 * | POST | `/pm/debug/client` | 客户端 bundle 上报自我描述 |
 */

import type { Context } from '@deepseek-ai/cordis';

import type { CapabilityReport } from './capabilities.ts';
import { debugBus, type ClientSelfReport, type PluginSelfReport } from './debug.ts';
import { alertsOf, type BoardAlerts } from './alerts.ts';
import { siblingRefOverlaps } from '../domain/refs-overlap.ts';
import { describeConsolidation, planConsolidation } from '../domain/consolidate.ts';
import { HOST_BATCH } from '../shared/build.ts';
import { readPluginRegistry, type RegistryView } from './registry.ts';
import type { ProjectService } from '../service.ts';

/**
 * 校验客户端上报的"面板作用域"形状（0.3.2）。
 *
 * 只做形状校验、不加工内容：这一段是**客户端的自述**，宿主的职责是如实存档并显示，
 * 而不是替它解释。形状不对就整个丢掉（宁可 `scope` 缺失，也不要存一条半真半假的记录）。
 */
function isClientScope(value: unknown): value is NonNullable<ClientSelfReport['scope']> {
  if (typeof value !== 'object' || value === null) return false;
  const scope = value as Record<string, unknown>;
  if (typeof scope['workspaceCount'] !== 'number') return false;
  const hooks = scope['hooks'];
  if (typeof hooks !== 'object' || hooks === null) return false;
  const hookRecord = hooks as Record<string, unknown>;
  for (const key of ['workspaces', 'sessions']) {
    if (typeof hookRecord[key] !== 'boolean') return false;
  }
  return true;
}

/** 从 body 或 query 里取会话 id（面板会带上它来精确解析工作区根）。 */
function readSessionId(body: string, params: URLSearchParams): string | undefined {
  const fromQuery = params.get('sessionId');
  if (fromQuery !== null && fromQuery !== '') return fromQuery;
  if (body === '') return undefined;
  try {
    const parsed = JSON.parse(body) as { sessionId?: unknown };
    return typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
      ? parsed.sessionId
      : undefined;
  } catch {
    return undefined;
  }
}

/** 面板与诊断路由前缀。 */
export const ROUTE_PREFIX = '/pm';

/** 设置命名空间（与 `src/index.ts` 注册的一致）。 */
const SETTINGS_NAMESPACE = 'project-manager';

/**
 * 官方 `SettingsScope` 的最小面（owner 句柄）。
 *
 * 由 `index.ts` 在注册设置命名空间时拿到并**显式传进来** —— 不用"从 ctx 上摸一个约定属性"，
 * 那种隐式约定一旦改名就是静默失效。
 */
export interface SettingsScopeLike {
  get(): unknown;
  update(patch: object): Promise<void>;
  replace(section: object): Promise<void>;
}

/** 全部路由（诊断页与自我描述都展示它）。 */
export const ROUTES: readonly string[] = [
  'GET /pm/board',
  'GET /pm/projects',
  'DELETE /pm/projects',
  'GET /pm/audit',
  'GET /pm/health',
  'POST /pm/ai/estimate',
  'POST /pm/ai/build',
  'POST /pm/ai/cancel',
  'POST /pm/node/action',
  'POST /pm/roots/merge',
  'POST /pm/branch/remove',
  'GET /pm/snapshots',
  'POST /pm/rollback',
  'GET /pm/settings',
  'POST /pm/settings',
  'GET /pm/handoffs',
  'GET /pm/debug',
  'GET /pm/debug/logs',
  'POST /pm/debug/client',
];

/** 宿主 web 服务器的最小接口形态（避免耦合具体包类型）。 */
interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix';
    path: string;
    handler: (req: unknown, res: ResponseLike) => void | Promise<void>;
  }): () => void;
}

interface ResponseLike {
  writeHead(status: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

function webServerOf(ctx: Context): WebServerLike | undefined {
  try {
    const value = (ctx as unknown as { get?: (key: string) => unknown }).get?.('webServer');
    if (value && typeof (value as WebServerLike).register === 'function') {
      return value as WebServerLike;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 诊断状态：宿主自我描述 + 客户端上报（路由注册后仍可更新）。 */
export interface DebugState {
  report: PluginSelfReport;
  client?: ClientSelfReport;
  requestCount: number;
  lastRequestAt?: string;
  lastPaths: string[];
}

export interface RouteRegistration {
  dispose: () => void;
  state: DebugState;
}

/**
 * 注册面板数据与诊断路由。
 *
 * @returns 卸载函数与可更新的诊断状态；宿主没有 webServer 时返回 `undefined`
 *          （面板将显示"数据通道不可用"，而不是让插件加载失败 —— §19.4 不变量）。
 */
export function registerRoutes(
  ctx: Context,
  service: ProjectService,
  capabilities: CapabilityReport,
  report: PluginSelfReport,
  /** 设置 owner 句柄（`index.ts` 注册时拿到）。拿不到时设置路由如实回 409。 */
  settingsScope?: SettingsScopeLike,
): RouteRegistration | undefined {
  const webServer = webServerOf(ctx);
  if (!webServer) {
    debugBus.warn('http', 'ctx.webServer 不可用：面板与诊断路由未注册');
    return undefined;
  }

  const state: DebugState = { report, requestCount: 0, lastPaths: [] };

  const sendJson = (res: ResponseLike, status: number, payload: unknown): void => {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  };

  const sendHtml = (res: ResponseLike, status: number, html: string): void => {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(html);
  };

  const dispose = webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      const request = req as {
        url?: unknown;
        method?: unknown;
        on?: unknown;
        headers?: unknown;
      };
      const url = typeof request.url === 'string' ? request.url : '';
      const method = typeof request.method === 'string' ? request.method : 'GET';
      const [path = '', query = ''] = url.split('?');
      const params = new URLSearchParams(query);

      /**
       * **跨站请求防护**（0.3.79 审查发现）。
       *
       * 这些路由监听在 `127.0.0.1`，但没有鉴权：任何本地进程、以及**任何网页**都能向
       * `http://127.0.0.1:<port>/pm/...` 发请求。状态变更路由（`POST /pm/ai/repair` 会直接改树、
       * `POST /pm/ai/build` 会花模型钱、`POST /pm/settings`、`POST /pm/node/action`…）
       * 如果接受跨站"简单请求"（form / `no-cors`），就是典型的 **CSRF**。
       *
       * 判据（只对带 `Origin` 的请求生效，curl/测试没有 Origin 照常放行）：
       * 1. `Origin` 的 host 必须等于 `Host`（同源）；
       * 2. 状态变更方法必须声明 `content-type: application/json` —— 浏览器跨站无法在不触发
       *    预检的情况下发出这种请求，而预检会被这里拒绝（没有 CORS 头）。
       *
       * 为什么不用 token：面板与宿主同源、无登录态，token 只能存在内存/页面里，
       * 对"同源网页"没有额外防护力，反而会让 curl 调试变复杂。
       */
      const headers: Record<string, string> = {};
      if (typeof request.headers === 'object' && request.headers !== null) {
        for (const [key, value] of Object.entries(request.headers)) {
          if (typeof value === 'string') headers[key.toLowerCase()] = value;
        }
      }
      const origin = headers['origin'];
      if (origin !== undefined) {
        let sameHost = false;
        try {
          sameHost = headers['host'] !== undefined && new URL(origin).host === headers['host'];
        } catch {
          sameHost = false;
        }
        const stateChanging = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
        const contentType = (headers['content-type'] ?? '').toLowerCase();
        if (!sameHost || (stateChanging && !contentType.startsWith('application/json'))) {
          sendJson(res, 403, { ok: false, error: 'cross-origin request rejected' });
          return;
        }
      }
      /**
       * **`Sec-Fetch-Site` 也要判**（0.3.79）：`<img>` / `fetch(no-cors)` 这类跨站 GET
       * 不带 `Origin`（或只带 `null`），却能打到 `GET /pm/board?root=…` 上 ——
       * 而 board 会更新"面板在看哪个工作区"（`panelScopeRoot`）。跨站请求不许改这个意图。
       * 浏览器会带 `sec-fetch-site`（`cross-site` / `same-site` / `same-origin` / `none`）；
       * 非浏览器调用没有这个头，照常放行。
       */
      const fetchSite = headers['sec-fetch-site'];
      if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        sendJson(res, 403, { ok: false, error: 'cross-site request rejected' });
        return;
      }

      state.requestCount += 1;
      state.lastRequestAt = new Date().toISOString();
      state.lastPaths = [...state.lastPaths, `${method} ${path}`].slice(-20);

      try {
        switch (`${method} ${path}`) {
          case 'GET /pm/health':
            sendJson(res, 200, {
              ok: true,
              route: service.route,
              instanceId: state.report.instanceId,
              toolCount: state.report.registeredTools.length,
            });
            return;

          case 'GET /pm/board': {
            /**
             * 面板的作用域：**工作区路径是主角**（0.3.2）。
             *
             * 修复前只认 `sessionId`，而客户端读它用的是 `useSessions(state => state.current)` ——
             * 那个快照里没有 `current`，于是请求里**什么都没带**，宿主退回"当前已绑定的工作区根"
             * （`source: 'bound'`，也就是最后一个动过树的那个工作区）；
             * 表现为用户在看 A 工作区、看到 B 的进度，且随别的会话活动而变（"时灵时不灵"）。
             *
             * 现在面板用 DSH 自己的工作区列表算出路径并显式声明（判据见 `client/workspace-select.ts`）：
             * 路径说话，不再猜"宿主觉得我在哪"。`sessionId` 仍然接受（会话记账 + 旧客户端退路）。
             */
            const sessionId = params.get('sessionId');
            const root = params.get('root');
            sendJson(
              res,
              200,
              await service.board(sessionId ?? undefined, root ?? undefined),
            );
            return;
          }

          case 'GET /pm/projects':
            sendJson(res, 200, {
              projects: await service.listProjects(),
              current: service.currentProjectId,
            });
            return;

          case 'DELETE /pm/projects': {
            /**
             * 删除一个项目（连同它的节点/审计/冲突/快照）。
             *
             * 两阶段：`confirm !== true` 只回影响范围（面板先摆给用户看）；
             * 不允许删**当前绑定**的项目（见 `service.deleteProject` 的纪律①）。
             */
            const body = (await readBody(request)).trim();
            let parsedBody: { projectId?: unknown; confirm?: unknown } = {};
            if (body !== '') {
              try {
                parsedBody = JSON.parse(body) as { projectId?: unknown; confirm?: unknown };
              } catch {
                sendJson(res, 400, { ok: false, error: 'invalid-json' });
                return;
              }
            }
            const projectId =
              typeof parsedBody.projectId === 'string' && parsedBody.projectId !== ''
                ? parsedBody.projectId
                : (params.get('projectId') ?? '');
            if (projectId === '') {
              sendJson(res, 400, { ok: false, error: 'projectId-required' });
              return;
            }
            /**
             * 面板会带上会话 id（与 `/pm/board` 一致）。不带的话，"是不是当前项目"只能拿
             * **全局最后绑定**判断，而那个指针可能压根不是发起者所在的项目（实测踩过：
             * 面板要删 AIG，却因为**另一个**会话刚把 AIG 绑上而被拒）。
             */
            const sessionId = readSessionId(body, params);
            const outcome = await service.deleteProject({
              projectId,
              ...(parsedBody.confirm === true ? { confirm: true } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
            });
            sendJson(res, outcome.status === 'denied' ? 400 : 200, outcome);
            return;
          }

          case 'GET /pm/audit':
            sendJson(res, 200, { rows: await service.recentAudit(50) });
            return;

          case 'GET /pm/handoffs': {
            // 只读列出交接文档（面板显示"这个枝有交接文档可读"）
            const nodeId = params.get('nodeId');
            const kindParam = params.get('kind');
            const kind =
              kindParam === 'pause' || kindParam === 'hold' ? kindParam : undefined;
            if (nodeId === null) {
              sendJson(res, 400, { ok: false, error: 'nodeId-required' });
              return;
            }
            const page = await service.readHandoffPage({
              nodeId,
              ...(kind !== undefined ? { kind } : {}),
              offset: 0,
              limitBytes: 2048,
            });
            sendJson(res, 200, page);
            return;
          }

          case 'POST /pm/ai/estimate': {
            // 只算成本、不调模型：面板必须先让用户看到这个数字（§9.5 T3）
            const body = (await readBody(request)).trim();
            const sessionId = readSessionId(body, params);
            /**
             * `maxNodes` 也要转发（FR-166）：确认框里"每个节点可用多少 token"这个商
             * 取决于"本次要建多少节点"——预估与实际建树**必须用同一个上限**，
             * 否则框里算的是一份、真跑的是另一份，又变成"预估与实际不一致"。
             */
            /** 宽容解析：预估是只读操作，body 不合法时按"没给参数"处理，不该 500。 */
            let parsedEstimate: { maxNodes?: unknown } = {};
            if (body !== '') {
              try {
                parsedEstimate = JSON.parse(body) as { maxNodes?: unknown };
              } catch {
                parsedEstimate = {};
              }
            }
            const estimate = await service.aiBuildEstimate({
              ...(sessionId !== undefined ? { sessionId } : {}),
              ...(typeof parsedEstimate.maxNodes === 'number' ? { maxNodes: parsedEstimate.maxNodes } : {}),
            });
            sendJson(res, 200, estimate);
            return;
          }

          case 'POST /pm/ai/build': {
            /**
             * **异步发起**（0.3.70）：确认建树后**立即返回 `started`**，
             * 结果随看板的 `aiLastBuild` 回传、进度随 `aiRun` 回传。
             *
             * 为什么不再等结果：一次分批建树跑过 **11 分 36 秒**，浏览器/代理把长连接掐断 ⇒
             * 面板只拿到 `Failed to fetch`，而树其实建好了（0.3.63 真机）。长连接必被掐。
             *
             * 只估价（`confirm:false` / `estimateOnly:true`）仍走同步路径 —— 它本来就不调模型。
             */
            const body = (await readBody(request)).trim();
            let parsed: {
              confirm?: unknown;
              estimateOnly?: unknown;
              maxNodes?: unknown;
              sessionId?: unknown;
              replaceAutoDraft?: unknown;
              forceRebuild?: unknown;
            } = {};
            if (body !== '') {
              try {
                parsed = JSON.parse(body) as typeof parsed;
              } catch {
                sendJson(res, 400, { ok: false, error: 'invalid-json' });
                return;
              }
            }
            const sessionId =
              typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
                ? parsed.sessionId
                : (params.get('sessionId') ?? undefined);
            const common = {
              ...(sessionId !== undefined ? { sessionId } : {}),
              ...(typeof parsed.maxNodes === 'number' ? { maxNodes: parsed.maxNodes } : {}),
              ...(parsed.replaceAutoDraft === false ? { replaceAutoDraft: false } : {}),
              // T6 逃生口：忽略缓存强制重算（面板上是个明确的勾选框）
              ...(parsed.forceRebuild === true ? { forceRebuild: true } : {}),
            };
            const estimateOnly = parsed.estimateOnly === true || parsed.confirm === false;
            const outcome = estimateOnly
              ? await service.aiBuildTree({ ...common, confirm: false })
              : await service.startAiBuild({ ...common, confirm: true });
            if (outcome.status === 'needs-confirm') {
              debugBus.info('ai', `AI 建树待确认：${outcome.description}`, { route: outcome.route });
            }
            sendJson(res, 200, outcome);
            return;
          }

          case 'POST /pm/ai/cancel': {
            /**
             * **显式中止正在跑的建树**（FR-168）。
             *
             * 为什么单开一条路由，而不是"检测到连接断开就中止"：后者是**推断** ——
             * 代理、浏览器、宿主任何一环都可能让连接状态变得难以解释，而"取消"是用户的一次
             * **明确表态**。把它做成显式路由，行为才可解释、可测试（也能在有/无调用时给出不同回答）。
             */
            const result = service.cancelAiBuild();
            debugBus.info('ai', result.cancelled ? '已请求中止建树调用' : '取消请求：当前没有在跑的调用');
            sendJson(res, 200, { ok: true, ...result });
            return;
          }

          case 'POST /pm/ai/repair': {
            /**
             * **AI 修树**（0.3.76；0.3.78 修正默认值）。
             *
             * - `apply: true`（**必须显式**）：提议 → **自动执行**（先打回滚点；新增/移动/合并/删除都执行）；
             * - 不带 `apply` 或 `false`：只提议（旧客户端/只想看看的调用方）。
             *
             * 用户口径："AI 审树就相当于修树……不用确认"；但**默认不执行**，
             * 否则旧面板一次"看看方案"就会直接改树（审查发现的兼容性风险）。
             *
             * 与 `pm_ai_repair` 工具的区别：工具仍然只提议（模型在会话里看方案），
             * 面板按钮走这里 —— 用户点了一下 = 授权这一轮自动改树。
             */
            const body = (await readBody(request)).trim();
            let parsed: { sessionId?: unknown; apply?: unknown } = {};
            if (body !== '') {
              try {
                parsed = JSON.parse(body) as typeof parsed;
              } catch {
                sendJson(res, 400, { ok: false, error: 'invalid-json' });
                return;
              }
            }
            const sessionId =
              typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
                ? parsed.sessionId
                : (params.get('sessionId') ?? undefined);
            /**
             * **默认只提议**（0.3.78 审查修正）：只有调用方**显式**传 `apply: true` 才自动执行。
             *
             * 为什么不能默认 true：旧客户端（0.3.71–0.3.75）的按钮会先弹确认框、再"只提议"，
             * 它发请求时没有 `apply` —— 如果宿主默认执行，一次"看看方案"就会**直接改树**。
             * 新面板（0.3.76+）会显式带 `apply: true`（它已经没有确认步骤）。
             */
            const apply = parsed.apply === true;
            const outcome = await service.runPanelIntent(sessionId, () =>
              service.aiRepairTree({
                ...(sessionId !== undefined ? { sessionId } : {}),
                apply,
              }),
            );
            sendJson(res, 200, outcome);
            return;
          }

          case 'POST /pm/roots/merge': {
            // 「整理为单一根」：把多余的顶级节点整枝并入任务点最多的那个（只改父子关系，不删节点）
            // **面板意图**（0.3.26）：`mergeRoots()` 不接 sessionId，它按"当前绑定"落笔 ——
            // 而面板点它时，目标应当是**用户在看的那棵树**。
            const outcome = await service.runPanelIntent(undefined, () => service.mergeRoots());
            sendJson(res, 200, { ok: true, ...outcome });
            return;
          }
          case 'GET /pm/tree/health': {
            /**
             * **树体检**（0.3.48）。
             *
             * 用户问过两次"这棵树是否健康"，而我两次都是**临时写脚本**才算出来 ——
             * 判据只在我脑子里。这个路由把它变成产品能力：面板一个按钮就能看到
             * "哪条不对、涉及哪些节点"（判据全在 `domain/tree-health.ts` 的纯函数里）。
             *
             * **只读**：不改树。修复走另外的入口（`roots/normalize`、面板操作）。
             */
            const report = await service.treeHealth();
            sendJson(res, 200, { ok: true, report });
            return;
          }
          case 'POST /pm/roots/normalize': {
            /**
             * **只做根节点归位，不重建树**（0.3.36）。
             *
             * 为什么需要单独一个入口：归位原本只在建树流程里跑，于是"已经建好的树
             * 层级放反了"就只能整个重建一次 —— 那要花几万 token，只为挪一层。
             * 这个路由让归位**单独触发**（判据仍是同一个纯函数，只提议→按判据搬）。
             *
             * **面板意图**：目标是用户在看的那棵树（与 `roots/merge` 同一口径）。
             */
            const outcome = await service.runPanelIntent(undefined, () =>
              service.normalizeProjectRoot(undefined),
            );
            sendJson(res, 200, { ok: true, ...outcome });
            return;
          }
          case 'POST /pm/node/action': {
            // 面板右键菜单的动作分发（FR-50–58b 的面板路径）。
            // 需要二次确认的动作在 `confirm!==true` 时只回影响范围。
            const body = (await readBody(request)).trim();
            if (body === '') {
              sendJson(res, 400, { ok: false, error: 'empty-body' });
              return;
            }
            let parsed: {
              action?: unknown;
              nodeId?: unknown;
              confirm?: unknown;
              text?: unknown;
              reason?: unknown;
              /** `add-child` 的引用（0.3.69）：只收 `{type, target}` 形状，最多 50 条。 */
              refs?: unknown;
              kind?: unknown;
            };
            try {
              parsed = JSON.parse(body) as typeof parsed;
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid-json' });
              return;
            }
            const allowed = [
              'focus',
              'unfocus',
              'pause',
              'resume',
              'hold',
              'release',
              'add-child',
              'rename',
              'describe',
              'set-priority',
              'set-parent',
              'mark-review',
              'clear-review',
              'snapshot',
            ] as const;
            type PanelAction = (typeof allowed)[number];
            const action = allowed.find((candidate) => candidate === parsed.action);
            if (action === undefined) {
              sendJson(res, 400, { ok: false, error: 'unknown-action' });
              return;
            }
            if (typeof parsed.nodeId !== 'string' || parsed.nodeId === '') {
              sendJson(res, 400, { ok: false, error: 'nodeId-required' });
              return;
            }
            /**
             * **`add-child` 的 refs / kind**（0.3.69）：面板"为未归属的改动新建节点"用。
             *
             * 只做**形状**校验，业务校验仍交给 `addNode`（身份键重算、路径存在性告警都在那里）；
             * 形状不对就当没传 —— 绝不把半个对象塞进事实源。
             */
            const refsOf = (value: unknown): Array<{ type: string; target: string }> | undefined => {
              if (!Array.isArray(value)) return undefined;
              const out: Array<{ type: string; target: string }> = [];
              for (const item of value.slice(0, 50)) {
                if (typeof item !== 'object' || item === null) continue;
                const record = item as { type?: unknown; target?: unknown };
                if (typeof record.type !== 'string' || typeof record.target !== 'string') continue;
                const target = record.target.trim();
                if (target === '') continue;
                out.push({ type: record.type, target });
              }
              return out.length > 0 ? out : undefined;
            };
            const refs = refsOf(parsed.refs);
            const kind =
              parsed.kind === 'feature' || parsed.kind === 'task' ? parsed.kind : undefined;
            /**
             * **面板意图**（0.3.26）：用户在面板右键菜单里点的那一下，目标是**他在看的那个工作区**
             * —— 不是"这个会话碰巧在哪"。原先只给 AI 建树加了这层，于是这些面板写操作
             * （改父/改名/优先级/快照…，以及**删整枝**）照样按会话 cwd 落笔。
             */
            const outcome = await service.runPanelIntent(undefined, () =>
              service.panelNodeAction({
                action: action as PanelAction,
                nodeId: parsed.nodeId,
                confirm: parsed.confirm === true,
                ...(typeof parsed.text === 'string' ? { text: parsed.text } : {}),
                ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
                ...(refs !== undefined ? { refs: refs as never } : {}),
                ...(kind !== undefined ? { kind } : {}),
              }),
            );
            if (outcome.status !== 'ok') {
              debugBus.info('panel', `节点动作 ${action} → ${outcome.status}`, {
                nodeId: parsed.nodeId,
                message: outcome.message,
              });
            }
            sendJson(res, 200, outcome);
            return;
          }

          case 'POST /pm/branch/remove': {
            // 面板路径的整枝删除（FR-57）：两阶段 —— 先给 preview，确认后才落库。
            // 面板的确认人是当场用户，由面板确认框承载（§6.7f 第 2 行）；
            // 模型路径走的仍是 pm_remove 工具 + ctx.approval（fail-closed）。
            const body = (await readBody(request)).trim();
            let parsed: { nodeId?: unknown; policy?: unknown; confirm?: unknown } = {};
            if (body !== '') {
              try {
                parsed = JSON.parse(body) as typeof parsed;
              } catch {
                sendJson(res, 400, { ok: false, error: 'invalid-json' });
                return;
              }
            }
            const nodeId = typeof parsed.nodeId === 'string' ? parsed.nodeId : '';
            if (nodeId === '') {
              sendJson(res, 400, { ok: false, error: 'nodeId-required' });
              return;
            }
            const policy =
              parsed.policy === 'code' || parsed.policy === 'comment' ? parsed.policy : 'record';
            /**
             * **面板意图**（0.3.26）：这是**删整枝**，比建树更危险 —— 目标必须是用户在看的那个工作区。
             * `removeBranchFromPanel` 内部会 `bindForCall(sessionId)`，而这里不传 sessionId
             * （面板请求不带），于是它按"当前绑定"落笔；包上面板意图后，落点由面板作用域决定。
             */
            const outcome = await service.runPanelIntent(undefined, () =>
              service.removeBranchFromPanel({
                nodeId,
                policy,
                confirm: parsed.confirm === true,
              }),
            );
            sendJson(res, 200, outcome);
            return;
          }

          case 'GET /pm/snapshots': {
            // 某个节点可用的回滚点（FR-51b/53b：菜单里要列出快照并标时间）。
            const nodeId = params.get('nodeId') ?? '';
            if (nodeId === '') {
              sendJson(res, 400, { ok: false, error: 'nodeId-required' });
              return;
            }
            service.noteWorkspaceRoot(undefined, readSessionId('', params));
            const snapshots = await service.listSnapshots(nodeId, readSessionId('', params));
            sendJson(res, 200, { nodeId, snapshots });
            return;
          }

          case 'POST /pm/rollback': {
            // 面板路径的回滚 / 整枝回滚（FR-51b/53b）：两阶段 —— 先 preview，确认后才执行。
            // 确认人是面板前的当场用户，由面板确认框承载（§6.7f 第 2 行）；
            // 模型路径走 pm_rollback + ctx.approval，两者不共用入口。
            const body = (await readBody(request)).trim();
            let parsed: {
              nodeId?: unknown;
              branch?: unknown;
              snapshotId?: unknown;
              scope?: unknown;
              confirm?: unknown;
              confirmShared?: unknown;
              sessionId?: unknown;
            } = {};
            if (body !== '') {
              try {
                parsed = JSON.parse(body) as typeof parsed;
              } catch {
                sendJson(res, 400, { ok: false, error: 'invalid-json' });
                return;
              }
            }
            const nodeId = typeof parsed.nodeId === 'string' ? parsed.nodeId : '';
            if (nodeId === '') {
              sendJson(res, 400, { ok: false, error: 'nodeId-required' });
              return;
            }
            const scope =
              parsed.scope === 'code' || parsed.scope === 'state' ? parsed.scope : 'both';
            // 面板带上会话 id，宿主才能把工作区根解析到"你正在看的那个工作区"
            service.noteWorkspaceRoot(undefined, readSessionId('', params));
            const sessionId =
              typeof parsed.sessionId === 'string' && parsed.sessionId !== ''
                ? parsed.sessionId
                : readSessionId('', params);
            const outcome = await service.runPanelIntent(sessionId, () =>
              service.panelRollback({
                nodeId,
                branch: parsed.branch === true,
                scope,
                confirm: parsed.confirm === true,
                confirmShared: parsed.confirmShared === true,
                ...(sessionId !== undefined ? { sessionId } : {}),
                ...(typeof parsed.snapshotId === 'string' && parsed.snapshotId !== ''
                  ? { snapshotId: parsed.snapshotId }
                  : {}),
              }),
            );
            sendJson(res, 200, outcome);
            return;
          }

          case 'GET /pm/settings': {
            // 设置页读回：**当前生效值**（默认层 + 组合层 + 用户层已经合过的那一份）
            const scope = settingsScope;
            sendJson(res, 200, {
              namespace: SETTINGS_NAMESPACE,
              applies: 'live',
              effective: service.effectiveConfig(),
              configurable: scope !== undefined,
              // FR-117：回写消耗要**看得见**（发了多少 / 压掉多少），而不是只在日志里
              notify: service.notifyStats(),
              // 会话边界修正的累计统计：这一层到底有没有在干活、投了几条提醒
              boundary: service.boundaryStatsOf(),
              // 插件**自身** AI 调用的 token 统计（不走宿主的会话计量，只能自己记）
              aiUsage: await service.aiUsageStats(),
              note:
                scope !== undefined
                  ? '改动立即生效（扫描 glob / AI 路由 / 刷新间隔都是"下次用到时读"）；已经在跑的那一次调用不会被打断。'
                  : '宿主未提供 settings 服务：只能改 cordis.patch.yml 后重启宿主。',
            });
            return;
          }

          case 'POST /pm/settings': {
            // 设置页写入：**走官方 settings scope.update()**（schema 校验 + 持久化都在那儿）。
            // 我们不自己写配置文件、也不绕过校验 —— 非法值必须被拒，而不是存进去等着炸。
            const scope = settingsScope;
            if (scope === undefined) {
              sendJson(res, 409, { ok: false, error: 'settings-unavailable' });
              return;
            }
            const body = (await readBody(request)).trim();
            if (body === '') {
              sendJson(res, 400, { ok: false, error: 'empty-body' });
              return;
            }
            let parsed: { patch?: unknown };
            try {
              parsed = JSON.parse(body) as typeof parsed;
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid-json' });
              return;
            }
            if (parsed.patch === null || typeof parsed.patch !== 'object') {
              sendJson(res, 400, { ok: false, error: 'patch-required' });
              return;
            }
            try {
              await scope.update(parsed.patch as object);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              debugBus.warn('settings', `设置写入被拒：${message}`);
              sendJson(res, 400, { ok: false, error: 'invalid-value', message });
              return;
            }
            // watch 已把变更套用到服务上；这里回读一遍，让面板显示**真正生效**的值
            sendJson(res, 200, { ok: true, effective: service.effectiveConfig() });
            return;
          }

          case 'GET /pm/debug': {
            const snapshot = await buildDebugSnapshot(ctx, state, service, capabilities);
            if (params.get('format') === 'json') {
              sendJson(res, 200, snapshot);
            } else {
              sendHtml(res, 200, renderDebugPage(snapshot));
            }
            return;
          }

          case 'GET /pm/debug/logs': {
            const limit = Number(params.get('limit') ?? 100);
            sendJson(res, 200, {
              entries: debugBus.tail(Number.isFinite(limit) && limit > 0 ? limit : 100),
              total: debugBus.size,
            });
            return;
          }

          case 'POST /pm/debug/client': {
            const body = (await readBody(request)).trim();
            // 空 body 不是"合法的空上报"，而是客户端根本没发出数据：
            // 判为非法，避免把"上报逻辑坏了"伪装成"上报成功但字段为空"。
            if (body === '') {
              debugBus.warn('client', '客户端上报为空 body，已拒绝');
              sendJson(res, 400, { ok: false, error: 'empty-body' });
              return;
            }
            try {
              const parsed = JSON.parse(body) as Partial<ClientSelfReport>;
              const errorReport =
                parsed.error !== undefined &&
                typeof parsed.error === 'object' &&
                typeof (parsed.error as { message?: unknown }).message === 'string'
                  ? {
                      kind: String((parsed.error as { kind?: unknown }).kind ?? 'error'),
                      message: String((parsed.error as { message: string }).message),
                      ...(typeof (parsed.error as { stack?: unknown }).stack === 'string'
                        ? { stack: String((parsed.error as { stack: string }).stack) }
                        : {}),
                      at: new Date().toISOString(),
                    }
                  : undefined;
              if (errorReport !== undefined) {
                // 客户端崩了必须在宿主日志里留痕：否则用户只看到"点开一片空白"
                debugBus.error('client', `客户端报错：${errorReport.message}`, {
                  kind: errorReport.kind,
                });
              }
              /**
               * **合并规则：谁带来的信息谁生效，绝不互相冲掉**（0.3.2）。
               *
               * `state.client` 是**单槽位**记录（`/pm/debug` 只显示一份客户端自述），
               * 而客户端有**三类**上报都打到它：
               *
               * 1. **槽位注册成功**（带 4 个 `registeredSlots`）—— 权威，整份替换；
               * 2. **作用域**（带 `scope`、`registeredSlots` 为空）—— 随工作区切换反复变化，
               *    整份替换就会把"4 个槽位注册成功"冲成 `registeredSlots: []`
               *    （那正好弄丢最有用的诊断信息，实测踩过这个形状）⇒ **只合并 `scope`**；
               * 3. **崩溃/异常**（带 `error`）—— 同上，**只合并 `error`**。
               *
               * 判据用"这份上报带了什么新信息"，而不是"槽位数组空不空"：
               * 后者会把第 3 类也当成作用域上报（错误发生在首次注册上报之前时尤其明显）。
               */
              const scopePatch = isClientScope(parsed.scope) ? { scope: parsed.scope } : {};
              const patchOnly =
                Array.isArray(parsed.registeredSlots) &&
                parsed.registeredSlots.length === 0 &&
                (scopePatch.scope !== undefined || errorReport !== undefined);
              if (patchOnly && state.client !== undefined) {
                state.client = {
                  ...state.client,
                  reportedAt: new Date().toISOString(),
                  ...scopePatch,
                  ...(errorReport !== undefined ? { error: errorReport } : {}),
                };
                sendJson(res, 200, {
                  ok: true,
                  merged: scopePatch.scope !== undefined ? 'scope' : 'error',
                });
                return;
              }
              state.client = {
                panelId: String(parsed.panelId ?? 'unknown'),
                bundleId: String(parsed.bundleId ?? 'unknown'),
                registeredSlots: Array.isArray(parsed.registeredSlots)
                  ? parsed.registeredSlots.map(String)
                  : [],
                boardUrl: String(parsed.boardUrl ?? ''),
                reportedAt: new Date().toISOString(),
                ...(typeof parsed.userAgent === 'string' ? { userAgent: parsed.userAgent } : {}),
                ...(errorReport !== undefined ? { error: errorReport } : {}),
                ...scopePatch,
              };
              if (errorReport === undefined) {
                debugBus.info('client', '客户端 bundle 已上报自我描述', {
                  slots: state.client.registeredSlots,
                });
              }
              sendJson(res, 200, { ok: true });
            } catch (error) {
              debugBus.warn('client', '客户端上报解析失败', error);
              sendJson(res, 400, { ok: false, error: 'invalid-json' });
            }
            return;
          }

          default:
            sendJson(res, 404, { error: 'not-found', path, method });
        }
      } catch (error) {
        debugBus.error('http', `路由处理失败：${method} ${path}`, error);
        sendJson(res, 500, {
          error: 'internal',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    },
  });

  debugBus.info('http', `已注册路由前缀 ${ROUTE_PREFIX}`, { routes: [...ROUTES] });

  return { dispose, state };
}

/** 读取请求体（带大小上限，避免被超大 body 拖垮）。 */
function readBody(request: { on?: unknown }): Promise<string> {
  return new Promise((resolve) => {
    if (typeof request.on !== 'function') {
      resolve('');
      return;
    }
    const chunks: string[] = [];
    let size = 0;
    let rejected = false;
    const MAX = 64 * 1024;
    const on = request.on as (event: string, listener: (...args: unknown[]) => void) => void;
    on.call(request, 'data', (chunk: unknown) => {
      if (rejected) return;
      /**
       * ⚠️ **必须按字节算，不能只算 string**（0.3.79 审查发现）：
       * Node 的 `data` 默认是 Buffer，`typeof chunk === 'string'` 为假 ⇒ 原实现
       * 大小永远是 0，64KB 上限形同虚设（本地进程可以拿超大 body 打满内存）。
       */
      const bytes =
        typeof chunk === 'string'
          ? Buffer.byteLength(chunk, 'utf8')
          : Buffer.isBuffer(chunk)
            ? chunk.length
            : 0;
      size += bytes;
      if (size > MAX) {
        rejected = true;
        chunks.length = 0;
        resolve('');
        return;
      }
      chunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    });
    on.call(request, 'end', () => {
      if (!rejected) resolve(chunks.join(''));
    });
    on.call(request, 'error', () => resolve(''));
  });
}

/** 组装一份完整诊断快照。 */
async function buildDebugSnapshot(
  ctx: Context,
  state: DebugState,
  service: ProjectService,
  capabilities: CapabilityReport,
): Promise<Record<string, unknown>> {
  /** 结构面只取一次，两个判据（重叠、合并计划）共用同一份快照。 */
  const reviewIndex = await service.reviewIndexOf();
  const consolidationPlan = planConsolidation(reviewIndex);
  return {
    report: state.report,
    /**
     * **宿主侧批次号**（FR-169）：诊断卡片靠它一眼看出"宿主跑的是不是最新那一版"。
     * 客户端刷新页面就换新，宿主必须重载插件 —— 这条区别害我们白花过两轮模型调用。
     */
    hostBatch: HOST_BATCH,
    /**
     * **引用重叠的兄弟枝**（FR-158 ⑥ 的补白）：现有判据只认"完全相同 / 互为子集"，
     * 于是"部分重叠"（两个兄弟枝顺手引到同一个文件）**同时给同一批文件计数**却谁都看不见 ——
     * 这是"分母灌水、进度推不动"的另一个来源。这里把它们列出来**供人判断**（不自动处置：
     * 重叠不等于该删，可能只是恰好都引到一个文件）。
     */
    refOverlaps: siblingRefOverlaps(reviewIndex),
    /**
     * **重复枝合并计划**（FR-158 ⑥ 的执行体）：纯函数算出的"先搬谁、并哪处进度、删哪个空壳"，
     * **只计划、不执行**（执行要走面板/工具的确认路径）。放进诊断，是为了把"要不要清"
     * 从"人手工读脚本"变成"**插件自己给出方案**"——这正是"把修剪放进算法"的第一半。
     */
    consolidation: {
      summary: describeConsolidation(consolidationPlan),
      actions: consolidationPlan.actions,
      notes: consolidationPlan.notes,
    },
    client: state.client ?? null,
    capabilities,
    /**
     * **活跃记账的内部状态**（0.3.16 新增，为"流程图没有正确反馈"这类问题提供一眼可见的证据）。
     *
     * 为什么需要它：这次真机排查里，`busySessionIds` 非空而 `activeNodeIds` 为空，
     * 但**光看这两个字段无法区分**两种完全不同的原因：
     * ① 那个会话这一轮确实没写过节点；② 它写了、但记账被丢弃（重启后内存清零那条路径）。
     * 两者要改的地方完全不同，我却为此翻了两轮会话日志。
     * 现在把"每个忙会话有账没账、账里几个节点、`at` 多新"直接摆出来，一眼可判。
     */
    liveness: service.livenessDebugState(),
    storage: {
      route: service.route,
      projectId: service.currentProjectId,
      // 多工作区：诊断里必须能看出"当前项目绑到哪个根、根从哪来"
      boundRoot: service.boundWorkspaceRoot ?? null,
      resolution: service.rootResolution(),
    },
    http: {
      requestCount: state.requestCount,
      lastRequestAt: state.lastRequestAt ?? null,
      lastPaths: state.lastPaths,
    },
    // 官方调试口径：插件静默不加载 = fiber 停在 PENDING（无报错、无输出）。
    // 把整个注册表状态列出来，PENDING 一眼可见。
    registry: readPluginRegistry(ctx, state.report.pluginName),
    /**
     * FR-174：警示摘要与看板状态条**同一处口径**（`alertsOf`）。
     * 两个页面报同一个数，才不会出现"面板说 3 条错、诊断页说 1 条"这种互相打脸。
     */
    alerts: alertsOf(debugBus),
    logs: debugBus.tail(80),
    logCount: debugBus.size,
  };
}

/** HTML 转义。 */
function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    /** 0.3.79：属性位（`class="..."`）也要安全 —— 只转义 <> 在引号里不够。 */
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 渲染插件注册表区块（官方口径：PENDING 即"静默不加载"）。 */
function renderRegistry(registry: RegistryView | undefined): string {
  if (!registry) return '<div class="muted">注册表不可读（内部结构可能随 rc 变化）。</div>';

  const counts = Object.entries(registry.counts)
    .map(([name, count]) => `<span class="b">${esc(name)}: ${esc(count)}</span>`)
    .join(' ');

  const pendingBlock =
    registry.pending.length === 0
      ? '<div class="ok">没有 PENDING 插件（没有静默等待依赖的条目）。</div>'
      : `<div class="bad">⚠ ${registry.pending.length} 个插件停在 PENDING —— 它声明的服务没人提供，因此**永远不会加载且不报错**：<ul>${registry.pending
          .map(
            (p) =>
              `<li><code>${esc(p.name)}</code>${
                p.missing && p.missing.length > 0 ? ` — 等待：${esc(p.missing.join(', '))}` : ''
              }</li>`,
          )
          .join('')}</ul></div>`;

  const failedBlock =
    registry.failed.length === 0
      ? ''
      : `<div class="bad">${registry.failed.length} 个插件 FAILED：<ul>${registry.failed
          .map((f) => `<li><code>${esc(f.name)}</code></li>`)
          .join('')}</ul></div>`;

  const rows = registry.runtimes
    .flatMap((runtime) =>
      runtime.fibers.map(
        (fiber) =>
          `<tr><td>${esc(runtime.id)}</td><td>${esc(fiber.name)}</td><td class="lvl-${
            fiber.stateName === 'FAILED' ? 'error' : fiber.stateName === 'PENDING' ? 'warn' : 'debug'
          }">${esc(fiber.stateName)}</td><td class="muted">${esc(
            fiber.missing?.join(', ') ?? '',
          )}</td></tr>`,
      ),
    )
    .join('');

  return `
<div>${counts} <span class="b ${registry.selfActive ? 'ok' : 'bad'}">本插件: ${
    registry.selfActive ? 'ACTIVE' : '未 ACTIVE'
  }</span></div>
${pendingBlock}
${failedBlock}
<table>
 <tr><th>条目 id</th><th>插件</th><th>状态</th><th>缺失服务</th></tr>
 ${rows}
</table>`;
}

/** 人可读的诊断页（零依赖 inline HTML；面板前端崩了也能看）。 */
function renderDebugPage(snapshot: Record<string, unknown>): string {
  const report = snapshot['report'] as PluginSelfReport;
  const client = snapshot['client'] as ClientSelfReport | null;
  const capabilities = snapshot['capabilities'] as CapabilityReport;
  const registry = snapshot['registry'] as RegistryView | undefined;
  const storage = snapshot['storage'] as {
    route: string;
    projectId: string;
    boundRoot: string | null;
    resolution: { root: string | undefined; source: string; detail: string };
  };
  const http = snapshot['http'] as {
    requestCount: number;
    lastRequestAt: string | null;
    lastPaths: string[];
  };
  const logs = snapshot['logs'] as Array<{
    seq: number;
    ts: string;
    level: string;
    scope: string;
    message: string;
  }>;
  const alerts = snapshot['alerts'] as BoardAlerts;
  /** 引用重叠的兄弟枝（FR-158 ⑥ 补白）：**只列事实、不自动处置**（见 domain/refs-overlap.ts）。 */
  const refOverlaps = (snapshot['refOverlaps'] ?? []) as Array<{
    a: { name: string };
    b: { name: string };
    kind: string;
    shared: string[];
    overlapOfSmaller: number;
  }>;

  const badge = (ok: boolean, label: string): string =>
    `<span class="b ${ok ? 'ok' : 'bad'}">${esc(label)}: ${ok ? '可用' : '不可用'}</span>`;

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<title>Project Manager · 诊断</title>
<style>
 :root { color-scheme: light dark; }
 body { font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; margin: 24px; max-width: 1100px; }
 h1 { font-size: 16px; } h2 { font-size: 13px; margin-top: 22px; opacity: .75; }
 .b { display: inline-block; padding: 1px 7px; border-radius: 9px; border: 1px solid currentColor; margin: 0 6px 6px 0; }
 .ok { color: #16a34a; } .bad { color: #dc2626; }
 table { border-collapse: collapse; width: 100%; }
 td, th { text-align: left; padding: 3px 10px 3px 0; vertical-align: top; border-bottom: 1px solid rgba(128,128,128,.2); }
 .lvl-error { color: #dc2626; } .lvl-warn { color: #d97706; } .lvl-debug { opacity: .6; }
 pre { margin: 0; white-space: pre-wrap; word-break: break-word; }
 .muted { opacity: .6; }
</style></head><body>
<h1>Project Manager 诊断</h1>
<div class="muted">插件 <b>${esc(report.pluginName)}</b> v${esc(report.pluginVersion)} · 包名 <b>${esc(report.packageId)}</b></div>
<div class="muted">实例 <code>${esc(report.instanceId)}</code> · 加载于 ${esc(report.loadedAt)}</div>

<h2>能力探测</h2>
<div>
 ${badge(capabilities.approval, '审批通道')}
 ${badge(capabilities.userQuestions, '提问通道')}
 ${badge(capabilities.sandbox, '沙箱策略')}
 ${badge(capabilities.storageDomain, 'storageDomain')}
 <span class="b">沙箱模式: ${esc(capabilities.sandboxMode ?? '未知')}</span>
</div>
${
  capabilities.degradations.length > 0
    ? `<div class="bad">降级项：<ul>${capabilities.degradations.map((d) => `<li>${esc(d)}</li>`).join('')}</ul></div>`
    : '<div class="ok">无降级项</div>'
}

<h2>警示（FR-174：错误日志警示）</h2>
${
  alerts.errors > 0
    ? `<div class="bad">⚠ ${esc(alerts.errors)} 条错误（当前缓冲区，共 ${esc(logs.length)} 条记录里的 error）${
        alerts.lastError !== undefined
          ? `。最近一条：<code>${esc(alerts.lastError.scope)}</code> ${esc(alerts.lastError.message)}<span class="muted">（${esc(alerts.lastError.at)}）</span>`
          : ''
      }</div>`
    : '<div class="ok">当前缓冲区里没有 error。</div>'
}
${
  alerts.warns > 0
    ? `<div class="muted">另有 ${esc(alerts.warns)} 条告警（降级/兜底路线这类"可接受但需知情"的记录）。</div>`
    : ''
}

<h2>存储与项目</h2>
<table>
 <tr><th>存储路线</th><td>${esc(storage.route)}</td></tr>
 <tr><th>当前项目</th><td>${esc(storage.projectId)}</td></tr>
 <tr><th>已绑定工作区根</th><td>${esc(storage.boundRoot ?? '（未绑定）')}</td></tr>
 <tr><th>根从哪来</th><td>${esc(storage.resolution.source)} — ${esc(storage.resolution.detail)}${
   storage.resolution.root !== undefined ? `<br><code>${esc(storage.resolution.root)}</code>` : ''
 }</td></tr>
 <tr><th>已注册工具</th><td>${report.registeredTools.length} 个：${esc(report.registeredTools.join(', '))}</td></tr>
 <tr><th>设置命名空间</th><td>${esc(report.settingsNamespaces.join(', ') || '（无）')}</td></tr>
</table>

<h2>HTTP</h2>
<table>
 <tr><th>请求计数</th><td>${esc(http.requestCount)}</td></tr>
 <tr><th>最近请求</th><td>${esc(http.lastRequestAt ?? '（尚无）')}</td></tr>
 <tr><th>最近路径</th><td>${http.lastPaths.map((p) => `<code>${esc(p)}</code>`).join('<br>')}</td></tr>
 <tr><th>路由</th><td>${report.routes.map((r) => `<code>${esc(r)}</code>`).join('<br>')}</td></tr>
</table>

<h2>插件注册表（官方调试口径：PENDING = 静默不加载）</h2>
${renderRegistry(registry)}

<h2>客户端 bundle</h2>
${
  client
    ? `<table>
      <tr><th>panelId / key</th><td>${esc(client.panelId)}</td></tr>
      <tr><th>bundle id</th><td>${esc(client.bundleId)}</td></tr>
      <tr><th>已注册槽位</th><td>${esc(client.registeredSlots.join(', ') || '（无）')}</td></tr>
      <tr><th>数据地址</th><td>${esc(client.boardUrl)}</td></tr>
      <tr><th>上报时间</th><td>${esc(client.reportedAt)}</td></tr>
      <tr><th>UA</th><td class="muted">${esc(client.userAgent ?? '')}</td></tr>
    </table>
    ${
      client.error
        ? `<div class="bad">⚠ 客户端最近抛错（${esc(client.error.at)} · ${esc(client.error.kind)}）：<br><code>${esc(client.error.message)}</code>${
            client.error.stack !== undefined
              ? `<details><summary>堆栈</summary><pre class="muted">${esc(client.error.stack)}</pre></details>`
              : ''
          }</div>`
        : '<div class="ok">客户端未上报过错误。</div>'
    }`
    : '<div class="muted">尚未收到客户端上报。若面板已打开仍为空，说明客户端 bundle 未运行（查浏览器控制台与 /pm/debug/logs）。</div>'
}

<h2>引用重叠的兄弟枝（FR-158 ⑥ 补白，共 ${refOverlaps.length} 对）</h2>
${
  refOverlaps.length === 0
    ? '<div class="ok">没有同父下引用重叠的兄弟枝。</div>'
    : `<div class="muted">同一父下两条枝引用到同一批文件 ⇒ **同一批文件被计两次**（权重与分母都会偏大）。
       这里**只列事实、不自动处置**：重叠不等于该删（也可能只是顺手都引到一个文件）。
       分类：<code>exact</code> 完全相同 · <code>subset</code> 互为子集 · <code>partial</code> 部分重叠（现有判据看不见的那类）。</div>
       <table>
        <tr><th>类别</th><th>甲</th><th>乙</th><th>共享</th><th>重叠占较小侧</th></tr>
        ${refOverlaps
          .slice(0, 60)
          .map(
            (pair) => `<tr>
    <td class="lvl-${pair.kind === 'partial' ? 'warn' : 'error'}">${esc(pair.kind)}</td>
    <td>${esc(pair.a.name)}</td>
    <td>${esc(pair.b.name)}</td>
    <td><pre>${esc(pair.shared.join('\n'))}</pre></td>
    <td>${esc(Math.round(pair.overlapOfSmaller * 100))}%</td>
   </tr>`,
          )
          .join('')}
       </table>
       ${refOverlaps.length > 60 ? `<div class="muted">（只列前 60 对，共 ${refOverlaps.length} 对；完整清单见 <a href="?format=json">?format=json</a> 的 <code>refOverlaps</code>）</div>` : ''}`
}

<h2>最近诊断记录（最新在最后，${logs.length}/${esc(snapshot['logCount'])}）</h2>
<table>
 <tr><th>#</th><th>时间</th><th>级别</th><th>范围</th><th>内容</th></tr>
 ${logs
   .map(
     (l) => `<tr>
   <td>${esc(l.seq)}</td>
   <td class="muted">${esc(l.ts.replace('T', ' ').replace('Z', ''))}</td>
   <td class="lvl-${esc(l.level)}">${esc(l.level)}</td>
   <td>${esc(l.scope)}</td>
   <td><pre>${esc(l.message)}</pre></td>
 </tr>`,
   )
   .join('')}
</table>
<p class="muted">JSON 版本：<a href="?format=json">?format=json</a> · 仅日志：<a href="/pm/debug/logs">/pm/debug/logs</a></p>
</body></html>`;
}
