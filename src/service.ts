/**
 * 项目服务（Host 面应用层）：把**纯领域层**、**存储端口**、**文档投影**与**确认通道**串起来。
 *
 * 本文件是唯一持有"可变世界"的地方：
 * - 领域函数负责判定（纯、可测）
 * - 本服务负责读快照 → 调领域 → 原子写回 → 投影文档 → 记审计
 *
 * 所有写入都经过同一入口（§12.4 不变量 2：无旁路）。
 */

import type { Context } from '@deepseek-ai/cordis';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
// 纯类型导入：加载 DSH 的服务接口增补（`ctx.fs` / `ctx.storageDomain` / `ctx.settings`）。
// 这些增补写在各自包的 `.d.ts` 里，只有该模块进入编译图时才会生效。
import type {} from '@deepseek-ai/dsh-fs';
import type {} from '@deepseek-ai/dsh-storage-domain';
import type {} from '@deepseek-ai/dsh-settings';

import type { ConfirmRouter } from './adapter/confirm.ts';
import { effectiveSandboxMode, resolveSnapshotMode, serviceOf, type CapabilityReport } from './adapter/capabilities.ts';
import { sessionOfAgent } from './adapter/exec-view.ts';
import { SnapshotManager, type CaptureResult, type RollbackResult } from './adapter/snapshots.ts';
import { gitChangedPaths } from './adapter/git.ts';
import { hotNodeIdsOf, normalizeWorkspacePath, refCoversPath } from './domain/refs-activity.ts';
import {
  deleteWorkspaceFile,
  listHandoffFiles,
  readWorkspaceFile,
  resolveSnapshotCapability,
  scanWorkspaceEntries,
  writeHandoffFile,
} from './adapter/workspace.ts';
import {
  HANDOFF_DIR,
  buildHandoffDocument,
  parseHandoff,
  parseHandoffFileName,
  sliceHandoffByBytes,
  type ParsedHandoffName,
  type HandoffDocument,
  type HandoffKind,
  type HandoffSupplements,
} from './domain/handoff.ts';
import { utf8ByteLength } from './shared/bytes.ts';
import { clampProgress, numberOf } from './shared/number.ts';
import { deriveGraph, statsForRoots, unfinishedLeaves, type DerivedGraph } from './domain/progress.ts';
import type { WatchEventKind } from './domain/watch.ts';
import { startWatching, type WatchEvent, type WatcherHandle } from './adapter/watcher.ts';
import { debugBus } from './adapter/debug.ts';
// FR-174 的警示口径在独立模块里（可单测），这里只消费
import { alertsOf, type BoardAlerts } from './adapter/alerts.ts';
import {
  normalizeRootPath,
  resolveWorkspaceRoot,
  type WorkspaceRootResolution,
} from './adapter/workspace-root.ts';
import { ancestorIds, focusedRoots, buildIndex, subtreeIds } from './domain/graph.ts';
import {
  findReusableNode,
  identityKeyOf,
  refsFromPaths,
  refTokensOf,
  type IdentityNode,
} from './domain/identity.ts';
import type { RollbackScope, SnapshotReason } from './domain/snapshot.ts';
import { describeMissingRefTargets, missingRefTargets } from './domain/refs-exists.ts';
import { nextTaskOf, type TaskCandidate } from './domain/next-task.ts';
import { decideLandingRebind } from './domain/landing.ts';
import {
  DEFAULT_SCAN_OPTIONS,
  NON_CODE_ARTIFACT_EXCLUDE,
  matchesGlob,
} from './domain/scanner.ts';

/**
 * 扫描默认排除项（FR-39h：默认排除 `node_modules`、**构建产物**、`.git`）。
 *
 * 目录名按前缀排除；文件用 glob（`**.map` 这类要跨目录，`*` 不跨 `/`）。
 * 注意：`lib` 也被排除 —— 本插件自己的工作区就是反例（首版扫描把 `lib/index.js`、
 * `client.js`、`.map` 全建成了"任务点"，用户一眼就看出不对）。
 */
export const DEFAULT_SCAN_EXCLUDE: readonly string[] = [
  // 非代码产物（虚拟环境 / 缓存 / 构建输出 / 日志）：与建树表**同一份定义**，
  // 否则就会重演"只排了 JS 生态"那一幕（见 NON_CODE_ARTIFACT_EXCLUDE 的注释）。
  ...NON_CODE_ARTIFACT_EXCLUDE,
  /**
   * ⚠️ **目录名一律写成 `**\/xxx`，不许写裸名**（0.3.31 真机 PEIS 取证的 bug）。
   *
   * `matchesGlob(path, glob)` 对**裸名**的判据是 `path === glob || path.startsWith(glob + '/')`
   * —— 也就是说裸名**只匹配仓库顶层**。而扫描器剪枝时传的是**工作区相对路径**，于是：
   *
   * ```
   * matchesGlob('node_modules',              'node_modules') = true
   * matchesGlob('Mobile/MPOut/node_modules', 'node_modules') = false   ← 嵌套的漏了
   * matchesGlob('PEIS.Web/bin/Debug/net8.0', 'bin')          = false   ← 嵌套的漏了
   * ```
   *
   * 真机后果（PEIS，约 9 万文件）：**每一个嵌套的 `node_modules` / `dist` / `bin` 都被完整遍历**，
   * 骨架预算（400 条）被构建产物吃满 ⇒ 建出来的树 refs 指向
   * `Mobile/MPOut/dist/build/h5/assets/pages-*.js`、`PEIS.Web/bin/Debug/net8.0` 这类**产物**而非源码。
   *
   * 同表里的 Python 那几条（`**\/.venv`）写法本来就是对的 —— 这次是把 JS/.NET 这几条对齐过去，
   * 并**补上 .NET 的 `bin` / `obj`**（此前完全不在表里）。
   */
  '**/node_modules',
  '**/.git',
  '**/.pm',
  '**/dist',
  '**/build',
  /**
   * ⚠️ **`lib` 刻意不在这里**（0.3.31 复查时从表里拿掉的）。
   *
   * 排查"扩大排除会不会误杀源码"时，在**用户真实仓库**里查到反例：
   *
   * ```
   * E:\Java\peisx\code\web-pc\src\lib\money.ts   ← 受版本控制，作者自己写的
   * E:\CSP\PEIS\PEIS\PEIS.RuleAdapter\wwwroot\lib\{bootstrap,jquery}\*.js  ← 第三方库
   * ```
   *
   * 同一个 `lib` 名字，一处是**源码**、一处是第三方库 —— 无法只靠目录名区分。
   * 而 `lib` 作为"构建输出"只在**库作者自己的仓库**里才成立（本插件的 `lib/` 就是产物），
   * 对使用者的仓库是随口猜。
   *
   * 所以取**保守**：宁可让第三方 `wwwroot/lib` 多进几条骨架，也不冒"把用户源码整目录藏起来"的风险。
   *
   * ⚠️ **论据更正**（0.3.32，独立审查实测）：我原先写"那几百条会被 `**.min.js` 后缀规则自然压掉"
   * —— **不成立**。实测 `wwwroot/lib` 下 465 条遍历条目里 `.min.js`/`.min.css` **0 条**，
   * 压掉它的是**骨架预算**（400 条封顶），不是后缀规则。结论（骨架里只剩 7 条）仍然对，
   * 但我当时写的**理由是错的**。真需要排掉自己仓库里的 `lib/` 时，用设置页的 `scanExclude`。
   * 真需要排掉自己仓库里的 `lib/` 时，用设置页的 `scanExclude` 显式指定。
   */
  '**/out',
  '**/esm',
  '**/cjs',
  '**/umd',
  '**/coverage',
  '**/.next',
  '**/.nuxt',
  '**/.turbo',
  '**/.cache',
  '**/.output',
  '**/storybook-static',
  '**/tmp',
  // .NET / MSBuild 的编译输出与中间产物（此前缺失）
  '**/bin',
  '**/obj',
  '**/publish',
  '**.map',
  '**.min.js',
  '**.min.css',
  '**.tsbuildinfo',
];
import {
  blockOf,
  emptyGraph,
  mutateAdd,
  mutateFlags,
  mutateFocus,
  mutateGate,
  mutatePatch,
  mutateRemove,
  mutateReparent,
  mutateSubscribe,
  mutateUnsubscribe,
  type Clock,
  type MutationContext,
  type MutationResult,
  type RandomSource,
} from './domain/mutate.ts';
import {
  checkDocument,
  type DocCheckResult,
} from './domain/docFormat.ts';
import { projectDocument, projectionFingerprint, branchPath } from './domain/project.ts';
import type {
  GraphSnapshot,
  NodeFlag,
  NodeKind,
  NodeRecord,
  DerivedState,
  Gate,
  ProgressStats,
  Ref,
  SelfState,
  Subscription,
} from './shared/types.ts';
import type { ConflictPolicy, PatchFields } from './domain/validate.ts';
import type { HeuristicCoefficients } from './weight/heuristic.ts';
import { collectSkeleton, DEFAULT_MAX_SKELETON_ENTRIES } from './ai/skeleton.ts';
import { AI_BUILD_EXCLUDE } from './ai/scope.ts';
import {
  AI_TREE_SYSTEM_PROMPT,
  DEFAULT_AI_MAX_OUTPUT_TOKENS,
  buildCoveragePrompt,
  buildTreePrompt,
  describeEstimate,
  estimateAiBuild,
  learnContextWindow,
  type AiEstimate,
  type SkeletonEntry,
} from './ai/prompt.ts';
import {
  callModelText,
  callTreeBuilder,
  llmStreamOf,
  type BuildTreeCallInput,
  type BuildTreeCallResult,
  type LlmStreamLike,
} from './ai/tree-builder.ts';
import { AI_REPAIR_SYSTEM_PROMPT, buildRepairPrompt, type RepairNodeView } from './ai/repair.ts';
import { parseRepairPlan, type RepairAction, type RepairParseResult } from './ai/repair-parse.ts';
import { planConsolidation, type ConsolidateNode, type ConsolidatePlan } from './domain/consolidate.ts';
import { describeTreeShape, summarizeTreeShape } from './domain/tree-shape.ts';
import {
  coreNameOf,
  decideRootNormalize,
  looksLikeEndpointName,
  projectNamePrefixLength,
} from './domain/root-normalize.ts';
import { analyzeTreeHealth, summarizeHealth, type HealthNode, type HealthReport } from './domain/tree-health.ts';
import { reshapeRootToProjectBody } from './ai/root-reshape.ts';
import {
  AI_REGROUP_SYSTEM_PROMPT,
  buildRegroupPrompt,
  parseRegroupPlan,
  validateRegroupPlan,
} from './ai/regroup.ts';
import { decideRootCollapse } from './domain/root-collapse.ts';
import { aiRunProgressOf, type AiRunProgress } from './ai/progress.ts';
import { shouldShard, shardSkeleton, type Shard } from './ai/shard.ts';
import {
  cacheKey,
  decideCache,
  diffSignatures,
  isReusableEntry,
  signaturesOf,
  type CacheVerdict,
  type SignatureDiff,
  type SignatureMap,
} from './ai/cache.ts';
import { readAiCache, writeAiCacheEntry } from './adapter/ai-cache-store.ts';
import { readAiUsage, writeAiUsage } from './adapter/ai-usage-store.ts';
import {
  emptyUsageLedger,
  formatUsageLine,
  lastProviderMeasuredTreeCall,
  recordUsage,
  usageStatsOf,
  type AiUsageCall,
  type AiUsageScenario,
  type AiUsageStats,
} from './ai/usage.ts';
import {
  HANDOFF_PROMPT_VERSION,
  HANDOFF_SYSTEM_PROMPT,
  buildHandoffPrompt,
  callHandoffSupplement,
  estimateHandoffSupplement,
  type HandoffEstimate,
  type HandoffSupplementText,
} from './ai/handoff.ts';
import { llmAvailable, resolveAiRoute, type AiRoute } from './ai/route.ts';
import { FileLockManager } from './subscriptions/locks.ts';
import { NotifyLedger, inSessionScope, noticeFor, type NotifyNode } from './notify/index.ts';
import {
  boundaryReminderText,
  planBoundaryWriteback,
  shouldHandleBoundary,
  type BoundNode,
  type BoundaryKind,
} from './session/boundary.ts';
import {
  pickReportCandidates,
  reportNudgeText,
  blindSpotText,
  uncoveredPaths,
  type CandidateNode,
  type ReportCandidate,
} from './session/report-candidate.ts';
import { clampTimeout } from '@deepseek-ai/dsh-timeout';
import { pmUserMessage } from './shared/message.ts';

/**
 * 订阅的风险等级与等待数（FR-110）。
 *
 * 等级取**最高**意图：`read < write < exclusive` —— 一个节点上只要有一条独占订阅，
 * 看板就该按"独占"提示（那才是用户需要知道的并行风险）。
 */
function subscriptionRiskOf(
  bindings: readonly Subscription[],
  locks: FileLockManager,
): { subscriptionRisk?: 'read' | 'write' | 'exclusive'; subscriptionWaiting?: number } {
  if (bindings.length === 0) return {};
  const rank = { read: 0, write: 1, exclusive: 2 } as const;
  let top: 'read' | 'write' | 'exclusive' = 'read';
  for (const binding of bindings) {
    if (rank[binding.intent] > rank[top]) top = binding.intent;
  }
  const waiting = bindings.filter(
    (binding) =>
      binding.intent !== 'read' && !locks.isHeldBy(binding.subscriptionId),
  ).length;
  return { subscriptionRisk: top, ...(waiting > 0 ? { subscriptionWaiting: waiting } : {}) };
}
import type { AiRefType, AiTree, AiTreeNode } from './ai/parse.ts';
import { isOutputLimitReason, parseTreeResponse, treeFromCached, type ParseOutcome } from './ai/parse.ts';
import { KvStoragePort, newProjectId } from './storage/kv-port.ts';
import { openFileStorage, PM_DIR } from './storage/file-port.ts';
import type { StoragePort } from './storage/port.ts';
import type { AuditRecord, ProjectMetaRecord } from './storage/schema.ts';
import { DATA_FORMAT } from './storage/schema.ts';

/** 插件配置（与 `src/index.ts` 的 schemastery Config 对应）。 */
export interface ProjectServiceConfig {
  refreshIntervalMs: number;
  conflictPolicy: ConflictPolicy;
  documentPath: string;
  snapshotMode: 'auto' | 'git' | 'patch' | 'full';
  aiWeightMeasurement: boolean;
  /** 零 token 启发式权重轨开关（§9.3a），默认关闭 —— 默认口径是按件数。 */
  heuristicWeight: boolean;
  /** 零 token 启发式权重系数（§9.3a）。 */
  heuristicCoefficients: HeuristicCoefficients;
  /** AI 建树用的模型路由（FR-81a）；留空则跟随宿主默认模型。 */
  aiProvider?: string;
  aiModel?: string;
  /** 单次 AI 建树的输出 token 上限（FR-81b 的预算闸门）。 */
  aiMaxOutputTokens: number;
  /**
   * 排除 glob（叠加在内置排除项之上）。
   *
   * 注：原先还有"扫描深度 / 单目录子项上限 / 节点数上限 / 包含 glob"四项 ——
   * 它们只服务"扫描工作区直接建树"那条产品路径，该路径已按用户口径整体删除，
   * 那四项随之变成**空旋钮**（改了没有任何效果），一并删掉；设置页不再显示它们。
   */
  scanExclude?: string[];
  /**
   * 关键事件回写会话（FR-112/113/81d），**默认开启**。
   *
   * 只发关键事件（完成/异常/枝完成/门控变化）且按会话裁剪 —— 这不是"全量播报"开关。
   */
  notifyKeyEvents?: boolean;
  /** 静默模式（FR-116）：彻底关闭回写（写入面与锁不受影响）。 */
  notifySilent?: boolean;
  /**
   * 会话边界（子代理 / 回合 / 会话结束）上的进度修正，**默认开启**。
   *
   * 零 token：只把该 actor 订阅过、且仍是 `pending` 的节点推成 `running`，
   * 并提醒模型用 `pm_report` 汇报真实进度。关掉它就完全不介入。
   */
  sessionBoundaryWriteback?: boolean;
  /**
   * 把"进度纪律"讲给模型听（FR-104a 外的零成本通道），**默认开启**。
   *
   * 两个机制都来自官方 system-prompt 文档：静态段（`section`）+ 缓存安全的动态事实（`context`），
   * 外加边界时往 inbox 投一条提醒（`agent.inject`，**不会唤醒** agent，因此不产生 token）。
   * 关掉它只影响"模型被告知"，不影响边界上的零 token 状态推进。
   */
  sessionBoundaryPrompt?: boolean;
  /**
   * **自动接续**（FR-162 ②），**默认关**。
   *
   * 开启后提示词里会多一句"做完一个节点就 `pm_next` 取下一条接着做"。
   * **它只是一句话**：插件不因此唤醒会话、不发注入（T11：唤醒 = 自动花钱），
   * 所以效果发生在用户下一次自然输入时，而不是"半夜自己开工"。
   */
  autoContinue?: boolean;
}

export interface ProjectServiceDeps {
  config: ProjectServiceConfig;
  capabilities: CapabilityReport;
  clock: Clock;
  random: RandomSource;
  /**
   * 工作区根（可选）。
   *
   * 兜底文件存储需要它才能落盘到 `.pm/`；主路线不需要。
   * DSH 的 cwd 是 per-call 值，所以这里通常是 undefined，
   * 由工具层随后用 `noteWorkspaceRoot()` 补上。
   */
  workspaceRoot?: string;
}

/**
 * 提示词/解析口径的版本号。
 *
 * **改这个常量 = 让所有旧缓存失效**：解析规则变了还复用旧结论，会给出与当前口径不符的树。
 * 提示词本身已经参与哈希（改了提示词自然失效）；这个版本号管的是"提示词没变但解析口径变了"。
 */
const AI_PROMPT_VERSION = 'tree-v3';

/** 把增量压成"给人看的一小段"（完整列表可能很长，全塞进返回值只会淹没重点）。 */
function changedSummary(diff: SignatureDiff): {
  added: string[];
  removed: string[];
  changed: string[];
} {
  return {
    added: diff.added.slice(0, 20),
    removed: diff.removed.slice(0, 20),
    changed: diff.changed.slice(0, 20),
  };
}

/**
 * 解析缓存里的半份文本（T9 续跑）。
 *
 * 复用**同一套**容错解析器：续跑不能因为"少了尾巴"就整份丢弃 —— 解析器本来就允许部分树。
 */
function safeParseCached(rawText: string | undefined): Extract<ParseOutcome, { ok: true }> | undefined {
  if (rawText === undefined || rawText.trim() === '') return undefined;
  try {
    const parsed = parseTreeResponse(rawText);
    return parsed.ok ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把缓存里那份**已解析的树**还原成"和解析结果同形"的东西。
 *
 * 实现收在 `ai/parse.ts` 的 `treeFromCached`（纯函数、可单测）——因为**预览与执行必须共用同一判据**，
 * 见 `ai/cache.ts` 的 `isReusableEntry`。这里只做类型收窄。
 */
function completeTreeOf(tree: unknown): Extract<ParseOutcome, { ok: true }> | undefined {
  const outcome = treeFromCached(tree);
  return outcome !== undefined && outcome.ok ? outcome : undefined;
}

/**
 * 缓存条目到底**能不能真的复用**（预览与执行必须共用这一个判据）。
 *
 * 实现收在 `ai/cache.ts` 的 `isReusableEntry`：它比 `decideCache` 严格 —— 指纹相同只是必要条件，
 * 条目结构还得过自检（空树 / 半份解析不出来 ⇒ 不可复用）。
 * 首版只在执行阶段做结构自检，预览却只看指纹，于是出现"确认框说不花钱、点下去调了模型"。
 */
function canReuseCached(verdict: CacheVerdict): boolean {
  if (verdict.kind === 'miss') return false;
  return isReusableEntry(verdict.entry);
}

/** 一个节点的看板视图（供 UI / 工具返回）。 */
export interface NodeView {
  id: string;
  name: string;
  parentId: string | null;
  kind: NodeKind;
  selfState: SelfState;
  derivedState: string;
  progress: number;
  weight: number;
  /** 权重来源（`heuristic` = 零 token 结构评分；`ai` = 模型测量）。 */
  weightSource?: 'ai' | 'heuristic';
  /** 权重依据（信号构成 / AI 评语），供 UI 展示"为什么是这个权重"。 */
  weightDetail?: Record<string, unknown>;
  focus: boolean;
  gate: NodeRecord['gate'];
  flags: NodeFlag[];
  description?: string;
  /**
   * **未完成时"还差什么"**（0.3.2 新增）：与 `description`（任务简述）分开。
   *
   * 客户端 `client/contract.ts` 里有同名字段（跨 HTTP 传输，两处必须同步）。
   */
  note?: string;
  /** `note` 最后一次被写入的时间（ISO）。 */
  noteUpdatedAt?: string;
  refs?: Ref[];
  autoCreated: boolean;
  childCount: number;
  leafCount: number;
  unfinishedLeafCount: number;
  blockedBy: string[];
  revision: number;
  updatedAt: string;
  updatedBy: string;
  addedMidway: boolean;
  /**
   * FR-158 ③：本轮建树没再提到它 → 疑似遗留（**只标不删**，等用户确认）。
   *
   * 注意它**照常计入统计**：`stale` 是"建议你决定去留"，不是"不算数"。
   * 客户端 `client/contract.ts` 里有一份同名字段（跨 HTTP 传输，两处必须同步）。
   */
  stale?: boolean;
  /** 优先级 1..10（1 最高）：只服务"未完成的先做哪个"，**不参与完成度**。 */
  priority?: number;
  /** 优先级来源：`ai` = 建树时模型估的；`user` = 人改过（模型不覆盖）。 */
  prioritySource?: 'ai' | 'user';
  /** 待审查（FR-164）：画布显示审查角标；取任务时压过关注；审完消失、父审通整枝。 */
  needsReview?: boolean;
  /** 完成简报里还有"需要补充/处理"的事 ⇒ 界面黄底 + 感叹号示警。 */
  hasFollowUp?: boolean;
  /** 最后一次改动这个节点的会话 id（供"跳转到该会话"用；人手动改不覆盖）。 */
  lastSessionId?: string;
  subscriptionCount: number;
  branchPath: string[];
}

/** 看板整体快照（面板一次拉取的全部内容）。 */
/**
 * 待确认的整枝删除（`nodeId → 待确认信息`）。
 *
 * **由 AI/会话发起**的删除在这里登记，看板据此把这枝标红（用户口径："由会话引起的节点删除需要审核，
 * 并在流程图上红色高亮标记，知道要删哪个"）。用户确认/拒绝后清除。
 * 只放内存：确认令牌本身也是内存态（重启即失效），两者生命周期一致 —— 不假装持久化。
 */
/**
 * 会话"忙"标记的有效期（毫秒）。
 *
 * 为什么需要：`agent/status: running` 之后可能**再也没有** `idle`（会话被强杀、宿主重启等），
 * 留着一条永不失效的"忙"会让图标永远转圈 —— 那比不转更糟（谎称有人在干活）。
 * 超过这个时长没有新信号就视为失联，退回按节点 `updatedAt` 判断。
 */
const BUSY_SESSION_TTL_MS = 5 * 60_000;

/**
 * "上一轮动过的节点"每个会话最多记多少个（0.3.17）。
 *
 * 只用来在图上点几处（"它上次在弄的"），**不需要**装下一整轮的全部节点 ——
 * 一个建树回合可能写几十上百个节点，全留着既占内存、也会把整张图点亮，
 * 反而看不出"它在弄哪块"。
 */
const MAX_LAST_TURN_NODES = 40;

/**
 * **文件活动**采集的三个参数（0.3.68）。
 *
 * 现场：用户在 updater 工作区看着一个会话改 Rust 代码（`pkgbuild.rs`），
 * 而这一轮一个节点都没写 ⇒ 图上什么都没有。节点的 `refs` 声明了"它覆盖哪些文件"，
 * 所以"**这些文件刚被改过**"就是"这个节点的代码正在被改"的**事实**。
 *
 * - `ACTIVITY_POLL_MS`：只在本工作区**有会话在跑**时轮询（没有就停），
 *   一次 `git status` + 若干 `stat`，4 秒一次对宿主可忽略；
 * - `HOT_FILE_WINDOW_MS`：改动在 10 分钟内算"正在改"（一个工作步的量级，
 *   与 `LIVE_FRESH_WINDOW_MS` 同一口径）；
 * - `MAX_ACTIVITY_FILES`：脏仓库里 `git status` 可能列出几千个文件，
 *   单次只看前 400 个（够覆盖"正在改的那几个"），防止轮询被拖成几秒。
 */
const ACTIVITY_POLL_MS = 4_000;
const HOT_FILE_WINDOW_MS = 10 * 60_000;
const MAX_ACTIVITY_FILES = 400;
interface PendingRemoval {
  confirmToken: string;
  policy: 'record' | 'code' | 'comment';
  preview: string;
  origin: string;
  at: string;
}

/** 待确认删除的登记表（只放内存：确认句柄本身也是内存态，两者生命周期一致）。 */
type PendingRemovalMap = Map<string, PendingRemoval>;


export interface BoardSnapshot {
  projectId: string;
  projectName: string;
  nodes: NodeView[];
  overall: ProgressStats;
  focused: ProgressStats;
  focusedRootIds: string[];
  unfinished: NodeView[];
  conflicts: Array<{ conflictId: string; nodeId: string; code: string; message: string }>;
  /** 未完成扫描带（FR-46c）：叶节点按图序。 */
  scanBand: Array<{ nodeId: string; name: string; derivedState: string; isFocus: boolean }>;
  degradation: string[];
  /** FR-174：宿主侧的 error/warn 警示（口径见 `alertsOf`）。 */
  alerts: BoardAlerts;
  snapshot: { mode: 'git' | 'patch' | 'full'; reason: string };
  /** 每个节点有几个可用回滚点（`nodeId → 数量`）；菜单据此决定「回滚」显不显示。 */
  rollbackPoints: Record<string, number>;
  confirmChannel: string;
  /**
   * **当前正在真干活的会话 id**（`agent/status: running` 且尚未 `idle`/`disposed`）。
   *
   * 为什么给"具体是哪些"而不是"有几个"：客户端能拿它跟**自己的会话 id** 对上，
   * 从而判断"这个面板对应的会话是不是正在跑" —— 计数做不到这件事。
   *
   * 为什么要它：`derivedState === 'running'` 只说明"被启动过"，而"有没有人在跑"是**会话的事**。
   */
  busySessionIds: string[];
  /**
   * **只属于本工作区**的忙会话（0.3.67，`busySessionIds` 的子集）。
   *
   * 用户现场：一个会话正在 updater 工作区里改 Rust 代码（这一轮一个节点都没写），
   * 而 `busySessionIds` 是**跨项目全局**的 —— 拿它直接显示"有人在跑"会连别的窗口
   * 一起算进来。这里按每个会话自己的工作区根过滤，客户端据此显示
   * "**有会话正在这个工作区里跑**"（不指向任何节点）。
   *
   * 根取不到 ⇒ 不计入（宁可不报，也不替它认领一个工作区）。
   */
  busySessionIdsHere: string[];
  /**
   * **代码正在被改的节点**（0.3.68）：窗口内（10 分钟）改动的文件落在节点的 `refs` 里。
   *
   * 只在"本工作区有会话在跑"时才非空 —— 人自己改文件不算"会话在动它"。
   * 这是"节点级 loading"的**第三条事实**（前两条：宿主报的 `activeNodeIds`、
   * 旧宿主的"会话在忙 + 时间窗"），也是唯一能覆盖"改了代码但还没写节点"的证据。
   */
  hotNodeIds: string[];
  /** 窗口内改动文件的数量与最新时间（角标文案用）；没有就是 `null`。 */
  activity: {
    files: number;
    at: string;
    uncovered: number;
    /** 未归属改动的路径（≤50）：面板的「为这些文件新建节点」入口用它。 */
    uncoveredPaths: string[];
  } | null;
  /**
   * **这一轮里真的被忙碌会话动过的节点**（0.3.11）。
   *
   * 这是"该不该转圈"的**首选依据**（见 `client/liveness.ts`）：会话忙 ≠ 在动某个节点，
   * 而"节点最近多少秒内被写过"这种窗口两头都错过（宽了把 32 小时前的旧节点转起来、
   * 紧了把干活途中还没补记的节点掐掉）。宿主手上有**事实**，就报事实。
   */
  activeNodeIds: string[];
  /**
   * **忙会话"上一轮"动过的节点**（0.3.17，用户口径："标出有会话在跑 + 上一轮的节点"）。
   *
   * 与 `activeNodeIds` 的区别正是这次要表达的东西：一个会话正在读代码/跑命令时，
   * **这一轮**还没写过任何节点（`pm_*` 是收尾时才调的），但**上一轮**弄过哪些节点是已知的。
   * 客户端用**另一种视觉**标它们（"它在跑，上次弄的是这几个"），
   * 而不是把它们混进"正在动" —— 那是谎称。
   */
  lastTurnNodeIds: string[];
  document: { path: string; exists: boolean; legal: boolean; violations: string[] };
  dataFormat: number;
  /** 最近一次外部改动（R4/R6）；无则为 null。 */
  externalChange: {
    kind: string;
    path: string;
    at: string;
    documentLegal?: boolean;
  } | null;
  /** 当前监听目标（诊断用）。 */
  watchTargets: string[];
  /** 由 AI 发起、等待人工确认的整枝删除（画布据此**标红**：审核时要知道删的是哪一个）。 */
  pendingRemovals: Array<{
    nodeId: string;
    name: string;
    policy: 'record' | 'code' | 'comment';
    preview: string;
    origin: string;
    at: string;
  }>;
  /**
   * **正在跑的 AI 建树进度**（FR-167）；没有在跑时为 `null`。
   *
   * 为什么放进看板载荷而不是新开一条通道：面板本来就在轮询/接收看板快照，
   * 复用它是"一处数据、一处渲染"，不必为一条进度条再引一套订阅。
   */
  aiRun: AiRunProgress | null;
  /**
   * **宿主侧此刻是否真的在跑一轮 AI 建树**（0.3.64）。
   *
   * 与 `aiRun` 的区别是刻意的，两个都必要：
   * - `aiRun` 是**进度快照**，完成/失败之后仍然保留（用户要看"刚才花了多少"）；
   * - 本字段是**事实**：`aiBuildTree` 还在执行（扫描 / 调用模型 / 逐片落库 / 根归位 / 收尾）。
   *
   * 为什么需要它：面板原先只用**自己那次 fetch 的存活**当"正在生成"的判据。
   * 请求一旦被浏览器/代理掐断（真机现场：挂了 11 分 36 秒后 `Failed to fetch`），
   * 按钮立刻回到空闲态、可**树还在被宿主改** —— 用户原话："生成按钮没变化，树却在变化"。
   * 面板必须能读宿主的事实，而不是拿自己那条连接去推断。
   *
   * **按项目过滤**：只有"这一轮建的那个项目"的看板为 `true`，别的项目如实 `false`。
   */
  aiBuildRunning: boolean;
  /**
   * **上一轮建树的最终结果**（0.3.70，异步建树）。
   *
   * 异步之后结果不再走 HTTP 响应（长连接必被掐），而是随看板回传：
   * 面板拿它判断"我刚发起的那一轮结束了没有、结果是什么"。
   * **按项目过滤**：只有那一轮建的那个项目才看得到。
   */
  aiLastBuild: AiLastBuildView | null;
  /**
   * 工作区根的解析结果（诊断用）。
   *
   * 面板空着的头号原因就是这里为 `none` —— 让它直接可见，省得再猜。
   */
  workspaceRoot: { value: string | null; source: string; detail: string };
}

/**
 * **异步建树的结果**（0.3.70）。
 *
 * 只放面板渲染需要的东西：成功时的摘要（与原来的 HTTP 成功体同口径）+ 失败时的一句话。
 * `at` 是**发起时刻**（不是完成时刻）：面板拿它跟自己那次请求的开始时间对，
 * 判断"这是不是我刚发起的那一轮"，避免把上一轮的结果当成本轮的。
 */
export interface AiLastBuildView {
  at: string;
  projectId: string;
  status: 'ok' | 'error' | 'denied' | 'aborted';
  /** 失败/取消时的一句人话。 */
  message?: string;
  created?: number;
  updated?: number;
  removed?: number;
  proposed?: number;
  failures?: number;
  /** 失败样例（0.3.73）：只留前几条原因，否则"失败 39 个"没法解释、也没法修。 */
  failureSamples?: string[];
  notes?: string[];
  cache?: {
    state: 'hit' | 'resume' | 'miss';
    savedTokens?: number;
    changed?: { added: string[]; removed: string[]; changed: string[] };
  };
}

/** **AI 修树**的一条执行结果（0.3.76）。 */
export interface AiRepairApplied {
  kind: 'add' | 'merge' | 'move' | 'rename' | 'describe' | 'split' | 'delete';
  /** 节点名或新增节点的名字（面板直接显示）。 */
  target: string;
  nodeId?: string;
  status: 'ok' | 'skipped' | 'failed';
  message?: string;
}

export interface AiRepairCounts {
  added: number;
  moved: number;
  renamed: number;
  described: number;
  merged: number;
  split: number;
  deleted: number;
  failed: number;
  skipped: number;
}

export interface AiRepairResultOk {
  status: 'ok';
  summary: string;
  /** 只提议（`apply:false`）时为空数组。 */
  applied: AiRepairApplied[];
  counts: AiRepairCounts;
  /** 执行前自动打的那个回滚点（批量：取第一个；没建成则缺席）。 */
  snapshot?: string;
  route: string;
  nodeCount: number;
  uncertain: Array<{ nodeIds: string[]; question: string }>;
  rejected: Array<{ reason: string; raw: unknown }>;
  mechanical: ConsolidatePlan;
}

/** 全零的计数（`apply:false` 与初始化共用）。 */
function emptyRepairCounts(): AiRepairCounts {
  return {
    added: 0,
    moved: 0,
    renamed: 0,
    described: 0,
    merged: 0,
    split: 0,
    deleted: 0,
    failed: 0,
    skipped: 0,
  };
}

/** 一次写入的对外结果（工具返回与 UI 都用它，保证行为一致 FR-71）。 */
export type ApplyResult =
  | {
      status: 'ok';
      nodeId: string;
      revision: number;
      autoFixes: string[];
      attempts: number;
      /**
       * **接受了写入、但有话要说**（0.3.2 新增，可选）。
       *
       * 与 `denied` 的区别是决定性的：`warnings` 表示**写进去了**，只是有些事实需要如实告知
       * （当前唯一来源：`refs` 里有指向不存在路径的条目）。用它来消灭"静默接受" ——
       * 真机教训是写错的 `refs` 被照单全收、事后无从察觉（使用报告 §5.6 第 9 条）。
       */
      warnings?: string[];
    }
  | {
      status: 'denied';
      reason: string;
      code: string;
      message: string;
      hint?: string;
      latestRev?: number;
    }
  | { status: 'needs-confirm'; confirmToken: string; preview: string; action: string }
  | { status: 'arbitrate'; conflictId: string; code: string; message: string };

/**
 * **批量删除整枝的结果**（会话工具 `pm_remove` 的批量形态）。
 *
 * 批量删除刻意做成"**逐枝独立判定**"：某一枝被拒（回滚锁 / CAS 过期 / 树已变）
 * **不影响**其他枝被删掉，并把失败逐条如实回报 —— 而不是"一半成功却报整体失败"
 * 或"一条失败就全撤"（后者会让"删 5 个 stale 节点"永远做不到）。
 */
export interface RemoveBatchResult {
  status: 'ok' | 'partial' | 'denied' | 'needs-confirm';
  /** 实际删掉的枝根节点 id（含被并入上层目标、因而没单独删的节点）。 */
  removed: string[];
  /** 逐条失败原因（节点名 + 为什么），空数组表示全部成功。 */
  failures: Array<{ nodeId: string; name: string; reason: string }>;
  /** 只有一个目标节点时给 `nodeId`（供既有单节点调用方读取）。 */
  nodeId?: string;
  revision?: number;
  confirmToken?: string;
  preview?: string;
  action?: string;
  code?: string;
  message?: string;
  hint?: string;
}

/**
 * 一次会话边界修正的结果（`sessionBoundary`）。
 *
 * `reminder` 是**给模型看的那句话**本身：调用方（`src/index.ts`）可以直接把它投进会话，
 * 也可以只记日志 —— 但服务自己已经投过一次（`injected`），所以正常路径不需要再投。
 */
export interface BoundaryOutcome {
  /** 本次推进的节点数（`pending + 0` → `running`）。 */
  patches: number;
  /** 是否真的把提醒投进了会话（`agent.inject` 成功）。 */
  reminded: boolean;
  /** 仍在进行中的节点名（最多 8 个，用于展示）。 */
  stillRunning: string[];
  /** 仍未完成的进行中节点**总数**（提醒里说的是这个数）。 */
  runningTotal: number;
  /** 提醒原文（没有可提醒的内容时为 undefined）。 */
  reminder?: string;
  /** 没做任何事的原因（去抖 / 没订阅 / 设置关掉了）。 */
  skipped?: string;
}

/**
 * 哪些失败原因值得**改成分批重试**。
 *
 * 只挑"**规模**导致的失败"：空返回、被 token 上限截断 —— 这两样的共同点是
 * **把一次大请求拆成几次小请求就可能好**。
 *
 * `llm-unavailable` / `call-failed` / `aborted` 不在此列：模型没了/网络断了/人取消了，
 * 分十批也一样失败，重试只是多花钱。
 *
 * **`invalid-output` 也不在此列**（这是被 e2e 抓出来后收紧的）：它的典型情形是
 * "模型压根没按格式答"（写了一整段解释），那种情况分批同样救不了；
 * 而"被截断导致的 JSON 不闭合"现在有自己的原因码 `truncated`（判据同源，见 `tree-builder.ts`）。
 */
const SHARD_RETRY_REASONS: ReadonlySet<string> = new Set([
  'empty-output',
  'truncated',
]);

/**
 * **"本轮提到过"的判据集合**（0.3.61）。
 *
 * 单次建树 = 这一棵树的提案；分批 = **所有片提案的并集**。判据本身（名字 / 身份键 /
 * 引用路径）只有一份实现（`mentionedInScope`），差别只在"集合里装了谁"。
 */
interface MentionScope {
  names: ReadonlySet<string>;
  identities: ReadonlySet<string>;
  tokens: ReadonlyArray<ReadonlyArray<string>>;
}

/**
 * AI 建树的**成功**返回。
 *
 * 抽成类型别名是为了让"分批路径"与"单次路径"共用同一份形状 ——
 * 两条路径各写一份返回类型，迟早会漂移成"面板上有的字段分批时没有"。
 */
export interface AiBuildTreeOk {
  status: 'ok';
  projectName: string;
  created: number;
  updated: number;
  /** 清掉的阶段 A 草稿枝数（`replaceAutoDraft` 生效时 > 0）。 */
  removed: number;
  failures: Array<{ name: string; reason: string }>;
  notes: string[];
  estimate: AiEstimate;
  /** 模型给的节点数（落库前的原始数量）。 */
  proposed: number;
  /**
   * 缓存走的哪条路（T6/T9）：`hit` 整份复用、`resume` 复用上次被中断的结果、
   * `miss` 真的调了模型。
   */
  cache: {
    state: 'hit' | 'resume' | 'miss';
    savedTokens: number;
    changedPaths: { added: string[]; removed: string[]; changed: string[] };
  };
}

/**
 * **数值宽容与进度夹紧**：实现在 `src/shared/number.ts`（0.3.28 抽出的无依赖模块）。
 *
 * 为什么服务层也用同一份：`src/tools/index.ts` 里那份只管**工具入口**，
 * 而 `reportBatch` 是**逐项**往下传的（`pm_report` 最多 50 项）——
 * 模型给 `progress: "0.6"` 时那一项会直接 `E_REPORT_ITEM` 整项失败，而不是被宽容掉。
 * 讽刺的是 0.3.18 做这个转换的**起因**就是 `pm_report` 里 `"progress": "0.3"` 那次事故。
 *
 * ⚠️ 两个历史坑都记在这里，免得再踩：
 * ① **不许写成类的 `static`** —— 静态方法里引用类名会被打包器改名搞坏
 *    （实测 `Service is not defined`，e2e 一次挂 6 条）；
 * ② **不许放回 `tools/index.ts`** —— 那个模块依赖 `@deepseek-ai/dsh-tools`，
 *    测试直接引用纯函数会被拖进宿主依赖树而整文件失败（实测同样挂 6 个文件）。
 */
/**
 * **按 `updatedAt` 从新到旧排序**（0.3.34）。
 *
 * 用途：同一个工作区根下有多个项目时，"用户刚建的那棵"必然是 `updatedAt` 最新的
 * （见 `bindProjectToRootLocked` 的注释里那段真机现场）。
 *
 * 为什么用字符串比较而不是 `new Date()`：宿主的时间戳是**统一的 ISO 字符串**
 * （`YYYY-MM-DDTHH:mm:ss.sssZ`），字典序与时间序**一致**，而 `Date.parse` 对
 * 非法值会返回 `NaN` 让排序整体失效（`NaN` 参与比较永远是 false ⇒ 顺序不变）。
 * 拿不到字段的排到最后，不抛。
 */
function sortByUpdatedAtDesc<T extends { updatedAt?: unknown }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => {
    const av = typeof a.updatedAt === 'string' ? a.updatedAt : '';
    const bv = typeof b.updatedAt === 'string' ? b.updatedAt : '';
    if (av === bv) return 0;
    return av < bv ? 1 : -1;
  });
}

function numberOfValue(value: unknown): number | undefined {
  return numberOf(value);
}

/**
 * **进度值归一**：宽容转换 + **夹紧到 [0,1]**（0.3.27）。
 *
 * 为什么夹紧而不是拒绝：模型给 `1.5` / `-0.1` 这类越界值时，旧行为是**整条汇报失败**
 * （schema 校验不过 ⇒ 那一项白写）。夹到边界比"什么都不记"更符合直觉，也不会让
 * 一次汇总里 49 项成功、第 50 项因数值越界整项丢掉。语义上 `1.5` 就是"满了"。
 */
function clampProgressValue(value: unknown): number | undefined {
  return clampProgress(value);
}

/**
 * 项目服务。
 */
export class ProjectService {
  readonly route: StoragePort['route'];

  private readonly ctx: Context;
  private readonly port: StoragePort;
  private deps: ProjectServiceDeps;

  /**
   * 文件级锁与等待队列（FR-106/107/108/110，§13.4）。
   *
   * 进程内内存态：锁是"同一时刻谁在写"的运行时事实，不落库（重启即全部释放 —— 这正是
   * FR-108 想要的"不留僵尸锁"）；订阅记录本身仍然落库（那是可审计的事实）。
   */
  private readonly locks = new FileLockManager();
  /**
   * 回写去重账本（FR-116）。
   *
   * 记的是"每个节点最后一次**已通知**的状态"：同一状态不重复推，状态再变还能继续推。
   * **只有真的投递成功才记账** —— 没有会话可投时不记，否则会话后来订阅了就永远收不到。
   */
  private readonly notifyLedger = new NotifyLedger();
  /** 边界修正的去抖记录（actorId → 上次处理时间）。 */
  private readonly boundarySeen = new Map<string, number>();
  /**
   * 绑定事实的**同步**快照（actorId → 该 actor 订阅的节点）。
   *
   * 存在的唯一理由：`ctx.systemPrompt.context()` 的 provider 是**同步函数**，
   * 而事实源在存储里、只能异步读。所以每次 `derive()` 顺手刷新这份投影，
   * provider 读它 —— 代价是一次 O(节点×绑定) 的内存整理，换掉"provider 里 await"这种不可能的事。
   */
  private readonly boundFacts = new Map<string, BoundNode[]>();
  /**
   * **本回合各会话碰过的工作区路径**（进度自动回写 ②的证据来源）。
   *
   * 为什么按会话收在这里而不是去查 git：
   * - 便宜且准：写工具（`write` / `edit` / `str_replace_editor`）都必须过 `tools/pre-execute`，
   *   那里已经有 `touchedPathsOf(view.args)`（跨项目审核门就在用同一份）；
   * - git 只能告诉你"仓库现在有什么差异"，**分不出"哪次会话碰的"**，也看不见未提交之外的语义。
   *
   * 生命周期：`noteSessionTouched` 累加，回合边界消费后清空（`takeSessionTouched`）——
   * 不清就会让下一回合永远带着上一回合的文件，提醒变成噪音。
   */
  private readonly sessionTouched = new Map<string, Set<string>>();
  /**
   * **本回合该会话是否已经汇报过进度**（`pm_report` / `pm_finish` 被调用过）。
   *
   * 这是 ① 的核心判据：有了它，边界才知道该不该催 —— 早先的边界逻辑**完全不知道**
   * 这一回合有没有回写过，所以它永远只推 `pending → running`，推不到收尾（实测后果：
   * 32 个叶节点全卡在 0.50–0.70、完成数 0，整体比例冻在 0.649）。
   */
  private readonly sessionReported = new Set<string>();
  /**
   * 待确认的整枝删除登记表（FR-158 之外的"审核可见性"）。
   *
   * **由 AI/会话发起**的删除在这里登记：看板据此把这枝**标红**，用户在流程图上一眼看出"要删哪个"。
   * 用户确认（或拒绝）后立即清除。只放内存 —— 确认句柄本身也是内存态（重启即失效），生命周期一致。
   */
  private readonly pendingRemovals: PendingRemovalMap = new Map();
  /**
   * 运行中的建树进度（FR-167）。
   *
   * **只在真的在跑时有值**，跑完/失败/取消立刻清掉 —— 留着它会让面板显示一条"永远 90%"的假进度条。
   */
  private aiRunProgress: AiRunProgress | null = null;
  /**
   * **这一轮建树是为哪个项目跑的**（0.3.36）。
   *
   * 为什么必须有：`aiRunProgress` 是**服务级全局**（一轮建树就是一轮，与"当前绑定"无关），
   * 而分批建树的**每一片落库都会切换绑定** ⇒ 面板此时请求到的 board 可能属于另一个项目，
   * 于是 `aiRun` 读到 `null`：**进度条凭空消失，用户以为跑完了**
   * （真机现场：35 次调用、27 万 token 还在涨，面板却什么都没显示）。
   *
   * 有了它就能**只在"这一轮真正在建的那个项目"的看板上**给出进度；
   * 别的项目如实回 `null`（不把自己没在干的事说成在干）。
   */
  private aiRunProjectId: string | null = null;
  /**
   * **正在跑的建树调用的中止句柄**（FR-168）；没有在跑时为 `null`。
   *
   * 为什么要显式通道而不是"连接断了就中止"：后者是**推断**（宿主/代理/浏览器任何一环都可能
   * 让连接状态变得难以解释），而取消是用户的一次**明确表态**。两者混在一起，会出现
   * "用户没点取消，调用却被中断"这种无从解释的现象。
   */
  private aiBuildAbort: AbortController | null = null;
  /** 用户是否已经明确要求取消这一轮建树（分批时用来不再发起下一片）。 */
  private aiCancelRequested = false;
  /**
   * **同一时刻只允许一轮建树**（0.3.60，并发改树处理）。
   *
   * 两轮建树并行会互相踩：它们各自读一份图、各自 upsert，`replaceAutoDraft` 还会清掉
   * 对方刚建的节点；落点锁也会互相覆盖（一个 enterOperation 把另一个的项目拨回去）。
   * 用户能观察到的现象是"点了两次重建，树变成两次的混合体，节点数对不上"。
   *
   * 面板的按钮已经会禁用，但**路由 + 工具 + 两次点击竞态**都可能绕过 UI，
   * 所以这条闸门必须落在服务层：**第二次调用直接拒绝**，并给一句能照做的提示。
   */
  private aiBuildRunning = false;
  /**
   * **这一轮建树落在哪个项目**（0.3.64，用户真机反馈："生成按钮没变化，树却在变化"）。
   *
   * 为什么不能只靠 `aiRunProjectId`：那个字段在**第一次模型调用**时才写，
   * 而"扫描骨架 / 组织提示词 / 落库 / 根归位"同样是这一轮的一部分 ——
   * 面板需要在这整段里都能说"正在生成"，否则按钮看起来是空闲的、树却在变。
   *
   * 为什么也不能只靠全局的 `aiBuildRunning`：别的项目在建树时，本项目的面板
   * 不该把自己没干的事说成在干（与 `aiRunProjectId` 的同一条口径）。
   */
  private aiBuildProjectId: string | null = null;
  /**
   * **上一轮建树的最终结果**（0.3.70，异步建树）。
   *
   * 为什么必须有：`POST /pm/ai/build` 改成立即返回后，"结果"不能再走 HTTP 响应 ——
   * 长连接必被掐断（0.3.63 真机现场：请求挂了 **11 分 36 秒**后 `Failed to fetch`，
   * 而树其实建好了）。结果落在服务内存里、随看板回传，面板据 `at` 判断
   * "这是不是我刚发起的那一轮"。
   *
   * 生命周期：新一轮开始时清空；跑完写入；宿主重启即失效（面板会如实说"结果丢了"）。
   */
  private aiLastBuild: AiLastBuildView | null = null;
  /**
   * **异步建树的"已占位、还没进到运行态"标记**（0.3.70）。
   *
   * `startAiBuild` 是同步占位、后台开跑的：从"返回 started"到 `aiBuildTree` 内部
   * 把 `aiBuildRunning` 置真，中间隔着几个 await（绑定项目）。没有这个标记，
   * 两个几乎同时的请求都会通过闸门。
   */
  private aiBuildPendingToken: symbol | undefined;
  /**
   * **这一轮建树的实际用量**（提供方回报的真实 `usage`，分批时逐片累加）。
   *
   * 单独存一份而不是去账本里现查：账本是**跨轮次**的流水（还混着别的场景），
   * 而面板要显示的是"**刚刚这一轮**花了多少"。第 1 片开始时清零（见 `callTreeBuilderWithProgress`）。
   */
  private aiRunActual: { inputTokens?: number; outputTokens?: number } | undefined;
  /**
   * **会话忙闲表**（会话 id → 最后一次"已知在忙"的时刻）。
   *
   * 由 `src/index.ts` 挂在 DSH 的 `agent/status`（`running` 记忙、`idle` 记闲）与
   * `agent/disposed`（移除）上。只放内存：会话本身也是进程内对象，进程重启后重新记账即可。
   *
   * ## 为什么带上 `nodeIds`（0.3.11）
   *
   * 这里本来只记"这个会话从什么时候开始忙"。但**"忙"不等于"在动某个节点"** ——
   * 真机两次踩反方向：
   * - 只看"所属会话在忙" ⇒ 一个忙碌会话历史上写过的 **65/86** 个节点整片转圈
   *   （最久的 32 小时前写的）：**不该转的转了**；
   * - 又加一道"90 秒内被写过"的窗口 ⇒ 实测 **0 个**转圈：`updatedAt` 只在
   *   **插件工具写节点**时刷新，而干活的顺序是"读代码、改代码 → 收尾才补记"，
   *   干活途中时间戳本来就是旧的 ⇒ **该转的没转**。
   *
   * 所以别再用"多少秒算刚动过"去猜，改记**事实**：这个会话在这一轮里**真的动过哪些节点**。
   * 客户端据此转圈（见 `client/liveness.ts`），窗口那套退成兜底。
   */
  private readonly busySessions = new Map<
    string,
    {
      /**
       * **最后一次"会话在忙"信号的时刻**（只有 `agent/status: running` 会刷新它）。
       *
       * ⚠️ **写入路径不许碰它**（0.3.13 独立审查的 M2）：它测的是"信号新鲜度"，
       * 用来兜住"漏收 idle 事件"。早先 `noteNodeTouched` 也刷新它，等于让"仍在写节点的
       * 会话"永远不会因 TTL 过期 —— 那是把失联检测交给了写活动，语义错了。
       */
      at: string;
      /**
       * 这一轮动过的节点 → **最后被动它的时刻**（epoch 毫秒）。
       *
       * 为什么要存时刻而不只是个集合（M4）：兜底段会把"agent status 仍报 running"的会话
       * 也算作忙，若那条 status 卡住了，一份几小时前的节点清单会被**重新报成 active** ——
       * 直接回到用户报的"不相关的节点也在 loading"。所以此处按时刻过滤。
       */
      nodeIds: Map<string, number>;
    }
  >();

  /**
   * **每个会话"上一轮"动过的节点**（0.3.17）。
   *
   * 回答的是"这个会话在弄哪块"，用于图上的第二种标记（虚线/浅色"它上次在弄的"）——
   * 与 `activeNodeIds`（"**这轮**真的在动的"）刻意分开：一个会话正在跑、这一轮还没写节点时，
   * 前者有内容而后者为空，图上就能说"它在跑，上次弄的是这几个"，**不必**谎称正在动它们。
   *
   * 上限 `MAX_LAST_TURN_NODES`：只用来点几处，不需要装下一整轮的全部节点。
   */
  private readonly lastTurnNodeIds = new Map<string, string[]>();

  /** 边界修正的累计统计（诊断页/设置页显示"这一层到底有没有在干活"）。 */
  private readonly boundaryStats = {
    runs: 0,
    patches: 0,
    reminders: 0,
    injected: 0,
    /**
     * 「进度自动回写」里**催了模型汇报**的次数（batch 69）。
     *
     * 单独计数是刻意的：它与上面那个 `reminders` 不是一回事 —— 后者是"还有节点在进行中"的
     * 泛泛提醒，前者是"本回合确实改了文件、但你没汇报，按 refs 该看这几个节点"的**有证据**提醒。
     * 混在一起就分不清"机制在干活"和"机制在空转"。
     */
    reportNudges: 0,
    lastNudgeActorId: '' as string,
    /** 「树上缺节点」被提醒过的次数（blindSpotText 命中）。与 reportNudges 分开计数，才能分辨机制在干嘛。 */
    blindSpotNudges: 0,
    lastKind: '' as string,
    lastActorId: '',
    lastAt: '',
  };
  /**
   * 提示词层的注册状态。
   *
   * 为什么要记它：设置页会写"开启（状态推进 + 提示词纪律）"，而**真机上这一层曾经静默没挂上**
   * （未在 `inject` 里声明的服务在 cordis 里是 PENDING 的，属性读回来是个没有方法的待定对象，
   * 结构化探测于是判定"不可用"）。显示"已生效"而实际没生效，正是本项目最不能接受的那类
   * 不实陈述 —— 所以这个状态必须可见（设置页据此改口径）。
   */
  private promptRegistration: 'pending' | 'registered' | 'unavailable' = 'pending';
  /**
   * 官方注入进来的 `agents` 注册表（`ctx.inject(['agents'], …)` 交进来的）。
   *
   * 不写进插件的 `inject` 数组：`notify` 是可选能力，缺了它插件仍应正常工作
   * （§19.4 不变量：可选能力缺失不得阻断加载）。
   */
  private agentsService: { get?: (id: string) => unknown } | undefined;
  /** agents 缺失只警告一次。 */
  private agentsMissingWarned = false;
  /** 已经说明过"这个会话不在注册表里"的会话 id（有界，见 `noteAgentGone`）。 */
  private readonly agentGoneNoted = new Set<string>();
  /** 投递通道形状不对只警告一次（见 warnDeliveryShape）。 */
  private deliveryShapeWarned = false;
  /**
   * **注入失败的累计次数**（0.3.2 新增）。
   *
   * 为什么要有这个数：`agent.inject()` 声明为 `void`，真正拒绝这条消息的是**宿主的持久化
   * 管线**（v4 准入校验），异常可能落在 `inject()` 之外 —— 那时插件侧既没有返回值也没有
   * 异常，`/pm/debug/logs` 一条都不会有。真机教训（0.3.1 的 P0）：插件的诊断里 20 条全是
   * 加载期记录，注入失败**完全不可见**，排查只能去逐帧解压会话文件。
   *
   * 现在两步都做：① 本地 `try/catch` 记 warn（能看到的那部分）；② 同步计数，投递失败
   * 就会在 `/pm/settings` 的边界统计里留下痕迹 —— **失败不再只留在宿主的错误里**。
   *
   * 计数**覆盖两条投递通道**（`injectContext` 与 `deliverNotice`）：二者的失败对插件而言
   * 是同一件事（"这轮该提醒的没送到"），分开记只会让人对不上账。
   */
  private deliveryFailures = 0;
  /**
   * 插件自身的 AI 用量账本（`.pm/ai-usage.json`，懒加载）。
   *
   * 为什么要自己记：`ctx.llm.stream()` 是插件**直接发起**的调用，不走 agent 循环，
   * 因此**不在宿主的会话 token 计量里** —— 不自己记，这些花费就是不可见的
   * （用户诉求："这个插件可以出 token 使用统计，是插件自身的 AI 调用 token"）。
   */
  private aiUsage = emptyUsageLedger();
  /**
   * **从提供方拒绝里学到的模型窗口**（可选的退路，见 `learnContextWindowFrom`）。
   *
   * 为什么需要：`LlmResolvedModelInfo.context.contextWindow` 是可选的，本机实测**没有**它，
   * 于是"会不会超窗"永远判不了 —— 而提供方拒绝时会明说窗口是多少。
   */
  private learnedContextWindow: number | undefined;
  private aiUsageLoaded = false;
  private projectId = '';
  private confirm: ConfirmRouter | undefined;
  /** 回滚锁（C9）：被锁定的子树根 id 集合。 */
  private readonly rollbackLocks = new Set<string>();
  /** 待确认停止的节点（C10）。 */
  private readonly needsConfirmNodes = new Set<string>();
  /** 最近一次工具调用报告的工作区根（DSH 的 cwd 是 per-call 值）。 */
  private workspaceRootOverride: string | undefined;
  /** 报告该 cwd 的会话（undefined = 无会话上下文的调用，如用户/后台任务）。 */
  private workspaceRootOverrideSession: string | undefined;
  /** 每个会话最近一次报告的工作区根（多会话/多工作区的精确来源）。 */
  private readonly sessionRoots = new Map<string, string>();
  /**
   * 当前**已绑定**的工作区根（项目绑定跟着它走）。
   *
   * KV 路线是全机器共享一份存储，因此必须按根把项目分开，
   * 否则"切换工作区"会把两棵互不相干的树混成一棵（FR-124 的口径一致性要求）。
   */
  private boundRoot: string | undefined;
  /** 待绑定：工具层是同步入口，真正的项目切换延到下一个异步入口。 */
  private pendingRoot: string | undefined;
  /** `pendingRoot` 的来源（面板会话解析 / 工具调用报告），用于如实标注。 */
  private pendingRootSource: WorkspaceRootResolution['source'] | undefined;
  /**
   * 写这个 `pendingRoot` 的**会话**（undefined = 无会话上下文的调用，如面板/后台任务）。
   *
   * 为什么必须记：`pendingRoot` 是**全局单值**。不记来源会话时，别的会话的工具调用
   * 留下的根会污染匿名读（浏览器面板轮询）—— 实测：本工作区的工具调用报告过 cwd 之后，
   * 面板仍按**上一个**工具调用的根（另一个空工作区）去读，于是流程图读到
   * `未命名项目`/0 节点、一个 loading 都不显示（会话明明在忙）。
   */
  private pendingRootSession: string | undefined;
  /**
   * 最后一次「**具名会话**绑定的根」（及其项目）。
   *
   * 用途：无会话上下文的读（浏览器面板的匿名轮询）该看哪个项目。
   * 为什么不能直接用 `boundRoot`：**只读的面板轮询也会绑定**（`board()` 里就绑），
   * 于是"最后被绑的根"往往是另一个工作区刚轮询过的那次。
   */
  private lastSessionBound: { root: string; sessionId: string } | undefined;
  /**
   * 匿名绑定被具名会话覆盖**之前**的那次匿名绑定（含项目）。
   *
   * 为什么需要：用户可能正在看 X 工作区的面板（此时只有匿名轮询，X 只在 `boundRoot` 里），
   * 而别的会话在 Y 里调了一次工具 —— 匿名读不该因此被带到 Y 去。
   */
  private lastAnonymousBound: { root: string; projectId: string } | undefined;
  /**
   * 当前绑定是**谁**绑的（undefined = 匿名绑定，如浏览器面板轮询）。
   *
   * 用途：区分"这个绑定是人的会话在用"还是"只是无会话上下文的轮询顺手绑的"。
   */
  private boundRootSession: string | undefined;
  /**
   * **正在执行中的操作**绑定的那个项目（见 `enterOperation`）。
   *
   * 为什么要它：`persist()` 落盘后会 `emitNotices()` → `derive()`，而那条 `derive` 是
   * **匿名**调用。匿名 `derive` 会按匿名兜底重新绑定，于是**写出去了、但项目已经被拨回别人** ——
   * 实测：A 会话的 `addNode` 已正确绑到 A，落盘中途被内部匿名 `derive` 拨回 B，
   * 结果节点写进了 B 的项目（A 的项目里什么都没多）。
   */
  private inFlightProject: string | undefined;
  /**
   * **落点锁的嵌套深度**（0.3.59）。
   *
   * 没有它的时候 `enterOperation()` **不可重入**：建树在外层加了锁，随后 `addNode`/`patchNode`
   * 各自又加一次锁（`pinned` 相同 ⇒ 收尾时判据 `inFlightProject === pinned` 成立 ⇒ **直接清掉**）。
   * 也就是说 **0.3.58 那个"整轮钉住落点"在第一次写入之后就失效了**，
   * 后面任何一次别的会话绑定都能把落点带走 —— 事故链条原样还在。
   *
   * 计数语义：外层 `enterOperation` 置 1；内层 +1；每层释放 -1；**减到 0 才真的松锁**。
   */
  private inFlightDepth = 0;

  /**
   * 记下"最近一次明确指定的工作区根"。
   *
   * 两条路径会调用它：工具调用（per-call cwd）与面板按会话解析。
   * 后写者赢 —— 这正是我们想要的"最后意图优先"。
   *
   * @param sessionId 指定这个根的会话；省略表示无会话上下文（面板匿名轮询等）
   */
  private notePendingRoot(resolution: WorkspaceRootResolution, sessionId?: string): void {
    if (resolution.root === undefined || resolution.root === '') return;
    this.pendingRoot = resolution.root;
    this.pendingRootSource = resolution.source;
    this.pendingRootSession = sessionId;
  }
  /** 快照管理器（首次需要时惰性创建，因为要先知道工作区根）。 */
  private snapshots: SnapshotManager | undefined;
  private snapshotDecision: { mode: 'git' | 'patch' | 'full'; reason: string } | undefined;
  /** 外部改动监听句柄（惰性启动；工作区根变化时重建）。 */
  private watcher: WatcherHandle | undefined;
  /** 是否已被显式关闭（关闭后不再惰性启动，除非工作区根变化）。 */
  private watcherStopped = false;
  /**
   * **文件活动**采集状态（0.3.68）：只在"本工作区有会话在跑"时轮询 `git status`。
   *
   * `hotFiles` 的键是**工作区相对、小写、正斜杠**的路径（与 `refs` 同一种形状），
   * 值是文件的 mtime（epoch 毫秒）—— 用 mtime 而不是"第一次看到的时刻"，
   * 是为了让"改完又改"能刷新，也为了把"很久以前就脏着"的文件排除在窗口外。
   */
  private activityRoot: string | undefined;
  private activityTimer: ReturnType<typeof setInterval> | undefined;
  private activityPolling = false;
  /** 当前根是否是 git 仓库（不是就别每 4 秒试一次；换根时重置）。 */
  private activitySupported = true;
  /** 最近一次"面板来读看板"的时刻：面板关掉后轮询要自己停下（没人看就别花这台机器的 git）。 */
  private activitySeenAt = 0;
  private readonly hotFiles = new Map<string, number>();
  /** 最近一次外部改动（看板面包屑；R4/R6）。 */
  private externalChange:
    | {
        kind: WatchEventKind;
        path: string;
        at: string;
        /** 外部改动后的文档校验结论（仅 document-changed 有值）。 */
        documentLegal?: boolean;
      }
    | undefined;

  private constructor(ctx: Context, port: StoragePort, deps: ProjectServiceDeps) {
    this.ctx = ctx;
    this.port = port;
    this.deps = deps;
    this.route = port.route;
  }

  /**
   * 创建服务：打开存储、解析/初始化当前项目。
   *
   * 主路线不可用时回落兜底路线（FR-124）：`ctx.storageDomain` 缺失 → `.pm/` 下的
   * append-only 文件存储。两条路线跑**同一组契约测试**、行为等价（FR-123）。
   */
  static async create(ctx: Context, deps: ProjectServiceDeps): Promise<ProjectService> {
    let port: StoragePort;
    if (deps.capabilities.storageDomain) {
      port = await KvStoragePort.create(ctx);
      if (port instanceof KvStoragePort) port.attachChangeEvents();
      debugBus.info('storage', '使用主路线：ctx.storageDomain（KV 领域）');
    } else {
      // 与实例方法走**同一套**解析（工具 cwd → 工作区注册表 → 环境变量）。
      // 之前这里单独用了环境变量回落，于是"用户选过工作区"这条路走不通（实测踩过）。
      const resolution = resolveWorkspaceRoot({
        ctx,
        ...(deps.workspaceRoot !== undefined ? { reported: deps.workspaceRoot } : {}),
      });
      if (resolution.root === undefined) {
        throw new Error(
          `storageDomain 不可用，且无法确定工作区根目录，兜底文件存储无从落盘。${resolution.detail}`,
        );
      }
      port = await openFileStorage({ workspaceRoot: resolution.root });
      debugBus.warn('storage', `使用兜底路线：${PM_DIR}/ 下的 append-only 文件存储（能力有差异）`);
    }

    const service = new ProjectService(ctx, port, deps);
    await service.ensureProject();
    // 启动时先按"已能确定的根"绑一次项目：KV 路线是全机器共享存储，
    // 不绑就会读到别人的项目（live 环境实测：面板显示"未命名项目"、节点 0）。
    await service.bindProjectToRoot(service.resolveRoot().root);
    /**
     * 顺手清一次**幽灵空项目**（真机踩过：在别的工作区里调用一次工具就会新建一个
     * "未命名项目"并永久留在全机器共享存储里；本机实测留下了 VideoFix / AIG 两个空壳）。
     *
     * 放在**绑定之后**：清理要跳过当前绑定的那个（用户可能真的刚打开一个空项目）。
     * 失败不影响启动（清理不是关键路径）。
     */
    try {
      await service.pruneEmptyProjects();
    } catch (error) {
      debugBus.warn(
        'project',
        `空项目清理跳过：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return service;
  }

  /**
   * **清理幽灵空项目**（`rootIds` 为空**且**图里一个节点都没有）。
   *
   * 判据刻意写得**保守**（宁可漏删，也不误删用户的东西）：
   * - 项目 meta 的 `rootIds` 必须为空数组；
   * - 读整个图，必须**一个节点都没有**（有人建过又删光也算有历史，图里会留墓碑）；
   * - 跳过**当前绑定**的那个（用户可能真的刚打开一个还没建树的项目）；
   * - 只对**本仓自己签发的** `未命名项目` 生效？—— 不：名字不是判据（用户改了名也还是空壳），
   *   真正的判据是"空"。
   *
   * 每次都幂等：没有空壳时什么都不做，也不写盘。
   */
  async pruneEmptyProjects(): Promise<{ removed: string[] }> {
    const ids = await this.port.listProjects();
    const removed: string[] = [];
    for (const id of ids) {
      if (id === this.projectId) continue;
      const meta = await this.port.getMeta(id);
      if (meta === undefined) continue;
      if (meta.rootIds.length > 0) continue;
      const graph = await this.port.readGraph(id);
      const nodeCount = graph === undefined ? 0 : Object.keys(graph.nodes).length;
      if (nodeCount > 0) continue;
      await this.port.deleteProject(id);
      removed.push(id);
      debugBus.info(
        'project',
        `清理幽灵空项目 ${id}（name=${meta.projectName}，root=${meta.workspaceRoot ?? '（未记录）'}）—— 零根节点且零节点`,
      );
    }
    return { removed };
  }

  /** 注入确认路由（避免 storage 与服务之间的循环依赖）。 */
  attachConfirm(confirm: ConfirmRouter): void {
    this.confirm = confirm;
  }

  get storage(): StoragePort {
    return this.port;
  }

  get currentProjectId(): string {
    return this.projectId;
  }

  /** 当前项目绑定的工作区根（诊断用；未绑定时 undefined）。 */
  get boundWorkspaceRoot(): string | undefined {
    return this.boundRoot;
  }

  /**
   * 工作区根目录。
   *
   * DSH 把会话工作区 cwd 作为**每次调用**的值（`exec.agent.session.header.cwd`）传给工具，
   * 宿主 `ctx` 上没有它；工具层每次调用都会用 `noteWorkspaceRoot()` 告知本服务。
   *
   * **但面板读看板时没有工具调用** —— 那时必须靠工作区注册表兜底，
   * 否则插件不知道"该管哪个工作区"，看板只能空着（实测踩过）。
   * 解析优先级与理由见 `adapter/workspace-root.ts`。
   */
  workspaceRoot(): string | undefined {
    return this.operationRoot().root;
  }

  /**
   * 面向"操作"（快照、监听、扫描、派生）的根解析。
   *
   * 与 {@link resolveRoot} 的区别：优先用**已绑定**的根。
   * 已绑定的根是本服务真正在读写的那个项目所属的工作区；
   * 如果退回"注册表最近使用"，快照/监听就会落到与当前项目**不同的**根上。
   */
  private operationRoot(sessionId?: string): WorkspaceRootResolution {
    const anonymous = sessionId === undefined || sessionId === '';
    /**
     * `会话 → 根` 的两处全局记账（`sessionRoots` / `workspaceRootOverride`）
     * **都只对"留下它的那个会话"生效**；匿名读（浏览器面板轮询）一律不认。
     *
     * 为什么：`noteWorkspaceRoot()` 是全局记账，任何会话的工具调用都写。
     * 匿名读若认它，就会被**别的**会话带进另一个工作区 —— 现场是本工作区的流程图
     * 读到 `未命名项目`/0 节点、一个 loading 都不显示。匿名读该走下面的"已绑定项目"，
     * 那才是"用户正在看的那个项目"。
     */
    if (!anonymous) {
      /**
       * **与 `resolveRoot` 同源**：那边已经实现好"会话自己的 cwd → 同一会话的全局报告 →
       * 注册表/环境"的优先级，这里再手工拼一份就必然漏掉某条判据
       * （实测踩过：手工版漏了"全局报告只对留下它的会话生效"，匿名读因此被别的会话带偏）。
       */
      return this.resolveRoot(sessionId);
    }
    if (this.boundRoot !== undefined && this.boundRoot !== '') {
      /**
       * 匿名读优先认当前已绑定的项目，**除非当前绑定是别的工作区的会话刚绑上的**
       * （`boundRootSession` 有值）：那时回到"匿名/面板读过的那个根"，
       * 否则本工作区的流程图会被带去别人的空项目（0 节点、一个 loading 都不显示）。
       */
      if (anonymous && this.boundRootSession !== undefined) {
        /**
         * 回到"**用户正在看的那个项目**"。优先级：
         * ① `lastSessionBound` —— 最近一次**具名会话**读/写过的根（面板带会话 id 读过就是它）；
         * ② `lastAnonymousBound` —— 匿名面板自己看过的根。
         *
         * 刻意**不回落** `pendingRoot` / `workspaceRootOverride`：那是"任何会话最后报告的根"，
         * 用它当回落等于把刚修掉的污染又请回来（实测：匿名看板被带到另一个会话的项目上）。
         */
        const anonymousOwned = this.lastSessionBound?.root ?? this.lastAnonymousBound?.root;
        /** 只在**换了工作区**时才回退：同根可能有多个项目（项目与会话 1:1），
         *  回退到"同根的旧项目"是错的 —— 当前绑定才是这个工作区最新的那个。 */
        if (
          typeof anonymousOwned === 'string' &&
          anonymousOwned !== '' &&
          !isSameRoot(anonymousOwned, this.boundRoot)
        ) {
          return {
            root: anonymousOwned,
            source: 'bound',
            detail: '匿名读回到用户/面板看过的那个项目（当前绑定是别的会话刚绑上的）',
          };
        }
      }
      return {
        root: this.boundRoot,
        source: 'bound',
        detail: '沿用当前项目已绑定的工作区根',
      };
    }
    // 还没有任何绑定：具名会话回落到 `resolveRoot`（会话/注册表/环境），
    // 匿名调用**不能**回落全局最近值（那正是要防的污染源），交给注册表/环境兜底。
    return sessionId === undefined || sessionId === ''
      ? resolveWorkspaceRoot({ ctx: this.ctx, ...(sessionId !== undefined ? { sessionId } : {}) })
      : this.resolveRoot(sessionId);
  }

  /**
   * 把项目绑到**这次调用所属会话**的工作区（写路径的前置动作）。
   *
   * ## 为什么写路径必须做这件事（真机踩过）
   *
   * `operationRoot()` 优先读的 `pendingRoot` 是**全局**的：面板每轮 `board(sessionId)`
   * 都会把"用户正在看的那个会话的工作区"写进去。于是 A 工作区的会话发起写入时，
   * 如果 B 工作区的面板刚轮询过（而 B 的会话并没有在写），写路径就会解析到 B ——
   * **A 的写入落进 B 的项目**，B 凭空多出节点、A 什么都没变（实测复现：
   * tests/e2e 的「不能被别人的面板轮询带偏」）。
   *
   * 修法不是改 `pendingRoot` 的语义（那是"最后意图优先"，面板需要它），
   * 而是在**每次调用**开始时，按调用者自己的会话根先绑一次：
   * 有会话 id → 用**该会话**的根（`resolveRoot(sessionId)` 最精确）；
   * 无会话 id（面板、后台任务、无上下文调用）→ 走 `operationRoot()` 的已绑定语义。
   *
   * 绑过之后 `bindProjectToRoot` 只剩一次字符串比较，因此这是**便宜的幂等前置动作**。
   */
  private async bindForCall(sessionId?: string): Promise<void> {
    /**
     * 已经在一次操作的执行期内 ⇒ **不重绑**（内部匿名读尤其要挡住）：
     * 内部匿名读（`persist → emitNotices → derive`）重绑会把"这次操作的落点"拨到别人的项目上。
     *
     * 例外：**指名会话**的调用永远以该会话的根为准 —— 否则 `board(sessionId)` 先绑对了、
     * 它内部的 `derive()`（不带会话）又按匿名兜底拨回别的项目。
     */
    if (this.inFlightProject !== undefined && (sessionId === undefined || sessionId === '')) {
      if (this.projectId !== this.inFlightProject) {
        debugBus.warn(
          'project',
          `操作执行期内项目被改动（${this.inFlightProject} → ${this.projectId}），已纠正回本次操作的落点`,
        );
        this.projectId = this.inFlightProject;
      }
      return;
    }
    const resolution =
      sessionId !== undefined && sessionId !== ''
        ? this.resolveRoot(sessionId)
        : this.operationRoot(sessionId);
    // 防线：根必须是**字符串路径**才往下走（旧 meta / 环境变量都可能塞进非字符串，
    // 而 `normalizeRootPath()` 会直接 `.trim()` 崩掉）。
    if (typeof resolution.root === 'string' && resolution.root !== '') {
      await this.bindProjectToRoot(resolution.root, sessionId);
    }
  }

  /**
   * 在一次操作期间**锁住落点**：内部再触发读（`derive` 等）不会改绑到别的项目。
   *
   * @returns 收尾函数（必须在 `finally` 里调）
   */
  private enterOperation(): () => void {
    const pinned = this.projectId;
    /**
     * **嵌套计数**（0.3.59）：外层建树加锁后，内层 `addNode`/`patchNode` 还会各自加一次。
     * 老实现里内层收尾时 `inFlightProject === pinned` 成立 ⇒ 直接把锁清了 ⇒
     * **外层"整轮钉住落点"在第一次写入之后就失效**。
     */
    if (this.inFlightProject === undefined) {
      this.inFlightProject = pinned;
      this.inFlightDepth = 1;
    } else {
      this.inFlightDepth += 1;
    }
    let released = false;
    return () => {
      /** 幂等：同一个收尾函数被调两次不许把深度减成负数。 */
      if (released) return;
      released = true;
      this.inFlightDepth = Math.max(0, this.inFlightDepth - 1);
      if (this.inFlightDepth === 0) this.inFlightProject = undefined;
    };
  }

  /** 诊断用：当前绑定记账的快照（**只读**，供测试/诊断页核对"匿名读该看哪个项目"）。 */
  debugBinding(): {
    projectId: string;
    boundRoot: string | undefined;
    boundRootSession: string | undefined;
    lastSessionBound: { root: string; sessionId: string } | undefined;
    lastAnonymousBound: { root: string; projectId: string } | undefined;
    pendingRoot: string | undefined;
    pendingRootSession: string | undefined;
    inFlightProject: string | undefined;
  } {
    return {
      projectId: this.projectId,
      boundRoot: this.boundRoot,
      boundRootSession: this.boundRootSession,
      lastSessionBound: this.lastSessionBound,
      lastAnonymousBound: this.lastAnonymousBound,
      pendingRoot: this.pendingRoot,
      pendingRootSession: this.pendingRootSession,
      inFlightProject: this.inFlightProject,
    };
  }

  /**
   * **写之前核对落点**（0.3.57）：AI 建树的**每一条**写入路径都要走这里。
   *
   * ## 为什么不能只在 `applyAiTree` 里做
   *
   * 0.3.56 只在 `applyAiTree` 入口核对，但一次分批建树还会经由
   * **`regroupShardedBranches`（addNode + reparentNode 搬分支）** 与
   * **`normalizeProjectRoot`（reparentNode 提根）** 落库 —— 这两条当时**没有核对**。
   * 它们的写入走 `bindForCall(undefined)` ⇒ `operationRoot()` ⇒ `pendingRoot`
   * （**面板最近一次轮询写进去的那个根**）。也就是说：
   *
   * > 建树期间只要别的会话的面板轮询过一次，归拢就可能把节点建到**那个会话的仓库**里。
   *
   * 这正是 2026-10-21 那次"PEIS 的项目里长出插件仓库节点"的同一类事故，
   * 只是发生在另一条写入路径上。**修一处不够，得让所有 AI 写入都过同一道门。**
   *
   * ## 语义
   *
   * - 没声明 `expectedRoot` ⇒ 什么都不做（不猜）；
   * - 与当前项目根一致（归一后）⇒ 什么都不做；
   * - 不一致 ⇒ **先清陈旧锁，再按 `expectedRoot` 重新绑定**
   *   （清锁是关键：陈旧锁会让 `bindProjectToRoot` 拒绝改绑）。
   */
  private async ensureLanding(expectedRoot: string | undefined): Promise<{ rebound: boolean; note?: string }> {
    if (expectedRoot === undefined || expectedRoot.trim() === '') return { rebound: false };
    const meta = await this.port.getMeta(this.projectId);
    const currentRoot = typeof meta?.workspaceRoot === 'string' ? meta.workspaceRoot : '';
    const decision = decideLandingRebind(currentRoot, expectedRoot);
    if (!decision.rebind) return { rebound: false };
    debugBus.warn('project', `AI 建树${decision.reason}`);
    /**
     * ⚠️ **改绑期间必须临时清锁，改完要把锁还给新项目**（0.3.58）。
     *
     * 不清锁：`bindProjectToRoot` 会被"操作期内不许改绑"那道判据挡住 ⇒ 纠正无效。
     * 不还锁：`enterOperation()` 建立的**建树期锁**会一直指向旧项目 ⇒ 后续写入又被拨回去，
     * 等于把刚修好的事故重新打开一次。
     */
    const pinnedBefore = this.inFlightProject;
    const depthBefore = this.inFlightDepth;
    this.inFlightProject = undefined;
    this.inFlightDepth = 0;
    try {
      await this.bindProjectToRoot(expectedRoot);
    } finally {
      /** 原本有锁 ⇒ 把锁重新钉到**纠正后**的项目上。 */
      if (pinnedBefore !== undefined) {
        this.inFlightProject = this.projectId;
        this.inFlightDepth = Math.max(1, depthBefore);
      }
    }
    return { rebound: true, note: `落点已纠正：${decision.reason}` };
  }

  /** 工作区根的解析结果（含来源，供诊断页显示"根从哪来"）。 */
  rootResolution(sessionId?: string): WorkspaceRootResolution {
    return this.resolveRoot(sessionId);
  }

  private resolveRoot(sessionId?: string): WorkspaceRootResolution {
    /**
     * **① 面板显式声明的作用域**（0.3.5 修"切了工作区还是同一棵树"）—— **仅 `board()` 读取期间的瞬时上下文**。
     *
     * ## 真机症状与证据
     *
     * 面板已经把 `?root=e:/WxObj/COP` 发过来了，宿主也照它绑了项目 —— 可面板显示的还是
     * 本会话那个工作区（P0）的树。探针实测（同一秒内）：
     *
     * ```
     * root=e:/WxObj/COP  →  项目=未命名项目  节点=4     ← COP 应该是 83 个节点
     * ```
     *
     * ## 为什么会被拨回去
     *
     * `board()` 的顺序是"先按面板的 root 绑项目 → 再 `derive(sessionId)`"，而 `derive` 内部
     * 又调了一次 `resolveRoot(sessionId)`，那里**第一条判据就是"该会话工具调用报告的 cwd"**
     * （`sessionRoots.get(sessionId)`）—— 而面板所在会话的 cwd 正是 P0 工作区 ⇒ **刚绑好的
     * 项目被会话根覆盖回去**。于是无论面板声明哪个工作区，读出来永远是"这个会话自己那个"。
     *
     * ## ⚠️ 为什么作用域必须"瞬时"且"仅读"（0.3.13 独立审查抓到的缺陷）
     *
     * 0.3.6 把面板作用域无条件塞进本函数的第一条判据，而本函数被**所有**路径调用 ——
     * 包括 `bindForCall()`（每次工具调用与写入的第一步）与 `writeHandoff()`（文件写路径）。
     * 后果：同一个会话在 A 干活、面板切到 B 时，**工具调用会被绑到 B 的项目**、
     * 交接文档会落进 **B 的工作区**。也就是说我当时在注释里写的"写路径不受影响"是**错的**。
     *
     * 现在的口径（0.3.73 起是**异步链路隔离**，不再是实例字段）：
     * - `board()` / `withPanelIntent()` 用 `withPanelReadContext()` 把作用域放进
     *   `AsyncLocalStorage`，**只有这条异步链**能看到，`await` 期间别人不会读到；
     * - 这个作用域的时间戳受 `PANEL_SCOPE_TTL_MS` 约束，过期即视为没有；
     * - **作用域之外的调用（工具、写路径、后台任务）看不到面板作用域** ——
     *   它们只认调用会话自己的 cwd。这个区分有 e2e 专门钉住，不许再被合并。
     */
    /**
     * **只有"面板读取"上下文才认面板作用域**（0.3.27 的闸门，0.3.73 挂到 ALS 的值上）。
     *
     * 为什么还需要这道闸门：`sessionRoots` 里没有该会话记录时（进程刚起来、
     * 该会话还没报过根），分支顺序会让面板作用域接住它 —— 而"面板读得久一点"
     * 恰好就是这个窗口。`readContext: true` 表示"这次调用是面板自己发起的读取/操作"，
     * 工具路径（`bindForCall(sessionId)`）拿到的 store 里永远没有这一位。
     */
    const activeScope = this.panelScopeStore.getStore();
    const scope =
      activeScope?.readContext === true ? this.effectivePanelScope(sessionId, activeScope) : undefined;
    if (scope !== undefined) {
      return {
        root: scope.root,
        source: 'panel-scope',
        detail: '由面板显式声明的工作区路径（看板作用域，仅读路径）',
      };
    }
    /**
     * **匿名读（无会话上下文，如浏览器面板轮询）不认任何"全局最近值"** —— 一律交给
     * `operationRoot(sessionId)` 的已绑定/匿名兜底语义。
     *
     * 为什么必须在这里分流（实测踩了三次）：`resolveRoot(undefined)` 会命中
     * `workspaceRootOverride`（**任何**会话最后报告的根）。面板匿名轮询于是先解析到
     * **别的会话**的工作区，再绑过去 —— 本工作区的流程图读到 0 节点、一个 loading 都不显示。
     */
    if (sessionId === undefined || sessionId === '') return this.operationRoot(sessionId);
    // ② 该会话自己的工具调用报告过 cwd → 这就是它的工作区（最精确，且不会串会话）
    const own = this.sessionRoots.get(sessionId);
    if (own !== undefined && own !== '') {
      return {
        root: own,
        source: 'tool-call',
        detail: `由会话 ${sessionId} 的工具调用报告的 cwd`,
      };
    }
    // ③ 全局最近一次工具调用报告：只对"无会话上下文"的调用，或同一个会话生效。
    //    否则 A 会话的工具调用会把 B 会话的面板带到 A 的工作区去。
    const sameSession =
      this.workspaceRootOverrideSession === undefined ||
      this.workspaceRootOverrideSession === sessionId;
    const reported =
      this.workspaceRootOverride !== undefined &&
      (sessionId === undefined || sessionId === '' || sameSession)
        ? this.workspaceRootOverride
        : undefined;
    return resolveWorkspaceRoot({
      ctx: this.ctx,
      ...(reported !== undefined ? { reported } : {}),
      ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
    });
  }

  /**
   * 面板最后一次显式声明的工作区（`GET /pm/board?root=…`）。
   *
   * **持久**保存是因为面板每轮轮询都可能不带 `root`（只带 `sessionId`），需要记住上次声明；
   * 但它只在 `board()` 读取期间被 `withPanelReadContext()` 提升为"生效作用域"（ALS 里的值），
   * 其它任何路径（工具调用、写路径、后台任务）都看不到它 —— 见 `resolveRoot` 的长注释。
   */
  private panelScopeRoot: { root: string; sessionId?: string; at: number } | undefined;
  /**
   * **当前生效**的面板作用域 —— 用 `AsyncLocalStorage` 做**异步上下文隔离**（0.3.73）。
   *
   * ## 为什么必须换成 ALS（真机事故：建树结尾读错了项目）
   *
   * 原实现是**实例字段 + 进入时保存/退出时恢复**。它只对"同一时刻只有一条调用链"成立；
   * 而本插件的日常形态是 **面板每 2 秒轮询 + 建树跑好几分钟**：两条链交错时，
   * A 保存的 `previous` 可能是 B 刚设的值，退出时就把对方的上下文**写回去** ——
   * 于是建树进程里的 `resolveRoot` 读到的是"别人面板刚设的根"。
   *
   * 2026-11-05 真机现场：updater 分批建树跑到最后的**树体检/归拢**阶段，
   * 日志里项目在 `E:\thirty\dsh-project-progress` 与 `e:/Go/updater` 之间每 1~4 秒
   * 来回切；体检因此读了**另一个项目**（46 节点、根 dsh-project-progress），
   * 写进 `aiLastBuild.notes` 的"树体检"结论全是错的（数据本身没写错：落点守卫挡住了写入）。
   *
   * ALS 让每条异步链看到**自己的**作用域：面板轮询互相覆盖不了，建树也不受轮询影响。
   * 语义与旧的"瞬时字段"一致（作用域之外看不见），只是并发安全。
   */
  private readonly panelScopeStore = new AsyncLocalStorage<{
    root: string;
    sessionId?: string;
    at: number;
    /**
     * 这条链是不是"面板读取/面板意图"上下文（旧 `panelReadDepth > 0` 的等价物）。
     * 只有它为真时 `resolveRoot` 才认面板作用域 —— 工具路径永远没有它。
     */
    readContext?: boolean;
    /**
     * **钉住**（0.3.73）：面板意图一旦提升，**整段操作期间都不再受 `PANEL_SCOPE_TTL_MS` 约束**。
     *
     * 真机现场：建树跑了 188 秒，而 TTL 是 120 秒 —— 建树后半段（覆盖回填/归拢/树体检）
     * 解析根时作用域**已经过期**，于是退回"会话 cwd"，读到了另一个项目。
     * TTL 的意义是"别拿很久以前的面板声明当现在的意图"，而**已经开始的这一段操作**
     * 不存在这个问题：它的目标在开始那一刻就定了。
     */
    pinned?: boolean;
  }>();

  /**
   * **当前生效的面板作用域**（判据只写在这里一处）。
   *
   * 生效条件三条，缺一不可：① 这条异步链上`run`过作用域（或调用方显式读了持久值）；
   * ② 会话一致（`undefined`/空 = 无会话约束）；③ 未超 `PANEL_SCOPE_TTL_MS`。
   */
  private effectivePanelScope(
    sessionId: string | undefined,
    source:
      | { root: string; sessionId?: string; at: number; pinned?: boolean }
      | undefined = this.panelScopeStore.getStore(),
  ): { root: string; sessionId?: string; at: number } | undefined {
    if (source === undefined) return undefined;
    if (sessionId !== undefined && sessionId !== '' && source.sessionId !== sessionId) return undefined;
    /** `pinned`：一段**已经开始**的面板操作（如建树）在整段期间都认自己的落点。 */
    if (source.pinned !== true && Date.now() - source.at > PANEL_SCOPE_TTL_MS) return undefined;
    return source;
  }

  /**
   * **这条异步链是不是"面板读取/面板意图"上下文**（0.3.27 的闸门，0.3.73 改成链路隔离）。
   *
   * 历史：0.3.13 用实例字段当上下文，审查抓出"面板读取的 `await` 期间同一会话的工具写入
   * 会被面板作用域劫持"；0.3.27 用 `panelReadDepth` 计数器挡住工具路径。
   *
   * 现在判据挂在 `panelScopeStore` 的值上（`readContext: true`）——
   * 只有 `withPanelReadContext`（`board()` 与 `withPanelIntent`）会设它，
   * **工具路径永远没有它**，语义与计数器一致，但并发链之间互不影响。
   */
  private async withPanelReadContext<T>(
    scope: { root: string; sessionId?: string; at: number } | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const withFlag =
      scope === undefined ? undefined : { ...scope, readContext: true as const };
    return await this.panelScopeStore.run(withFlag, run);
  }

  /**
   * 在"面板作用域生效"的上下文里执行一段代码（只想提升作用域、不要 readContext 闸门时用）。
   *
   * 语义与旧版一致（瞬时），但**并发隔离**：`AsyncLocalStorage.run` 只影响这条异步链，
   * 不会像实例字段那样被面板轮询的保存/恢复写成别人的根。
   */
  private async withPanelScope<T>(
    scope: { root: string; sessionId?: string; at: number } | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    return await this.panelScopeStore.run(scope, run);
  }

  /**
   * **在"面板正在看的那个工作区"上执行一段操作**（0.3.23）。
   *
   * ## 为什么必须有它（真机事故：建树搞错了工作区，删掉/清空了别处的树）
   *
   * 用户的现场：面板明明选着 PEIS（`e:/CSP/PEIS/PEIS`），点「用 AI 建树」之后提示
   * "已删除项目（70 个节点一并删除）" —— **操作落在了别的工作区**。
   *
   * 根因是 `aiBuildTree` 里那一行 `this.resolveRoot(input.sessionId).root`：
   * 它拿的是**本会话 cwd**，而不是面板声明的作用域。而 `activePanelScope` 是
   * `board()` 读取期间的**瞬时**值（0.3.13 为了不让它污染写路径才做成瞬时），
   * 建树那一刻它早就退回去了。
   *
   * 关键在于**"面板发起的操作"与"会话发起的工具调用"是两回事**：
   * - 工具调用（`pm_*`）的目标必须是**会话的 cwd**；
   * - 面板发起的操作，目标是**用户在面板里选的那个工作区** —— 那是他此刻的意图，
   *   而且他眼前看的就是那棵树。
   *
   * 所以面板路径（HTTP `/pm/ai/*`）用这个方法包一层，把**持久**的 `panelScopeRoot`
   * 作为上下文提升起来；工具路径不碰它。这与 0.3.13 的纪律不冲突：
   * 写路径**默认**仍然看不到面板作用域，只有**显式声明由面板发起**的入口才看得到。
   */
  private async withPanelIntent<T>(
    sessionId: string | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const scope = this.effectivePanelScope(sessionId, this.panelScopeRoot);
    /**
     * **钉住整段操作**（0.3.73）：`readContext` 让内部的 `bindForCall/derive` 认面板作用域；
     * `pinned` 让它在整段期间不受 TTL 约束 —— 建树动辄 2~4 分钟，而 TTL 只有 120 秒。
     * 不钉住的话，后半段（回填/归拢/体检）会退回"会话 cwd"，读到另一个项目（真机现场）。
     *
     * ALS 保证它只影响这条异步链：工具调用与其它面板轮询都看不到。
     */
    return await this.panelScopeStore.run(
      scope === undefined
        ? undefined
        : { ...scope, at: Date.now(), readContext: true, pinned: true },
      run,
    );
  }

  /**
   * **适配器用**：在"面板意图"下执行一段面板发起的操作（0.3.26）。
   *
   * ## 为什么必须做成"整段包住"而不是逐个方法打补丁
   *
   * 面板发起的写操作**不止 AI 建树**：`/pm/roots/merge`（整理为单一根）、
   * `/pm/node/action`（改父/改名/优先级/快照…）、`/pm/branch/remove`（**删整枝**）、
   * `/pm/rollback` —— 我在 0.3.23 只修了 AI 建树那一处，其余照旧按"会话 cwd / 当前绑定"落笔。
   * 而 `branch/remove` 比建树更危险：它直接删枝。
   *
   * 判据本来只有一句：**用户在面板里点的那一下，目标是他在看的那个工作区。**
   * 所以这里把它作为**适配器层的统一声明**，而不是散在每个服务方法里 ——
   * 散着写就一定会漏下一个（这正是 0.3.23 那次漏掉的原因）。
   *
   * 工具路径（`pm_*`）不经这里，它们的意图确实是"调用会话在哪个工作区干活"，不能混。
   */
  async runPanelIntent<T>(sessionId: string | undefined, run: () => Promise<T>): Promise<T> {
    return await this.withPanelIntent(sessionId, run);
  }
  /**
   * 由工具层在每次执行时写入当前会话的工作区根。
   *
   * @param root - `exec.agent.session.header.cwd`
   * @param sessionId - 发起该调用的会话（`exec.agent.id ?? session.id`）；
   *                    省略表示无会话上下文，此时只作全局最近值使用
   */
  noteWorkspaceRoot(root: string | undefined, sessionId?: string): void {
    if (root === undefined || root === '') return;
    if (sessionId !== undefined && sessionId !== '') this.sessionRoots.set(sessionId, root);
    this.workspaceRootOverride = root;
    this.workspaceRootOverrideSession = sessionId;
    // 快照管理器与监听都绑定了工作区根；根变了必须重建（否则在新根上操作旧根的快照）
    if (this.boundRoot === undefined || !isSameRoot(this.boundRoot, root)) {
      this.snapshots = undefined;
      this.snapshotDecision = undefined;
      this.watcherStopped = false; // 允许在新工作区上重新惰性启动
      // 已启动的监听必须立刻切到新根；没启动就啥也不做（惰性）
      if (this.watcher !== undefined) void this.restartWatcher();
    }
    // 真正的项目绑定在下一个异步入口（derive/scan/board）完成 —— 那些地方才能 await 存储
    this.notePendingRoot(
      {
        root,
        source: 'tool-call',
        detail: '由工具调用报告的会话 cwd',
      },
      sessionId,
    );
  }

  /**
   * 把当前项目**绑定到**工作区根（KV 路线按根分项目）。
   *
   * 三种情况：
   * ① 已经有一个项目记录了这个根 → 直接切过去；
   * ② 库里只有一个**没记录过根**的项目（老数据）→ 认领它（不孤立用户已有的树）；
   * ③ 其余 → 为该根新建项目。
   *
   * ## ⚠️ **必须串行化**（0.3.25 真机取证）
   *
   * 判据是"先 `listProjects()` 查同根、没有就新建"。**并发进入时谁也看不到对方刚建的项目**，
   * 于是同一个工作区被建出**多个项目** —— 真机存储里正好有**三个 `e:/CSP/PEIS/PEIS`
   * 项目、创建时间戳精确到同一秒 `00:52:48`**（当时有 3 个会话在跑）。
   *
   * 后果正是用户报的"**树一直在变**"：面板按会话/绑定在几个同根项目之间来回切，
   * 每切一次看到的都是"另一棵（空）树"。所以这里用一条**绑定串行链**把临界区锁住，
   * 并在锁内**重新查一次**（可能前一个刚建好）。
   */
  private bindChain: Promise<void> = Promise.resolve();

  private async bindProjectToRoot(root: string | undefined, sessionId?: string): Promise<void> {
    // 串到链尾：任何时刻只有一个绑定在走「查 → 建」这一临界区
    const previous = this.bindChain;
    let release: () => void = () => undefined;
    this.bindChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.bindProjectToRootLocked(root, sessionId);
    } finally {
      release();
    }
  }

  private async bindProjectToRootLocked(root: string | undefined, sessionId?: string): Promise<void> {
    if (root === undefined || root === '') return;
    if (this.boundRoot !== undefined && isSameRoot(this.boundRoot, root)) {
      // 同一个根：仍要更新"谁在用这个根"的记账（否则具名/匿名的锚点会停在旧值上）
      this.noteBoundOwner(root, sessionId);
      return;
    }

    const projects = await this.listProjects();
    /**
     * **同一个根下有多个项目时，选"最新的"那个**（0.3.34 真机抓到的 bug）。
     *
     * 真机现场：`e:/CSP/PEIS/PEIS` 下同时存在**两个**项目——
     * `pm_8d91544e`（刚建树，**36 个节点**，06:14:59）与 `pm_228d6790`（00:52 造出来的空壳）。
     * 而这里用的是 `projects.find(...)` ⇒ **取到列表里第一个匹配的**，
     * 结果面板和 `/pm/board` 都停在那个**空壳**上：用户看到一棵 14 节点的旧树，
     * 以为"重建只有这么点节点"，**而真正新建的 36 个节点在另一个项目里躺着**。
     *
     * 为什么必须选最新的：多个项目共根是**历史遗留**（早期并发绑定、删后自愈各建一个），
     * 而"用户刚建的那棵"必然是 `updatedAt` 最新的 —— 这与人的直觉一致，
     * 也不要求用户自己去清理空壳（那是我该处理好的事）。
     *
     * ⚠️ 为什么不顺手**把空壳删掉**：删除是破坏性操作，且"空壳"的判据（0 节点？无描述？）
     * 我没把握一刀切 —— 这属于用户该拍板的事（面板有「删除此项目」）。
     * **只改选择口径，不动任何数据。**
     */
    const matches = projects.filter(
      (meta) => meta.workspaceRoot !== undefined && isSameRoot(meta.workspaceRoot, root),
    );
    const match = matches.length <= 1 ? matches[0] : sortByUpdatedAtDesc(matches)[0];
    if (match) {
      if (matches.length > 1) {
        debugBus.info(
          'project',
          `工作区根 ${root} 下有 ${matches.length} 个项目，按"最新"选中 ${match.projectId}` +
            `（另一个是历史遗留，可用面板的「删除此项目」清理）`,
        );
      }
      this.switchProject(match.projectId, root, sessionId);
      this.noteBoundOwner(root, sessionId);
      return;
    }

    // 老数据认领：只有一个"无根"项目时才认领（多个就说明有歧义，宁可新建）
    const adoptable = projects.filter((meta) => meta.workspaceRoot === undefined);
    if (adoptable.length === 1 && adoptable[0] !== undefined) {
      const meta = adoptable[0];
      await this.port.putMeta({
        ...meta,
        workspaceRoot: root,
        updatedAt: this.deps.clock.now(),
      });
      this.switchProject(meta.projectId, root, sessionId);
      this.noteBoundOwner(root, sessionId);
      debugBus.info('project', `项目 ${meta.projectId} 认领工作区根 ${root}（老数据迁移）`);
      return;
    }

    const projectId = newProjectId();
    const ts = this.deps.clock.now();
    await this.port.openProject({
      projectId,
      projectName: '未命名项目',
      dataFormat: DATA_FORMAT,
      createdAt: ts,
      updatedAt: ts,
      rootIds: [],
      workspaceRoot: root,
    });
    this.switchProject(projectId, root, sessionId);
    this.noteBoundOwner(root, sessionId);
    debugBus.info('project', `为工作区根 ${root} 新建项目 ${projectId}`);
  }

  /**
   * 记账"这次绑定是谁用的"（见 `lastSessionBound` / `lastAnonymousBound`）。
   *
   * 必须**每次绑定都调**（含"根没变"的早返回分支）：`boundRootSession` 停在旧值上时，
   * 匿名读的兜底判据就全错了（实测踩过）。
   */
  private noteBoundOwner(root: string, sessionId?: string): void {
    /** 绑定前的那次归属（判断"这次是否覆盖了匿名绑定"必须看**旧值**）。 */
    const hadSession = this.boundRootSession !== undefined;
    this.boundRootSession = sessionId !== undefined && sessionId !== '' ? sessionId : undefined;
    if (sessionId !== undefined && sessionId !== '') {
      /**
       * 这次具名绑定**替换掉**的那个匿名绑定要存档：
       * 用户可能正看着 X 的面板（只有匿名轮询把 X 绑上），而别的会话在 Y 调了工具 ——
       * 匿名读不该因此被带到 Y 去（实测就是这个场景：本工作区的流程图一个 loading 都没有）。
       */
      if (!hadSession && this.boundRoot !== undefined && !isSameRoot(this.boundRoot, root)) {
        this.lastAnonymousBound = { root: this.boundRoot, projectId: this.projectId };
      }
      this.lastSessionBound = { root, sessionId };
      return;
    }
    this.lastAnonymousBound = { root, projectId: this.projectId };
  }

  /** 切换项目并重置所有"绑定在根上"的缓存。 */
  private switchProject(projectId: string, root: string, sessionId?: string): void {
    const changed = this.projectId !== projectId;
    this.projectId = projectId;
    this.boundRoot = root;
    this.boundRootSession = sessionId !== undefined && sessionId !== '' ? sessionId : undefined;
    this.snapshots = undefined;
    this.snapshotDecision = undefined;
    this.externalChange = undefined;
    this.watcherStopped = false;
    if (this.watcher !== undefined) void this.restartWatcher();
    if (changed) debugBus.info('project', `已切换到项目 ${projectId}（根 ${root}）`);
  }

  // ── 外部改动监听（§15 R4/R6）──────────────────────────────────

  /**
   * 惰性确保监听已启动（**由读方触发**，不在启动路径上主动起）。
   *
   * 为什么惰性：监听是资源（chokidar watcher + 事件循环句柄）。宿主启动时工作区根还未知，
   * 而"无所事事也挂一个 watcher"既浪费又会在测试里泄漏。读看板/读诊断时才需要它。
   */
  private ensureWatcher(): void {
    if (this.watcher !== undefined || this.watcherStopped) return;
    const root = this.workspaceRoot();
    if (!root) return;
    // 刻意不用 `DSH_WORKSPACE` / `PWD` 回落：DSH 的 cwd 是 per-call 值，
    // 宿主环境变量往往指向**另一个**目录（实测会让测试监听到真实仓库）。
    //
    // 但"工具调用报告过"不是唯一可信信号：面板按会话解析出的根、以及**已绑定的项目根**
    // 同样是明确意图（否则"只开面板不开工具"的会话永远没有外部改动感知——实测踩过）。
    const explicit =
      this.workspaceRootOverride ?? this.pendingRoot ?? this.boundRoot;
    if (explicit === undefined) return;
    // 只在"要监听的根"就是当前操作根时才起，避免监听到另一个工作区
    if (!isSameRoot(explicit, root)) return;

    const handle = startWatching({
      workspaceRoot: root,
      documentPath: this.deps.config.documentPath,
      onEvent: (event) => {
        void this.handleExternalChange(event);
      },
    });
    this.watcher = handle;
    if (handle) {
      debugBus.info('watch', '已启动外部改动监听', { targets: handle.targets });
    } else {
      debugBus.warn('watch', '监听启动失败（可选能力，已跳过）');
    }
  }

  /** 启动/重启监听（供显式调用；一般用 `ensureWatcher`）。 */
  async restartWatcher(): Promise<void> {
    await this.stopWatcher();
    this.watcherStopped = false;
    this.ensureWatcher();
  }

  /** 关闭监听（并阻止再次惰性启动，直到工作区根变化或显式重启）。 */
  async stopWatcher(): Promise<void> {
    const handle = this.watcher;
    this.watcher = undefined;
    this.watcherStopped = true;
    if (handle) await handle.close();
  }

  /**
   * **文件活动采集的开/关**（0.3.68）。只在"本工作区有会话在跑"时开着。
   *
   * 为什么由 `board()` 驱动而不是常驻：面板不开就没人看，轮询纯属白花；
   * 而面板每 2 秒读一次看板，正好是"现在有没有人在跑"的最新事实。
   * 换工作区（根变了）就重建 —— 旧根上的 `hotFiles` 不能冒充新根。
   */
  private ensureActivityPolling(root: string | undefined, active: boolean): void {
    if (!active || root === undefined || root === '') {
      this.stopActivityPolling();
      return;
    }
    const sameRoot = this.activityRoot !== undefined && isSameRoot(this.activityRoot, root);
    if (sameRoot) {
      // 同一根：只刷新"有人还在看"的时间戳（轮询本身照旧）
      this.activitySeenAt = Date.now();
      if (this.activityTimer !== undefined) return;
      /**
       * 轮询停过（面板关了一会儿 / 上次轮询发现不是 git 仓库）：
       * - 已经证明这个根不是 git 仓库 ⇒ **不再重试**（每 2 秒重起一次毫无意义）；
       * - 否则重新拉起（用户回来看了）。
       */
      if (!this.activitySupported) return;
    } else {
      this.stopActivityPolling();
      /**
       * 换根：**重新允许尝试**。上一个根不是 git，不代表这个也不是
       * （真机形态：先看一个普通目录，再切到仓库）。
       */
      this.activitySupported = true;
      this.activityRoot = root;
    }
    this.activitySeenAt = Date.now();
    const tick = (): void => {
      /**
       * **不要在 `board()` 里同步跑第一次轮询** —— 那会让 `git` 子进程的 cwd
       * 正好卡在临时工作区目录上（测试删目录时 `EBUSY`）。第一次轮询延后一个周期，
       * 完全够用（"文件在改"本来就是分钟级的事实）。
       */
      if (Date.now() - this.activitySeenAt > 60_000) {
        this.stopActivityPolling();
        return;
      }
      // 根已经不在了（测试删了临时目录 / 用户删了仓库）⇒ 立刻收摊，别对着空气跑 git
      if (this.activityRoot === undefined || !existsSync(this.activityRoot)) {
        this.stopActivityPolling();
        return;
      }
      if (!this.activityPolling) void this.pollWorkspaceActivity();
    };
    this.activityTimer = setInterval(tick, ACTIVITY_POLL_MS);
    // 不拖住宿主退出：这是"看板开着才有意义"的辅助轮询
    this.activityTimer.unref?.();
    debugBus.debug('activity', `开始采集文件活动：${root}`);
  }

  /** 关闭文件活动采集（没人在跑、面板关掉、换根、插件卸载时都调它）。 */
  stopActivityPolling(): void {
    if (this.activityTimer !== undefined) {
      clearInterval(this.activityTimer);
      this.activityTimer = undefined;
    }
    this.activityPolling = false;
  }

  /**
   * 轮询一次：`git status` 拿改动清单 → 逐个 stat 拿 mtime → 落在窗口内的记成"热"。
   *
   * 为什么用 mtime 而不是"第一次看到它脏了的时刻"：仓库可能一直脏着（用户没提交的改动），
   * 那种"脏"与"这一轮在改"无关。mtime 才回答"**这个文件刚刚被写过没有**"。
   *
   * 不是 git 仓库 / 找不到 git ⇒ 关掉这条信号并留一条日志，**不拿别的猜测顶上**。
   */
  private async pollWorkspaceActivity(): Promise<void> {
    const root = this.activityRoot;
    if (root === undefined) return;
    this.activityPolling = true;
    try {
      const changed = await gitChangedPaths(root);
      if (changed === undefined) {
        this.activitySupported = false;
        this.stopActivityPolling();
        debugBus.info(
          'activity',
          `这个工作区不是 git 仓库（或找不到 git）：不再采集文件活动；` +
            `节点级 loading 仍只来自写入事实（${root}）`,
        );
        return;
      }
      const now = Date.now();
      for (const relativePath of changed.slice(0, MAX_ACTIVITY_FILES)) {
        try {
          const info = statSync(join(root, relativePath));
          if (!info.isFile()) continue;
          const mtime = info.mtimeMs;
          if (now - mtime <= HOT_FILE_WINDOW_MS) {
            this.hotFiles.set(normalizeWorkspacePath(relativePath), mtime);
          }
        } catch {
          // 刚被删/改名：这一轮看不到就算了（下一轮它会以新路径出现）
        }
      }
      for (const [file, mtime] of this.hotFiles) {
        if (now - mtime > HOT_FILE_WINDOW_MS) this.hotFiles.delete(file);
      }
    } finally {
      this.activityPolling = false;
    }
  }

  /** 窗口内"刚被改过"的文件（工作区相对、小写）；顺带清掉过期的。 */
  private hotFilePaths(): Array<{ path: string; at: number }> {
    const now = Date.now();
    const out: Array<{ path: string; at: number }> = [];
    for (const [path, at] of this.hotFiles) {
      if (now - at > HOT_FILE_WINDOW_MS) {
        this.hotFiles.delete(path);
        continue;
      }
      out.push({ path, at });
    }
    return out;
  }

  /**
   * 处理一次外部改动。
   *
   * 关键语义：**文档只是投影**，外部改动永远不会被当权威值读回来（§12.4 不变量 1）。
   * 这里只做两件事：记下来给用户看；文档被改时重新校验合法性并提示。
   */
  private async handleExternalChange(event: WatchEvent): Promise<void> {
    const change: NonNullable<ProjectService['externalChange']> = {
      kind: event.kind,
      path: event.path,
      at: event.at,
    };
    if (event.kind === 'document-changed') {
      const check = await this.checkDocumentFile();
      change.documentLegal = check.check?.ok ?? false;
      debugBus.warn(
        'watch',
        `检测到外部改动：${event.path}（${event.type}）—— 文档合法性：${
          check.check?.ok === true ? '合法' : '不合法'
        }`,
      );
    } else {
      debugBus.info('watch', `检测到外部改动：${event.path}（${event.type}）`);
    }
    this.externalChange = change;
  }

  /** 最近一次外部改动（看板面包屑；读它会惰性启动监听）。 */
  lastExternalChange(): ProjectService['externalChange'] {
    this.ensureWatcher();
    return this.externalChange;
  }

  /** 清掉外部改动提示（用户确认后调用）。 */
  clearExternalChange(): void {
    this.externalChange = undefined;
  }

  /** 当前监听目标（诊断用；读它会惰性启动监听）。 */
  watchTargets(): string[] {
    this.ensureWatcher();
    return this.watcher?.targets ?? [];
  }

  // ── 快照与回滚（§6.6b / §7.5）────────────────────────────────

  /** 当前快照档位与裁决原因（看板与设置页要显示，FR-89d）。 */
  snapshotStatus(): { mode: 'git' | 'patch' | 'full'; reason: string } {
    if (this.snapshotDecision) return this.snapshotDecision;
    const root = this.workspaceRoot();
    const fromSandbox = resolveSnapshotMode(this.deps.config.snapshotMode, this.deps.capabilities);
    if (this.deps.config.snapshotMode !== 'auto') return fromSandbox;
    const fromWorkspace = root
      ? resolveSnapshotCapability({ workspaceRoot: root, sandboxMode: this.deps.capabilities.sandboxMode })
      : undefined;
    const decision = fromWorkspace ?? fromSandbox;
    this.snapshotDecision = decision;
    return decision;
  }

  /**
   * 快照管理器（惰性创建）。
   *
   * 没有工作区根时返回 undefined —— 此时**不能**假装快照可用（§7.5：回滚点会静默失效）。
   */
  snapshotManager(): SnapshotManager | undefined {
    if (this.snapshots) return this.snapshots;
    const root = this.workspaceRoot();
    if (!root) return undefined;
    const decision = this.snapshotStatus();
    this.snapshots = new SnapshotManager({
      port: this.port,
      clock: this.deps.clock,
      random: this.deps.random,
      projectId: this.projectId,
      workspaceRoot: root,
      mode: decision.mode,
      modeReason: decision.reason,
    });
    return this.snapshots;
  }

  // ── 项目初始化 ────────────────────────────────────────────────
  private async ensureProject(): Promise<void> {
    const ts = this.deps.clock.now();
    const existing = await this.port.listProjects();
    const first = existing[0];
    if (first) {
      this.projectId = first;
      return;
    }
    const projectId = newProjectId();
    const meta: ProjectMetaRecord = {
      projectId,
      projectName: '未命名项目',
      dataFormat: DATA_FORMAT,
      createdAt: ts,
      updatedAt: ts,
      rootIds: [],
    };
    await this.port.openProject(meta);
    this.projectId = projectId;
  }

  /** 切换当前项目（多项目工作区）。 */
  async selectProject(projectId: string): Promise<void> {
    const meta = await this.port.getMeta(projectId);
    if (!meta) throw new Error(`项目 ${projectId} 不存在`);
    this.projectId = projectId;
  }

  async listProjects(): Promise<ProjectMetaRecord[]> {
    const ids = await this.port.listProjects();
    const out: ProjectMetaRecord[] = [];
    for (const id of ids) {
      const meta = await this.port.getMeta(id);
      if (meta) out.push(meta);
    }
    return out;
  }

  /**
   * **删除一个项目**（连同它的全部节点、进度、审计、冲突、快照记录）。
   *
   * 为什么需要：幽灵空项目与"试错留下的整棵树"没有别的清理入口 —— 只能在树里一枝一枝删，
   * 而用户真正想扔的是**整个项目**（真机现场：AIG 那棵按目录建的树、VideoFix 的空壳）。
   *
   * ## 为什么**不再**拒绝"删当前项目"（旧硬规则已删，2026-10-11）
   *
   * 旧规则是「不允许删调用者自己所在的那个项目」，理由是"删掉后读路径会退到别的项目，
   * 等于静默换了项目，比删不掉更糟"。但它与**面板**的交互是个死结：面板那个按钮删的就是
   * **它正在显示**的项目（`board.projectId`），而"正在显示某项目"就等于"你站在它上面" ——
   * 于是按钮永远只会命中被拒的那一个，功能等于不可用。真机现场：用户反复点、反复得到
   * `E_PROJECT_BOUND`，而按 hint 去"换个项目再删"也做不到（换过去之后**显示的就是别人了**）。
   *
   * 现在改成**自愈**，用更直接的办法满足原来那条理由：
   * 删掉之后**立刻清掉绑定**，让**同一个工作区根**重新落到"没有项目"的分支上 ——
   * `bindProjectToRoot()` 会为它**新建一个空项目**。于是既不静默换工作区，
   * 也不会留下一个指向已删除项目的死指针（后者才是旧规则真正要防的东西）。
   *
   * 纪律：
   * ① 两阶段：`confirm !== true` 时**只回影响范围**（节点数 / 枝数 / 名字样例），不落库。
   * ② 真删时走存储端口的 `deleteProject()`（它已经会清两张节点表 + meta + global 里的 id）。
   * ③ 删的是**当前绑定**项目时，紧接着必须把绑定重放到同一个工作区根上（见上）——
   *    否则 `bindProjectToRoot` 会因为"根没变"而**早返回**，一直指着那个已经不存在的项目。
   */
  async deleteProject(input: {
    projectId: string;
    confirm?: boolean;
    /** 发起这次删除的会话：自愈重建时用它记账（"谁在用的根"）。 */
    sessionId?: string;
  }): Promise<
    | { status: 'denied'; code: string; message: string; hint?: string }
    | { status: 'needs-confirm'; preview: string; action: 'delete-project' }
    | { status: 'ok'; projectId: string; removedNodes: number; reboundProjectId?: string }
  > {
    const meta = await this.port.getMeta(input.projectId);
    if (meta === undefined) {
      return {
        status: 'denied',
        code: 'E_PROJECT_NOT_FOUND',
        message: `项目 ${input.projectId} 不存在（可能已经被删过）`,
      };
    }
    /** 删的是当前绑定项目吗？是的话删完要自愈（纪律③）。 */
    const wasBound = input.projectId === this.projectId;
    const boundRoot = this.boundRoot;
    const graph = await this.port.readGraph(input.projectId);
    const nodes = graph === undefined ? [] : Object.values(graph.nodes);
    const liveRoots = nodes.filter((node) => node.parentId === null);
    if (input.confirm !== true) {
      const names = liveRoots.slice(0, 8).map((node) => node.name).join('、');
      return {
        status: 'needs-confirm',
        action: 'delete-project',
        preview:
          `将**彻底删除项目**「${meta.projectName}」（${input.projectId}）：` +
          `${nodes.length} 个节点、${liveRoots.length} 个顶级枝、${meta.rootIds.length} 个根。` +
          (names !== '' ? `顶级枝：${names}${liveRoots.length > 8 ? ' …' : ''}。` : '') +
          '连同审计 / 冲突 / 快照记录一起删，**不可撤销**。' +
          (wasBound && boundRoot !== undefined
            ? `删掉后工作区 ${boundRoot} 会得到一个**全新的空项目**（树从零开始；不会跑到别的工作区）。`
            : ''),
      };
    }
    await this.port.deleteProject(input.projectId);
    debugBus.warn(
      'project',
      `已删除项目 ${input.projectId}（name=${meta.projectName}，节点 ${nodes.length} 个）`,
    );
    /**
     * 纪律③ 自愈：删的若是**当前绑定**项目，绑定此刻指向一个已经不在的项目。
     * 先清掉 `boundRoot`（否则 `bindProjectToRoot` 会因为"根没变"直接早返回、
     * 继续用那个死 id），再让**同一个工作区根**重新解析 —— 没有项目匹配时它会新建一个空项目。
     * 这样"删了再建"一步到位，而且不会跑到别的工作区去。
     */
    let reboundProjectId: string | undefined;
    /**
     * **建树期锁若指着这个被删的项目，必须先松锁**（0.3.58 深审发现）。
     *
     * `enterOperation()` 建立的锁会在 `bindForCall` 里**强制**把 `projectId` 拨回锁里的值。
     * 如果锁钉的正是刚被删掉的项目（用户在建树过程中点了"删除此项目"），
     * 那么自愈那一步建出来的新项目会被下一次 `bindForCall` **再拨回死 id** ——
     * 之后所有写入都落在一个不存在的项目上（读图返回 undefined，表现为"树突然空了"）。
     */
    if (this.inFlightProject !== undefined && this.inFlightProject === input.projectId) {
      debugBus.warn(
        'project',
        `被删的项目 ${input.projectId} 正被一次执行中的操作钉住落点 ⇒ 先松锁，改由该工作区根重新解析`,
      );
      this.inFlightProject = undefined;
      this.inFlightDepth = 0;
    }
    if (wasBound && boundRoot !== undefined) {
      this.boundRoot = undefined;
      this.snapshots = undefined;
      this.snapshotDecision = undefined;
      this.externalChange = undefined;
      await this.bindProjectToRoot(boundRoot, input.sessionId ?? this.boundRootSession);
      reboundProjectId = this.projectId;
      debugBus.info(
        'project',
        `删除后为工作区根 ${boundRoot} 重建了空项目 ${reboundProjectId}（自愈，不换工作区）`,
      );
    }
    return {
      status: 'ok',
      projectId: input.projectId,
      removedNodes: nodes.length,
      ...(reboundProjectId !== undefined ? { reboundProjectId } : {}),
    };
  }

  private async readGraph(): Promise<GraphSnapshot> {
    const graph = await this.port.readGraph(this.projectId);
    if (graph) return graph;
    const ts = this.deps.clock.now();
    return emptyGraph('未命名项目', ts);
  }

  private mutationContext(): MutationContext {
    const base: MutationContext = {
      clock: this.deps.clock,
      random: this.deps.random,
      policy: this.deps.config.conflictPolicy,
      rollbackLocked: (nodeId) => this.isRollbackLocked(nodeId),
    };
    return base;
  }

  private isRollbackLocked(nodeId: string): boolean {
    if (this.rollbackLocks.has(nodeId)) return true;
    const locked = [...this.rollbackLocks];
    return locked.some((rootId) => nodeId.startsWith(rootId));
  }

  /** 把领域结果落盘（含审计）。审计失败不得回滚已提交的写入。 */
  private async persist(result: MutationResult): Promise<ApplyResult> {
    if (result.kind === 'reject') {
      return {
        status: 'denied',
        reason: 'validation',
        code: result.code,
        message: result.message,
        ...(result.hint !== undefined ? { hint: result.hint } : {}),
        ...(result.latestRev !== undefined ? { latestRev: result.latestRev } : {}),
      };
    }
    if (result.kind === 'arbitrate') {
      const ts = this.deps.clock.now();
      await this.port.putConflict({
        conflictId: result.conflictId,
        projectId: this.projectId,
        nodeId: result.nodeId,
        code: result.code,
        message: result.message,
        candidates: [],
        status: 'pending',
        createdAt: ts,
      });
      return {
        status: 'arbitrate',
        conflictId: result.conflictId,
        code: result.code,
        message: result.message,
      };
    }

    const before = await this.port.readGraph(this.projectId);
    const changedIds = diffNodeIds(before, result.graph);
    for (const nodeId of changedIds) {
      const node = result.graph.nodes[nodeId];
      if (!node) continue;
      await this.port.putNode(this.projectId, node);
    }

    // meta 同步（rootIds / projectName / 投影指纹）
    const meta = await this.port.getMeta(this.projectId);
    if (meta) {
      await this.port.putMeta({
        ...meta,
        projectName: result.graph.projectName,
        rootIds: result.graph.rootIds,
        updatedAt: this.deps.clock.now(),
      });
    }

    const auditRows: AuditRecord[] = result.attempts.map((attempt) => ({
      attemptId: attempt.attemptId,
      projectId: this.projectId,
      nodeId: attempt.nodeId,
      block: attempt.block,
      op: attempt.op,
      by: attempt.by.label ?? attempt.by.by,
      rev: attempt.rev,
      ts: attempt.ts,
    }));
    if (result.autoFixes.length > 0) {
      auditRows.push({
        attemptId: this.deps.random.uuid(),
        projectId: this.projectId,
        nodeId: null,
        block: 'state',
        op: {},
        by: 'system',
        rev: 0,
        ts: this.deps.clock.now(),
        note: `自动修正：${result.autoFixes.join('、')}`,
      });
    }
    for (const row of auditRows) await this.port.appendAudit(row);

    // 关键事件回写会话（FR-112–117）：**在写入成功之后**做，失败不影响写入本身。
    // 只对本次真正变动的节点判定事件，且只发关键事件（progress 微增不发）。
    try {
      await this.emitNotices(changedIds);
    } catch (error) {
      debugBus.warn(
        'notify',
        `回写失败（不影响写入）：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const firstChanged = changedIds[0];
    const node = firstChanged ? result.graph.nodes[firstChanged] : undefined;
    return {
      status: 'ok',
      nodeId: firstChanged ?? '',
      revision: node?.revision ?? 0,
      autoFixes: result.autoFixes,
      attempts: auditRows.length,
    };
  }

  // ── 写入操作（UI 与工具共用，保证行为一致 FR-71）────────────────

  /**
   * **算出"本轮只需要给哪些节点补描述"**（用户口径："修剪树时已有简述和简报的不必再次要求
   * AI 生成…省 token"）。
   *
   * 判据（与 `applyAiTree` 落库那四档闸门一致，避免"提示词让它写、落库又不写"的错位）：
   * - **已完成**节点不列（它的描述是完成简报，会话/人改写的，AI 不许盖）；
   * - **已有描述**的节点不列（没有变化就不重生成）；
   * - **没有描述**的节点才列。
   *
   * 返回值语义：
   * - `undefined` ⇒ **不启用按需模式**（让模型按常规给每个节点都写描述）。两种情况：
   *   ① 树还是空的（首次建树，每个节点都是新的，全都需要描述）；
   *   ② 缺描述的节点太多（清单本身会占掉提示词，得不偿失）。
   * - `[]` ⇒ 一个都不缺，明确告诉模型"别输出 description"。
   * - `[名字…]` ⇒ 只给这些节点生成。
   */
  private async planDescriptionTargets(): Promise<string[] | undefined> {
    const { graph, derived } = await this.derive();
    const live = Object.values(graph.nodes).filter(
      (node) => derived.nodes.get(node.id)?.derivedState !== 'removed',
    );
    if (live.length === 0) return undefined; // 首次建树：照常全员生成
    const targets = live
      .filter(
        (node) =>
          derived.nodes.get(node.id)?.derivedState !== 'done' &&
          (node.description === undefined || node.description.trim() === ''),
      )
      .map((node) => node.name);
    // 缺描述的太多时，清单本身就变成噪声：这时按常规全员生成，别把提示词撑大
    if (targets.length > 60) return undefined;
    return targets;
  }

  /**
   * **下一个该做的**（FR-162）—— 按 **关注点 → 优先级 → 进度** 取一条；只读，不改任何状态。
   *
   * 用户口径："完成一个阶段后，从项目进度工具里获取下个阶段任务继续跑，无需用户一直写入继续"。
   * 排序实现在纯函数 `domain/next-task.ts::nextTaskOf`（有单测），这里只负责**喂数据**：
   * ① 只取**可执行的任务点**（叶节点）—— 功能点不是"能动手做"的单元；
   * ② 算好"是否在**关注链路**内"（关注枝的子树 + 它的祖先链，与其它"关注"口径同源）。
   */
  async nextTask(sessionId?: string): Promise<{
    status: 'ok' | 'empty';
    nodeId?: string;
    name?: string;
    progress?: number;
    priority?: number;
    inFocusChain?: boolean;
    /** 一句话说明"为什么是它"，让人/模型能核对排序是否合理。 */
    reason?: string;
  }> {
    const { graph, derived } = await this.derive(sessionId);
    const focusRoots = focusedRoots(derived.index);
    /** 关注链路 = 关注枝本身 / 它的子孙 / 它的祖先（人已表态"我盯这条"）。 */
    const inFocusChain = (id: string): boolean => {
      for (const rootId of focusRoots) {
        if (rootId === id) return true;
        if (subtreeIds(derived.index, rootId).includes(id)) return true;
        if (ancestorIds(derived.index, rootId).includes(id)) return true;
      }
      return false;
    };
    const candidates: TaskCandidate[] = [];
    for (const node of Object.values(graph.nodes)) {
      const state = derived.nodes.get(node.id);
      if (state === undefined || state.derivedState === 'removed') continue;
      // 只要"能动手做"的单元：叶节点（含还没细分的大功能点）
      if (state.childCount > 0) continue;
      candidates.push({
        id: node.id,
        name: node.name,
        derivedState: state.derivedState,
        progress: state.progress,
        ...(node.priority !== undefined ? { priority: node.priority } : {}),
        /** FR-164：待审查压过关注（用户口径："审查优先级大于关注"）。 */
        ...(node.needsReview === true ? { needsReview: true } : {}),
        inFocusChain: inFocusChain(node.id),
      });
    }
    const picked = nextTaskOf(candidates);
    if (picked === undefined) return { status: 'empty' };
    return {
      status: 'ok',
      nodeId: picked.id,
      name: picked.name,
      progress: picked.progress,
      ...(picked.priority !== undefined ? { priority: picked.priority } : {}),
      ...(picked.needsReview === true ? { needsReview: true } : {}),
      inFocusChain: picked.inFocusChain,
      reason:
        picked.needsReview === true
          ? '待审查（审过的活才算数，它压过关注与优先级）'
          : picked.inFocusChain
            ? '在关注链路内（关注点优先）'
            : picked.priority !== undefined
              ? `按优先级 ${picked.priority}（1 最高）取到`
              : '按进度取到（没给优先级的排在有优先级的后面）',
    };
  }

  /** 新增节点。 */
  async addNode(input: {    parentId: string | null;
    name: string;
    kind?: NodeKind;
    description?: string;
    refs?: Ref[];
    /** 稳定身份键（FR-158）：建树时一并写入，让"同一个功能点"在下次建树时能按 refs 认出来。 */
    identity?: string;
    addedMidway?: boolean;
    autoCreated?: boolean;
    by?: 'user' | 'session' | 'subagent' | 'job';
    actorId?: string;
    /** 零 token 启发式权重（阶段 A 建树时一并写入，§9.3a）。 */
    weight?: number;
    weightSource?: 'ai' | 'heuristic';
    weightDetail?: Record<string, unknown>;
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { nodeId?: string }> {
    await this.bindForCall(input.sessionId);
    const endOperation = this.enterOperation();
    try {
      const graph = await this.readGraph();
      const result = mutateAdd(
        graph,
        {
          parentId: input.parentId,
          name: input.name,
          by: input.by ?? 'user',
          ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.refs !== undefined ? { refs: input.refs } : {}),
          ...(input.identity !== undefined ? { identity: input.identity } : {}),
          ...(input.addedMidway !== undefined ? { addedMidway: input.addedMidway } : {}),
          ...(input.autoCreated !== undefined ? { autoCreated: input.autoCreated } : {}),
          ...(input.weight !== undefined ? { weight: input.weight } : {}),
          ...(input.weightSource !== undefined ? { weightSource: input.weightSource } : {}),
          ...(input.weightDetail !== undefined ? { weightDetail: input.weightDetail } : {}),
        },
        this.mutationContext(),
      );
      const applied = await this.persist(result);
      if (applied.status === 'ok' && result.kind === 'ok') {
        const created = diffNodeIds(graph, result.graph);
        const newId = created[0];
        /**
         * **新建的节点也要记账**（0.3.13 独立审查的 M3）。
         *
         * `addNode` 是**绕过 `patchNode` 的 10 条写路径之一**（它自己调 `persist`），
         * 所以"写路径收口在 patchNode"这个假设不成立 —— 后果正是用户抱怨的"该转的没转"：
         * `pm_add` 建的节点（含 AI 建树）不进 `activeNodeIds`，**在会话主动 `pm_progress`
         * 之前不会转圈**。这里补上这个收口。
         */
        if (input.sessionId !== undefined) {
          for (const id of created) this.noteNodeTouched(input.sessionId, id);
        }
        return { ...applied, ...(newId !== undefined ? { nodeId: newId } : {}) };
      }
      return applied;
    } finally {
      endOperation();
    }
  }

  /** 更新节点字段（`pm_update` 内核）。 */
  async patchNode(input: {
    nodeId: string;
    patch: PatchFields;
    rev?: number;
    structRev?: number;
    force?: boolean;
    /**
     * 回滚还原通道（FR-67）。只有回滚路径传 true：它要能写回快照点的**任意**状态
     * （含 `done → pending`），且不被回滚锁挡住自己的还原写入。
     */
    restore?: boolean;
    by?: 'user' | 'session' | 'subagent' | 'job';
    actorId?: string;
    reason?: string;
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    await this.bindForCall(input.sessionId);
    const endOperation = this.enterOperation();
    try {
      const graph = await this.readGraph();
      const node = graph.nodes[input.nodeId];
      if (node?.flags?.includes('needsConfirm')) this.needsConfirmNodes.add(input.nodeId);
      const result = mutatePatch(
        graph,
        {
          nodeId: input.nodeId,
          patch: input.patch,
          by: input.by ?? 'session',
          ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
          ...(input.rev !== undefined ? { rev: input.rev } : {}),
          ...(input.structRev !== undefined ? { structRev: input.structRev } : {}),
          ...(input.force !== undefined ? { force: input.force } : {}),
          ...(input.restore !== undefined ? { restore: input.restore } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        this.mutationContext(),
      );
      const persisted = await this.persist(result);
      /**
       * **落盘成功才记账**"这个会话这轮动过这个节点"（0.3.11）。
       *
       * 放在 `patchNode` 这一层（而不是各个调用点）是因为它是**所有写路径的唯一收口**：
       * `pm_progress` / `pm_report` / `pm_finish` / 面板操作 / AI 建树都会经过这里，
       * 于是"哪些节点正在被这个会话动"是**事实**，不是靠 `updatedAt` 猜出来的。
       */
      if (persisted.status === 'ok' && input.sessionId !== undefined) {
        this.noteNodeTouched(input.sessionId, input.nodeId);
      }
      return persisted;
    } finally {
      endOperation();
    }
  }

  /**
   * **补 / 改节点的 `refs`**（`pm_add` 与 `pm_progress` 的 refs 通道）。
   *
   * ## 为什么必须有这条路
   *
   * 插件的盲区提醒会告诉模型：「本回合改动的这些文件不属于任何已有节点…… 请用 `pm_add`
   * 建一个（放在合适的枝下，**并把 refs 指向这些路径**）」。但在 2026-10-11 之前，
   * **32 个工具里没有任何一个能设置 refs**：refs 只能由 AI 建树提议。于是那条提醒要求的是
   * 一个**做不到**的动作 —— 检测出来 → 做不到 → 下一回合再报，永远闭环不了。
   * 真机现场（本仓库自己的看板）：`pm_add` 建的中途节点**一个 refs 都没有**，
   * 盲区提示反复出现 `.pm/commit-msg.txt` 之类的路径。
   *
   * ## 安全：refs 参与身份键，所以**不裸 patch**
   *
   * `identityKeyOf` 由 refs 派生（目录引用优先）。改了 refs 就可能与另一个节点**同身份** ——
   * 那正是 FR-158 花力气避免的重复节点。所以这里先算新身份，**撞上别的活节点就拒绝并说清
   * 撞的是谁**（要合并走 `pm_consolidate`）；不撞才连同新身份一起写回
   * （否则会留下过期的 `identity`，让下次建树认错节点）。
   */
  async updateRefs(input: {
    nodeId: string;
    paths: readonly string[];
    /**
     * **显式清空**（0.3.2 新增）。
     *
     * 为什么需要这个开关：`refs: []` 与"没传 refs"在工具参数层**长得一样**
     * （都是空数组 / 缺省），而二者的语义相反 —— 前者是"把这个节点的归属清掉"，
     * 后者是"这次不动 refs"。真机反馈（使用报告 §5.6 第 3 条）：
     * 写错路径后想撤销，`refs: []` 报 `E_NOTHING_TO_DO`、`refs: null` 报参数类型错，
     * **两条退路都被堵死**，只能"再写一个正确的"覆盖，无法真正清空。
     *
     * 所以由调用方（工具层）用 `'refs' in args` 判定"用户到底传了没有"，
     * 传了就把它翻成这个显式开关，与"没传"彻底分开。
     */
    explicitClear?: boolean;
    by?: 'user' | 'session' | 'subagent' | 'job';
    actorId?: string;
    sessionId?: string;
  }): Promise<ApplyResult> {
    await this.bindForCall(input.sessionId);
    const { graph, derived } = await this.derive(input.sessionId);
    const node = graph.nodes[input.nodeId];
    if (node === undefined || derived.nodes.get(input.nodeId)?.derivedState === 'removed') {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NOT_FOUND',
        message: `节点 ${input.nodeId} 不存在`,
      };
    }

    // 归一化 + 去重 + 判类型（转换规则只有一份：`refsFromPaths`，与身份键口径一致）
    const refs = refsFromPaths(input.paths);
    if (refs.length === 0 && input.explicitClear !== true) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_EMPTY_REFS',
        message:
          'refs 归一化后为空（路径都非法或重复），没有可写的内容。' +
          '若本意是**清空**该节点的 refs，请显式传空数组（`refs: []`）——' +
          '那条路径会真的清掉归属，而不是被当成"没传参数"',
      };
    }

    const nextIdentity = identityKeyOf({ name: node.name, refs });
    const clash = [...derived.nodes.values()].find(
      (entry) =>
        entry.node.id !== input.nodeId &&
        entry.derivedState !== 'removed' &&
        identityKeyOf({ name: entry.node.name, refs: entry.node.refs }) === nextIdentity,
    );
    if (clash !== undefined) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_IDENTITY_CLASH',
        message:
          `改完 refs 会与节点「${clash.node.name}」同身份（${nextIdentity}）—— 没有写入，避免造重复节点`,
        hint: '要合并这两个节点用 pm_consolidate；要删一个用 pm_remove。',
      };
    }

    /**
     * **写之前如实报出"指向不存在路径"的条目**（0.3.2 新增）。
     *
     * 判据是**工作区相对路径**：绝对路径逃逸由 `C7` 先拦（`escapingTargets`），
     * 这里只回答"这条引用现在指得到东西吗"。根拿不到就整段跳过 ——
     * 宁可不说，也不要在没有依据时编一条"路径不存在"出来。
     */
    const missing =
      this.boundRoot === undefined || this.boundRoot === ''
        ? []
        : missingRefTargets(refs, (target) => existsSync(join(this.boundRoot as string, target)));
    const warnings =
      missing.length === 0
        ? []
        : [
            `refs 里有 ${missing.length} 条指向**工作区里不存在的路径**：` +
              `${describeMissingRefTargets(missing)} —— 已按原样写入（路径可能"先声明后创建"，` +
              '不拦写入），但身份键是按这些路径算的，写错会让下次建树认错节点；' +
              '确认是笔误就用 `refs: []` 清空后重写正确的',
          ];
    if (missing.length > 0) {
      debugBus.warn(
        'tree',
        `节点 ${input.nodeId}（${node.name}）的 refs 有 ${missing.length} 条路径在工作区里不存在：` +
          describeMissingRefTargets(missing),
        { sessionId: input.sessionId ?? null },
      );
    }

    const written = await this.patchNode({
      nodeId: input.nodeId,
      patch: { refs, identity: nextIdentity },
      by: input.by ?? 'session',
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      reason:
        refs.length === 0
          ? '清空 refs（写错的引用要能撤掉）'
          : '补/改 refs（盲区提醒的闭环动作）',
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    // 把告警挂在成功结果上：**写成功了**是有话要说，不是失败
    return written.status === 'ok' && warnings.length > 0 ? { ...written, warnings } : written;
  }

  /** 推进进度/状态（`pm_progress`）；也可以只写"还差什么"（`note`，0.3.2 新增）。 */
  async progress(input: {
    nodeId: string;
    progress?: number;
    selfState?: SelfState;
    /**
     * **未完成时"还差什么"**（0.3.2 新增）。与进度/状态同一次写入：
     * 二者本来就是同一件事的两面（"做到哪了" + "还缺什么"），分两次调用迟早有人只做一半。
     */
    note?: string;
    /**
     * **优先级 1..10（1 最高）**（0.3.9 新增的写入通道）。
     *
     * 为什么必须补这条路：在 0.3.9 之前，`priority` **只有两个写入者** —— AI 建树初判、
     * 以及面板里逐个手改。于是 AI 没给优先级的那些节点（真机现场：`COP 系统` 整枝 **59 个叶一个都没有**）
     * 就只能靠人点 59 次右键。而 `pm_next` 的排序里有"优先级"这一档 ——
     * 数据填不进去，那一档就等于不存在（用户原话："优先级是不是没跑起来"）。
     *
     * **写它就等于表态**：`prioritySource` 一并写成 `'user'`，于是后续 AI 建树**不会**覆盖
     * （`applyAiTree` 遇到 `prioritySource === 'user'` 只登记"想覆盖"并来问人，不静默改）。
     */
    priority?: number;
    rev?: number;
    force?: boolean;
    reason?: string;
    by?: 'session' | 'subagent' | 'job' | 'user';
    actorId?: string;
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    const patch: PatchFields = {};
    // 宽容 + 夹紧（0.3.27）：字符串数字与越界值都不该让整条写入失败（越界夹到 0/1）
    if (clampProgressValue(input.progress) !== undefined) {
      patch.progress = clampProgressValue(input.progress) as number;
    }
    if (input.selfState !== undefined) patch.selfState = input.selfState;
    if (input.note !== undefined) patch.note = input.note;
    if (input.priority !== undefined) {
      patch.priority = input.priority;
      // 通过工具写 = 人/会话的表态 ⇒ 标 user，AI 重建时不覆盖（见 priority 的注释）
      patch.prioritySource = 'user';
    }
    return this.patchNode({
      nodeId: input.nodeId,
      patch,
      ...(input.rev !== undefined ? { rev: input.rev } : {}),
      ...(input.force !== undefined ? { force: input.force } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.by !== undefined ? { by: input.by } : {}),
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
  }

  /** 标记完成（`pm_finish`）：同时置 `progress = 1`，避免触发 C3。 */
  async finish(input: {
    nodeId: string;
    rev?: number;
    evidence?: string;
    by?: 'session' | 'subagent' | 'job' | 'user';
    actorId?: string;
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    return this.patchNode({
      nodeId: input.nodeId,
      patch: { selfState: 'done', progress: 1 },
      ...(input.rev !== undefined ? { rev: input.rev } : {}),
      ...(input.evidence !== undefined ? { reason: input.evidence } : {}),
      ...(input.by !== undefined ? { by: input.by } : {}),
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
  }

  /**
   * 批量汇报（`pm_report`）：一次调用改多个节点。
   *
   * 为什么需要它：会话/子任务收尾时模型要"补账"，一个个 `pm_progress` 调用既慢又容易漏；
   * 批量入口把"收尾汇报"变成**一次**工具调用，这也是"AI 主动在会话结束时修正进度"的落地方式。
   *
   * 纪律：
   * - 逐项**独立**判定与落库（一项失败不影响其它项），每项结果如实回传；
   * - 与单条路径**共用**同一实现（`progress` / `finish`），不存在第二套写入规则（§12.4 不变量 2）；
   * - 上限 50 项：超出部分不执行、并在返回值里如实说明（不静默截断）。
   */
  async reportBatch(input: {
    updates: ReadonlyArray<{
      nodeId: string;
      progress?: number;
      selfState?: SelfState;
      /** 等价于 `pm_finish`：置 done 且 progress = 1。 */
      finish?: boolean;
      rev?: number;
      evidence?: string;
      /**
       * **批量补/改/清空 refs**（0.3.2 新增，与 `pm_progress` 同语义）。
       *
       * ## 为什么这条最该补
       *
       * 真机反馈（使用报告 §5.6 第 7 条，标为 **P1 效率**）：`pm_report` 是**唯一**的批量工具，
       * 而它不接受 `refs`；`pm_progress` 接受 `refs` 又是**单节点**的。于是"建树时忘了带 refs"
       * 这条退路**不存在** —— 只能 46 次单节点调用去补（真机上就是这么花掉的 46 次）。
       * 两个能力不交叉，缺的正是"**批量补归属**"这条路。
       *
       * 语义与 `pm_progress` 完全一致（共用 `updateRefs`，不另写一套规则）：
       * 传数组 = 替换；传**空数组** = 显式清空；不传 = 不动 refs。
       */
      refs?: readonly string[];
      /** **未完成时"还差什么"**（与 `pm_progress.note` 同语义）。 */
      note?: string;
      /**
       * **批量补"优先级"**（0.3.9 新增，与 `pm_progress.priority` 同语义）。
       *
       * 这条是"批量补 refs"的**同类缺口**：`priority` 以前只有 AI 建树与面板逐个手改两个写入者，
       * 于是"某整枝没优先级"只能靠人一个个点（真机现场 `COP 系统` 59 个叶全空）。
       * 有了它，一句话就能给一批节点排好先后。
       */
      priority?: number;
    }>;
    reason?: string;
    by?: 'session' | 'subagent' | 'job' | 'user';
    actorId?: string;
    /** 发起这次汇报的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<{
    applied: number;
    failed: number;
    truncated: number;
    results: Array<{
      nodeId: string;
      status: ApplyResult['status'];
      revision?: number;
      code?: string;
      message?: string;
      /**
       * 该项**写成功但有问题**时的告警（0.3.2 新增，目前来源是 refs 指向不存在的路径）。
       * 与 `message` 分开：`message` 是失败原因，`warnings` 是"落库了、但你要知道"。
       */
      warnings?: string[];
    }>;
  }> {
    const limit = 50;
    const updates = input.updates.slice(0, limit);
    const truncated = Math.max(0, input.updates.length - updates.length);
    const results: Array<{
      nodeId: string;
      status: ApplyResult['status'];
      revision?: number;
      code?: string;
      message?: string;
      warnings?: string[];
    }> = [];
    let applied = 0;
    let failed = 0;
    for (const update of updates) {
      let result: ApplyResult;
      /** refs 那一步的告警要先攒住：后面 `progress`/`finish` 会覆盖 `result`。 */
      let warnings: string[] | undefined;
      try {
        /**
         * **`'refs' in update`**（而不是"是不是非空数组"）是刻意的：
         * 传空数组是"显式清空"，与"这一项不动 refs"必须区分开 ——
         * 与 `pm_progress` 用同一个判据，免得两条路对"空数组"给出两种解释。
         */
        if ('refs' in update) {
          const refsResult = await this.updateRefs({
            nodeId: update.nodeId,
            paths: Array.isArray(update.refs) ? update.refs : [],
            explicitClear: true,
            ...(input.by !== undefined ? { by: input.by } : {}),
            ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          });
          if (refsResult.status !== 'ok') {
            result = refsResult;
            failed += 1;
            results.push({
              nodeId: update.nodeId,
              status: refsResult.status,
              ...('code' in refsResult ? { code: refsResult.code } : {}),
              ...('message' in refsResult ? { message: refsResult.message } : {}),
            });
            continue;
          }
          warnings = refsResult.warnings;
        }
        /**
         * refs 写成功、但这一项**只**想改 refs（没有进度/状态/note）⇒ 到此为止，
         * 不要顺手写一次空的 progress —— 那会把"只补归属"变成一次无意义的进度写入。
         */
        const touchesProgress =
          update.finish === true ||
          numberOfValue(update.progress) !== undefined ||
          update.selfState !== undefined ||
          update.note !== undefined ||
          update.priority !== undefined;
        if (!touchesProgress) {
          result = { status: 'ok', nodeId: update.nodeId, revision: 0, autoFixes: [], attempts: 1 };
          applied += 1;
          results.push({
            nodeId: update.nodeId,
            status: 'ok',
            ...(warnings !== undefined ? { warnings } : {}),
          });
          continue;
        }
        result =
          update.finish === true
            ? await this.finish({
                nodeId: update.nodeId,
                ...(update.rev !== undefined ? { rev: update.rev } : {}),
                ...(update.evidence !== undefined
                  ? { evidence: update.evidence }
                  : input.reason !== undefined
                    ? { evidence: input.reason }
                    : {}),
                ...(input.by !== undefined ? { by: input.by } : {}),
                ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
                ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              })
            : await this.progress({
                nodeId: update.nodeId,
                // 宽容 + 夹紧（0.3.27）：模型给 "0.6" / 1.5 / -0.1 都不该让这一项整项失败
                ...(clampProgressValue(update.progress) !== undefined
                  ? { progress: clampProgressValue(update.progress) as number }
                  : {}),
                ...(update.selfState !== undefined ? { selfState: update.selfState } : {}),
                ...(numberOfValue(update.priority) !== undefined
                  ? { priority: numberOfValue(update.priority) as number }
                  : {}),
                ...(update.note !== undefined ? { note: update.note } : {}),
                ...(update.rev !== undefined ? { rev: update.rev } : {}),
                ...(input.reason !== undefined ? { reason: input.reason } : {}),
                ...(input.by !== undefined ? { by: input.by } : {}),
                ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
                ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
              });
      } catch (error) {
        // 单项异常不外溢：批量汇报在收尾时调用，一项炸掉不该让整次汇报白做
        result = {
          status: 'denied',
          reason: 'error',
          code: 'E_REPORT_ITEM',
          message: error instanceof Error ? error.message : String(error),
        };
      }
      if (result.status === 'ok') {
        applied += 1;
        const merged = warnings ?? result.warnings;
        results.push({
          nodeId: update.nodeId,
          status: 'ok',
          revision: result.revision,
          ...(merged !== undefined && merged.length > 0 ? { warnings: merged } : {}),
        });
      } else {
        failed += 1;
        results.push({
          nodeId: update.nodeId,
          status: result.status,
          ...('code' in result ? { code: result.code } : {}),
          ...('message' in result ? { message: result.message } : {}),
        });
      }
    }
    if (applied > 0) {
      debugBus.info('session', `批量汇报：${applied} 项成功 / ${failed} 项失败（by=${input.by ?? 'session'}）`, {
        actorId: input.actorId ?? null,
      });
    }
    return { applied, failed, truncated, results };
  }

  /**
   * 删除整枝（`pm_remove`）—— **破坏性操作，必须取得一次性授权**（§13.1 / FR-135–138）。
   *
   * 未带 `confirmToken` 时只返回 `needs-confirm` + preview，**不执行任何动作**。
   */
  /**
   * 收集并校验一次删除请求的**目标枝根集合**（单节点与批量走同一条路）。
   *
   * 两件事容易做错，都固化在这里：
   * ① **去掉被别的目标包含的节点**：祖先已在目标里时，整枝删除会顺带带走它，
   *    再删一次只会得到 `E_NOT_FOUND` 这种噪音失败（用户会误以为"有一半没删掉"）；
   * ② 目标不存在 / 重复 ⇒ 直接拒绝，**不半执行**（否则批量的语义会变得不可预期）。
   */
  private async collectRemoveTargets(input: {
    nodeIds: string[];
    /** 发起这次删除的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<{ ok: true; nodeIds: string[] } | { ok: false; result: ApplyResult }> {
    const unique = [...new Set(input.nodeIds)];
    if (unique.length === 0) {
      return {
        ok: false,
        result: {
          status: 'denied',
          reason: 'validation',
          code: 'E_NO_TARGET',
          message: '没有给出要删除的节点',
        },
      };
    }
    const { graph, derived } = await this.derive(input.sessionId);
    const missing = unique.filter((id) => graph.nodes[id] === undefined);
    if (missing.length > 0) {
      return {
        ok: false,
        result: {
          status: 'denied',
          reason: 'validation',
          code: 'E_NOT_FOUND',
          message: `节点不存在：${missing.join('、')}`,
        },
      };
    }
    // 祖先已在目标集合里 ⇒ 本节点会被顺带删掉，不必单列
    const targetSet = new Set(unique);
    const topmost = unique.filter((id) => {
      const ancestors = ancestorIds(derived.index, id);
      return !ancestors.some((ancestor) => targetSet.has(ancestor));
    });
    return { ok: true, nodeIds: topmost };
  }

  /**
   * 删除整枝（`pm_remove`）—— **破坏性操作，必须取得一次性授权**（§13.1 / FR-135–138）。
   *
   * **批量 = 一次确认覆盖整批**（用户口径："删除批量只存在会话工具中，平时由右键删除整枝决定"）：
   * 面板只提供右键「删除整枝」（它本身就是递归删整棵子树），
   * "一次删多个枝"属于会话工具的能力，所以这里支持多个目标，但**令牌与授权都按批算一次**。
   *
   * 未带 `confirmToken` 时只返回 `needs-confirm` + preview，**不执行任何动作**。
   */
  async removeBranch(input: {
    nodeIds: string[];
    policy: 'record' | 'code' | 'comment';
    rev?: number;
    confirmToken?: string;
    toolName?: string;
    agent?: unknown;
    callId?: string;
    /** 发起这次删除的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
    /**
     * **面板 AI 修树专用**（0.3.76）：用户点了一次「AI 修树」= 授权整批自动执行。
     *
     * 只由 `aiRepairTree` 传 `true`；工具路径永远不传 ⇒ 功能点删除照旧走审批通道。
     * 传了它仍然会：写审计、打回滚点（快照）、如实回报每条结果。
     */
    panelAuthorized?: boolean;
  }): Promise<RemoveBatchResult> {
    const collected = await this.collectRemoveTargets({
      nodeIds: input.nodeIds,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    if (!collected.ok) {
      return {
        status: 'denied',
        removed: [],
        failures: [],
        ...('code' in collected.result ? { code: String(collected.result.code) } : {}),
        ...('message' in collected.result ? { message: String(collected.result.message) } : {}),
      };
    }
    const targets = collected.nodeIds;
    const { graph, derived } = await this.derive(input.sessionId);
    let workingGraph = graph;

    // 影响范围：逐枝列出（顶层序），批量时前缀汇总数字 —— 用户确认前必须看懂"一共要动多少"
    const perTarget = targets.map((id) => ({
      nodeId: id,
      name: workingGraph.nodes[id]?.name ?? id,
      preview: this.previewRemove(workingGraph, id, input.policy),
    }));
    const preview =
      perTarget.length === 1
        ? (perTarget[0]?.preview ?? '')
        : [`**批量删除 ${perTarget.length} 枝**（一次确认覆盖全部）：`, ...perTarget.map((item) => `- ${item.preview}`)].join(
            '\n',
          );

    if (input.confirmToken === undefined) {
      const confirmToken = this.deps.random.uuid();
      /**
       * 红线登记（FR-159）：**每个目标节点各登记一条，共用同一个令牌**。
       * 于是一次审批覆盖整批，而画布上**每一枝都会标红**（这才是"知道要删哪个"）。
       */
      const now = this.deps.clock.now();
      const origin = this.pendingRemovalOrigin(input.agent);
      for (const id of targets) {
        this.pendingRemovals.set(id, {
          confirmToken,
          policy: input.policy,
          preview: this.previewRemove(workingGraph, id, input.policy),
          origin,
          at: now,
        });
      }
      return { status: 'needs-confirm', removed: [], failures: [], confirmToken, preview, action: 'remove-branch' };
    }

    // 令牌校验：必须是**本插件为这批节点签发的那个**（自造/重放/参数变更一律失效）
    const pending = this.pendingRemovals.get(targets[0] ?? '');
    if (pending === undefined || pending.confirmToken !== input.confirmToken) {
      return {
        status: 'denied',
        removed: [],
        failures: [],
        code: 'E_STALE_CONFIRM_TOKEN',
        message: '确认句柄无效或已过期：请重新发起删除（会重新签发句柄），或改用面板右键确认。',
        hint: '面板路径：侧边栏「项目进度」→ 右键该节点 → 删除整枝',
      };
    }

    /**
     * 准入：**按节点类型分级**（用户口径："动功能点（删除／性质上的修改）属于**危险操作**，任务点没问题"）。
     * 批量时只要有**任一功能点**，整批过一次授权 —— 一次确认覆盖整批，不逐个打扰。
     */
    const featureTargets = targets.filter((id) => workingGraph.nodes[id]?.kind === 'feature');
    const needsApproval = featureTargets.length > 0;
    /**
     * **面板 AI 修树**（0.3.76）：用户点一次按钮 = 授权整批，跳过逐条审批。
     * 工具路径不会传 `panelAuthorized`，所以那条纪律没被放松。
     */
    const authorized =
      needsApproval && input.panelAuthorized !== true
        ? await this.authorize({
            action: 'remove-branch',
            toolName: input.toolName ?? 'pm_remove',
            reason:
              targets.length === 1
                ? `删除功能点「${workingGraph.nodes[targets[0] ?? '']?.name ?? ''}」（policy=${input.policy}）`
                : `批量删除 ${targets.length} 枝（其中 ${featureTargets.length} 个功能点：${featureTargets
                    .slice(0, 3)
                    .map((id) => workingGraph.nodes[id]?.name ?? id)
                    .join('、')}${featureTargets.length > 3 ? ' 等' : ''}）`,
            agent: input.agent,
            callId: input.callId,
          })
        : { ok: true as const };
    if (needsApproval && input.panelAuthorized === true) {
      debugBus.info(
        'confirm',
        `AI 修树自动执行：功能点删除按面板授权放行（${targets.length} 枝，已打回滚点）`,
      );
    }
    // 用户已经表过态（无论通过还是被拒），待确认标记都该撤掉
    for (const id of targets) this.pendingRemovals.delete(id);
    if (!authorized.ok) {
      return {
        status: 'denied',
        removed: [],
        failures: [],
        code: authorized.reason,
        message: authorized.message,
        ...(authorized.hint !== undefined ? { hint: authorized.hint } : {}),
      };
    }

    /**
     * 逐枝独立执行：一枝失败不影响其他枝，失败原因逐条回报（见 {@link RemoveBatchResult}）。
     * 每删一枝都用**最新图**（前一次删除会改变父子关系与墓碑），否则第二枝会撞 CAS。
     */
    const removedIds: string[] = [];
    const failures: Array<{ nodeId: string; name: string; reason: string }> = [];
    let lastRevision: number | undefined;
    for (const id of targets) {
      const fresh = await this.readGraph();
      const name = fresh.nodes[id]?.name ?? id;
      if (fresh.nodes[id] === undefined) {
        // 被上一枝顺带删掉了（理论上 collectRemoveTargets 已排除，这里兜底）——不算失败
        removedIds.push(id);
        continue;
      }
      const applied = await this.persist(
        mutateRemove(
          fresh,
          {
            nodeId: id,
            policy: input.policy,
            by: 'user',
            ...(input.rev !== undefined && targets.length === 1 ? { rev: input.rev } : {}),
          },
          this.mutationContext(),
        ),
      );
      if (applied.status === 'ok') {
        removedIds.push(id);
        lastRevision = applied.revision;
      } else {
        failures.push({
          nodeId: id,
          name,
          reason:
            'message' in applied && typeof applied.message === 'string' ? applied.message : applied.status,
        });
      }
    }

    if (removedIds.length === 0) {
      return {
        status: 'denied',
        removed: [],
        failures,
        code: 'E_REMOVE_FAILED',
        message: `一枝都没删掉：${failures.map((item) => `${item.name}（${item.reason}）`).join('；')}`,
      };
    }
    return {
      status: failures.length > 0 ? 'partial' : 'ok',
      removed: removedIds,
      failures,
      ...(targets.length === 1 && removedIds[0] !== undefined ? { nodeId: removedIds[0] } : {}),
      ...(lastRevision !== undefined ? { revision: lastRevision } : {}),
    };
  }

  /**
   * **单节点删除**（既有调用方与工具的兼容入口）：语义等价于 `removeBranchBatch`，只是把返回值
   * 按 `ApplyResult` 的形状转出来（`status: 'partial'` 对单节点不会出现）。
   */
  async removeBranchSingle(input: {
    nodeId: string;
    policy: 'record' | 'code' | 'comment';
    rev?: number;
    confirmToken?: string;
    toolName?: string;
    agent?: unknown;
    callId?: string;
  }): Promise<ApplyResult> {
    const result = await this.removeBranch({
      nodeIds: [input.nodeId],
      policy: input.policy,
      ...(input.rev !== undefined ? { rev: input.rev } : {}),
      ...(input.confirmToken !== undefined ? { confirmToken: input.confirmToken } : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.callId !== undefined ? { callId: input.callId } : {}),
    });
    if (result.status === 'ok' && result.nodeId !== undefined && result.revision !== undefined) {
      return { status: 'ok', nodeId: result.nodeId, revision: result.revision, autoFixes: [], attempts: result.removed.length };
    }
    if (result.status === 'needs-confirm' && result.confirmToken !== undefined) {
      return {
        status: 'needs-confirm',
        confirmToken: result.confirmToken,
        preview: result.preview ?? '',
        action: result.action ?? 'remove-branch',
      };
    }
    return {
      status: 'denied',
      reason: 'validation',
      code: result.code ?? 'E_REMOVE_FAILED',
      message: result.message ?? '删除未执行',
      ...(result.hint !== undefined ? { hint: result.hint } : {}),
    };
  }

  /** 旧签名（单节点）保留为薄包装：内部一律走 {@link removeBranch}。 */
  async removeOne(input: {
    nodeId: string;
    policy: 'record' | 'code' | 'comment';
    rev?: number;
    confirmToken?: string;
    toolName?: string;
    agent?: unknown;
    callId?: string;
  }): Promise<ApplyResult> {
    return this.removeBranchSingle(input);
  }


  /**
   * 面板内确认后的整枝删除（FR-57 的**面板路径**）。
   *
   * 与 {@link removeBranch}（模型路径）的区别：模型路径必须过 `ctx.approval` 一次性授权，
   * 不可用时**拒绝**（FR-136）；而面板路径的确认人是**当场在场的用户**，
   * 由面板自己的确认框承载（§6.7f 第 2 行），因此不占用审批通道。
   * 模型无法调用本方法：它只挂在 HTTP 路由上，模型只有 `pm_*` 工具。
   *
   * 两阶段：先返回 preview（影响范围），确认后才真正落库。
   */
  async removeBranchFromPanel(input: {
    nodeId: string;
    policy: 'record' | 'code' | 'comment';
    confirm?: boolean;
    rev?: number;
    /** 发起这次删除的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<
    | { status: 'needs-confirm'; preview: string; action: 'remove-branch' }
    | ApplyResult
  > {
    await this.bindForCall(input.sessionId);
    const endOperation = this.enterOperation();
    try {
      const graph = await this.readGraph();
      const node = graph.nodes[input.nodeId];
      if (!node) {
        return {
          status: 'denied',
          reason: 'validation',
          code: 'E_NOT_FOUND',
          message: `节点 ${input.nodeId} 不存在`,
        };
      }
      const preview = this.previewRemove(graph, input.nodeId, input.policy);
      if (input.confirm !== true) {
        return { status: 'needs-confirm', preview, action: 'remove-branch' };
      }
      return await this.removeBranchFromPanelConfirmed(input, graph, node.name);
    } finally {
      endOperation();
    }
  }

  /** 面板确认之后的实际删除（从 `removeBranchFromPanel` 拆出，只为让绑定范围清晰）。 */
  private async removeBranchFromPanelConfirmed(
    input: { nodeId: string; policy: 'record' | 'code' | 'comment'; rev?: number },
    graph: GraphSnapshot,
    nodeName: string,
  ): Promise<ApplyResult> {
    debugBus.info('remove', `面板确认删除整枝「${nodeName}」（policy=${input.policy}）`, {
      nodeId: input.nodeId,
      channel: 'panel',
    });
    const result = mutateRemove(
      graph,
      {
        nodeId: input.nodeId,
        policy: input.policy,
        by: 'user',
        ...(input.rev !== undefined ? { rev: input.rev } : {}),
      },
      this.mutationContext(),
    );
    return this.persist(result);
  }

  /** 预览删除影响范围（FR-64/R10：必须明示覆盖范围与未覆盖项）。 */
  previewRemove(graph: GraphSnapshot, nodeId: string, policy: string): string {
    const index = buildIndex(graph);
    const node = index.byId.get(nodeId);
    if (!node) return '节点不存在';
    const descendants = collectSubtree(index, nodeId);
    const leaves = descendants.filter((id) => (index.childrenOf.get(id) ?? []).length === 0);
    const touched = new Set<string>();
    for (const id of descendants) {
      for (const path of graph.nodes[id]?.refs?.map((r) => r.target) ?? []) touched.add(path);
    }
    return [
      `将删除整枝「${node.name}」`,
      `- 覆盖节点：${descendants.length} 个（其中叶节点 ${leaves.length} 个）`,
      `- 方案：${policy === 'record' ? '仅删枝的记录（可恢复）' : policy === 'code' ? '代码一并删除' : '代码仅注释（保留后期恢复可能）'}`,
      `- 已记录的引用路径：${touched.size} 个`,
      '- 未覆盖项：shell 命令产生的写入、外部进程与其他工具的改动不在回滚/删除范围内',
      '- 本操作不可保证完整恢复，请自行确认',
    ].join('\n');
  }

  /** 设置关注（`pm_focus`，含归一化）。 */
  async setFocus(input: {
    nodeId: string;
    focus: boolean;
    structRev?: number;
    by?: 'user' | 'session';
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    await this.bindForCall(input.sessionId);
    const endOperation = this.enterOperation();
    try {
      const graph = await this.readGraph();
      const result = mutateFocus(
        graph,
        {
          nodeId: input.nodeId,
          focus: input.focus,
          by: input.by ?? 'user',
          ...(input.structRev !== undefined ? { structRev: input.structRev } : {}),
        },
        this.mutationContext(),
      );
      return await this.persist(result);
    } finally {
      endOperation();
    }
  }

  /** 设置门控（暂停/拦停/放行/继续）。 */
  async setGate(input: {
    nodeId: string;
    gate: NodeRecord['gate'];
    structRev?: number;
    by?: 'user' | 'session';
    reason?: string;
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    await this.bindForCall(input.sessionId);
    const endOperation = this.enterOperation();
    try {
      const graph = await this.readGraph();
      const result = mutateGate(
        graph,
        {
          nodeId: input.nodeId,
          gate: input.gate,
          by: input.by ?? 'user',
          ...(input.structRev !== undefined ? { structRev: input.structRev } : {}),
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        this.mutationContext(),
      );
      return await this.persist(result);
    } finally {
      endOperation();
    }
  }

  // ── 暂停 / 拦停 / 继续 / 放行（§9.2 / §9.6.4 / FR-51–54）────────

  /**
   * 暂停（FR-51）：置门控 `paused` + 生成《继续交接文档》+ **自动建立回滚点**。
   *
   * 交接文档的机械部分零 token；模型补写部分（下一步 / 关键决策与坑）由 `src/ai/` 那条
   * 路径提供，缺失即降级标注，**不阻塞暂停**（§9.6.4）。
   */
  async pauseNode(input: {
    nodeId: string;
    reason?: string;
    supplements?: HandoffSupplements;
    by?: 'user' | 'session';
    /** 发起这次暂停的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { handoff?: HandoffDocument; snapshot?: CaptureResult }> {
    return this.gateWithHandoff({ ...input, gate: 'paused' });
  }

  /**
   * 拦停（FR-53，**仅父节点**）：置门控 `held` + 生成《放行交接文档》（多任务）+
   * 为整枝建立回滚点。
   */
  async holdNode(input: {
    nodeId: string;
    reason?: string;
    supplements?: HandoffSupplements;
    by?: 'user' | 'session';
    /** 发起这次拦停的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { handoff?: HandoffDocument; snapshot?: CaptureResult }> {
    return this.gateWithHandoff({ ...input, gate: 'held' });
  }

  private async gateWithHandoff(input: {
    nodeId: string;
    gate: 'paused' | 'held';
    reason?: string;
    supplements?: HandoffSupplements;
    by?: 'user' | 'session';
    /** 发起这次门控的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { handoff?: HandoffDocument; snapshot?: CaptureResult }> {
    // ① 先建回滚点（§9.2b：暂停/拦停必建）——失败不阻塞门控，但必须如实报告
    const capture = await this.captureSnapshot({
      nodeId: input.nodeId,
      reason: input.gate === 'paused' ? 'pause' : 'hold',
      force: true,
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });

    // ② 再写门控
    const gated = await this.setGate({
      nodeId: input.nodeId,
      gate: input.gate,
      by: input.by ?? 'user',
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    if (gated.status !== 'ok') {
      return { ...gated, ...(capture.created ? { snapshot: capture } : {}) };
    }

    // ③ 生成交接文档（机械部分零 token）
    const handoff = await this.writeHandoff({
      nodeId: input.nodeId,
      kind: input.gate === 'paused' ? 'pause' : 'hold',
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.supplements !== undefined ? { supplements: input.supplements } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });

    return {
      ...gated,
      ...(handoff !== undefined ? { handoff } : {}),
      ...(capture.created ? { snapshot: capture } : {}),
    };
  }

  /**
   * 交接文档的**模型补写**（FR-104a 场景⑤、§9.6.4）。
   *
   * 两条纪律写在这里：
   * - **预算前置**：`confirm !== true` 时只回估算，**一次调用都不发**（FR-101）；
   * - **不阻塞**：模型不可用/失败/被拒 → 交接文档照常产出，只在文首标注「模型补写部分已跳过」。
   */
  async estimateHandoffSupplement(input: { nodeId: string; kind: HandoffKind; reason?: string }): Promise<
    | { available: true; estimate: HandoffEstimate; route: string; cache: 'hit' | 'miss'; savedTokens?: number }
    | { available: false; reason: string; hint: string }
  > {
    const route = resolveAiRoute({
      ctx: this.ctx,
      configProvider: this.deps.config.aiProvider,
      configModel: this.deps.config.aiModel,
    });
    if (!route.ok) return { available: false, reason: route.reason, hint: route.hint };
    if (!llmAvailable(this.ctx)) {
      return {
        available: false,
        reason: 'llm-unavailable',
        hint: '宿主没有 llm 服务（ctx.llm 缺失）：交接文档仍会生成，只是不含模型补写。',
      };
    }
    const prepared = await this.prepareHandoffSupplement(input);
    const estimate = estimateHandoffSupplement({
      promptBytes: Buffer.byteLength(prepared.prompt, 'utf8'),
      maxOutputTokens: this.aiMaxOutputTokens(),
    });
    return {
      available: true,
      estimate,
      route: `${route.route.provider} / ${route.route.model}`,
      cache: prepared.cached === undefined ? 'miss' : 'hit',
      ...(prepared.cached !== undefined ? { savedTokens: estimate.totalTokens } : {}),
    };
  }

  /** 组装补写提示词 + 查缓存（估成本与实际调用**共用同一份**提示词，缓存键才可信）。 */
  private async prepareHandoffSupplement(input: {
    nodeId: string;
    kind: HandoffKind;
    reason?: string;
  }): Promise<{
    prompt: string;
    route: AiRoute;
    maxTokens: number;
    cached?: HandoffSupplementText;
  }> {
    const { graph, derived } = await this.derive();
    const index = buildIndex(graph);
    const record = graph.nodes[input.nodeId];
    const view = derived.nodes.get(input.nodeId);
    const unfinished: string[] = [];
    for (const id of [input.nodeId, ...subtreeIds(index, input.nodeId)]) {
      const node = derived.nodes.get(id);
      const nodeRecord = graph.nodes[id];
      if (node === undefined || nodeRecord === undefined) continue;
      if (node.childCount > 0) continue; // 只列任务点（叶）；枝的进展由机械小节交代
      if (node.derivedState === 'done' || node.derivedState === 'removed') continue;
      unfinished.push(`${nodeRecord.name}（进度 ${Math.round(node.progress * 100)}%）`);
    }
    const prompt = buildHandoffPrompt({
      kind: input.kind === 'hold' ? 'hold' : 'pause',
      nodeName: record?.name ?? input.nodeId,
      branchPath: branchPath(index, input.nodeId),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(record?.description !== undefined ? { description: record.description } : {}),
      unfinished,
      doneLeaves: Math.max(0, (view?.leafCount ?? 0) - (view?.unfinishedLeafCount ?? 0)),
      totalLeaves: view?.leafCount ?? 0,
      refs: (record?.refs ?? []).map((ref) => ref.target),
      flags: record?.flags ?? [],
    });
    const maxTokens = this.aiMaxOutputTokens();
    const route = resolveAiRoute({
      ctx: this.ctx,
      configProvider: this.deps.config.aiProvider,
      configModel: this.deps.config.aiModel,
    });
    if (!route.ok) return { prompt, route: { provider: '', model: '', source: 'config' }, maxTokens };
    const key = cacheKey({
      prompt,
      provider: route.route.provider,
      model: route.route.model,
      maxTokens,
      promptVersion: HANDOFF_PROMPT_VERSION,
    });
    const entries = await readAiCache(this.ctx);
    const verdict = decideCache(entries, key, {});
    const cached =
      verdict.kind === 'hit' ? (verdict.entry.tree as HandoffSupplementText | undefined) : undefined;
    return {
      prompt,
      route: route.route,
      maxTokens,
      ...(cached !== undefined && typeof cached.nextSteps === 'string' ? { cached } : {}),
    };
  }

  /** 真正发一次补写调用（含缓存命中与落盘）。失败**不抛**，由调用方决定降级。 */
  private async runHandoffSupplement(input: {
    nodeId: string;
    kind: HandoffKind;
    reason?: string;
    stream?: LlmStreamLike;
  }): Promise<
    | { ok: true; supplements: HandoffSupplementText; fromCache: boolean; tokens: number }
    | { ok: false; message: string }
  > {
    const prepared = await this.prepareHandoffSupplement(input);
    const estimate = estimateHandoffSupplement({
      promptBytes: Buffer.byteLength(prepared.prompt, 'utf8'),
      maxOutputTokens: prepared.maxTokens,
    });
    if (prepared.cached !== undefined) {
      debugBus.info('handoff', '交接补写命中缓存：零 token 复用');
      // 用量账本：复用 = 0 token，但把省下的量记上
      await this.recordAiUsage({
        at: this.deps.clock.now(),
        scenario: 'handoff',
        route: `${prepared.route.provider} / ${prepared.route.model}`,
        outcome: 'reused',
        estimatedTokens: estimate.totalTokens,
        usageSource: 'none',
      });
      return { ok: true, supplements: prepared.cached, fromCache: true, tokens: 0 };
    }
    const called = await callHandoffSupplement({
      route: prepared.route,
      system: HANDOFF_SYSTEM_PROMPT,
      user: prepared.prompt,
      maxTokens: prepared.maxTokens,
      ...(input.stream !== undefined ? { stream: input.stream } : {}),
    });
    // 用量账本：失败也烧了 token（有真实用量就记真实值）
    await this.recordAiUsage({
      at: this.deps.clock.now(),
      scenario: 'handoff',
      route: `${prepared.route.provider} / ${prepared.route.model}`,
      outcome: called.ok ? 'ok' : 'error',
      estimatedTokens: estimate.totalTokens,
      ...(called.usage !== undefined ? { usage: called.usage } : {}),
      usageSource: called.usage !== undefined ? 'provider' : 'estimate',
    });
    if (!called.ok) return { ok: false, message: called.message };
    await writeAiCacheEntry(this.ctx, {
      key: cacheKey({
        prompt: prepared.prompt,
        provider: prepared.route.provider,
        model: prepared.route.model,
        maxTokens: prepared.maxTokens,
        promptVersion: HANDOFF_PROMPT_VERSION,
      }),
      status: 'complete',
      createdAt: this.deps.clock.now(),
      signatures: {},
      tree: called.supplements,
      tokens: estimate.totalTokens,
      route: `${prepared.route.provider} / ${prepared.route.model}`,
      maxTokens: prepared.maxTokens,
    });
    return {
      ok: true,
      supplements: called.supplements,
      fromCache: false,
      tokens: estimate.totalTokens,
    };
  }

  /**
   * 收集某个 actor（会话/子代理）订阅过的节点事实。
   *
   * 口径：只认**绑定记录**里出现的 `actorId` —— "谁订了"是唯一可审计的证据，
   * 不用"猜谁在做这个节点"。
   */
  private collectBoundNodes(
    graph: GraphSnapshot,
    derived: DerivedGraph,
    actorId: string,
  ): BoundNode[] {
    const bound: BoundNode[] = [];
    for (const [nodeId, record] of Object.entries(graph.nodes)) {
      const subscriber = (record.bindings ?? []).find((binding) => binding.actorId === actorId);
      if (subscriber === undefined) continue;
      const view = derived.nodes.get(nodeId);
      if (view === undefined) continue;
      bound.push({
        nodeId,
        name: record.name,
        selfState: record.selfState,
        derivedState: view.derivedState,
        gate: record.gate,
        progress: record.progress,
        // C5：父节点不能写自身状态 → 边界修正必须知道谁是叶节点
        leaf: (derived.index.childrenOf.get(nodeId) ?? []).length === 0,
        // 回合收尾挑候选要用：节点自己声明它负责哪些路径（没 refs 的抽象节点不参与判断）
        ...(record.refs !== undefined ? { refs: record.refs } : {}),
      });
    }
    return bound;
  }

  /**
   * 同步读某个 actor 的绑定事实（提示词 provider 用，**不能 await**）。
   *
   * 数据由 `derive()` 顺手刷新；没刷新过就返回空数组 —— 宁可不显示，也不返回过期结论。
   */
  boundFactsOf(actorId: string | undefined): BoundNode[] {
    if (actorId === undefined) return [];
    return this.boundFacts.get(actorId) ?? [];
  }

  /**
   * 记下"本回合这个会话碰过哪些工作区路径"（进度自动回写 ②的证据来源）。
   *
   * 调用点在 `src/index.ts` 的第二个 `tools/pre-execute` 钩子上：写工具都必须过那道门，
   * 那里已经有 `touchedPathsOf(view.args)`。用工具触碰而不是查 git，是因为 git 分不出
   * "哪次会话碰的"，而这里天然按会话归属。
   */
  noteSessionTouched(actorId: string, paths: readonly string[]): void {
    if (actorId === '' || paths.length === 0) return;
    let set = this.sessionTouched.get(actorId);
    if (set === undefined) {
      set = new Set<string>();
      this.sessionTouched.set(actorId, set);
    }
    for (const path of paths) if (path !== '') set.add(path);
  }

  /**
   * 取出并清空某会话本回合碰过的路径。
   *
   * **必须取走就清**：不清的话下一回合会一直带着上一回合的文件，提醒退化成噪音。
   * 返回 `undefined` 表示"本回合没碰过文件"（而不是空数组），调用方据此直接跳过。
   */
  takeSessionTouched(actorId: string): string[] | undefined {
    const set = this.sessionTouched.get(actorId);
    if (set === undefined) return undefined;
    this.sessionTouched.delete(actorId);
    return set.size === 0 ? undefined : [...set];
  }

  /**
   * 标记"本回合该会话已经汇报过进度"（`pm_report` / `pm_finish` 被调用）。
   *
   * 边界据此**不催**：已经写过的回合再催一次就是打扰，也会让"提醒"这个信号贬值。
   */
  noteSessionReported(actorId: string): void {
    if (actorId === '') return;
    this.sessionReported.add(actorId);
    /**
     * 顺手清掉本回合的触碰记录。
     *
     * 语义上更准确：既然已经汇报过，这批改动就"结账"了，下一回合不该再拿它去催；
     * 而且这样"有没有武装"与"碰过路径"是**同一件事**，不必再单独记一个计数器
     * （少一个状态就少一处会漂移的地方）。
     */
    this.sessionTouched.delete(actorId);
  }

  /**
   * 本回合的**报告候选**与**盲区文件**。
   *
   * 两个关键口径（都是踩过之后才定下来的）：
   * 1. 候选池是**整个项目的节点**，不是"该会话订阅过的节点"。早先取 `boundFacts`
   *    （订阅过的），结果对**从没订阅过**的会话完全失效 —— 而实际干活的人从来不订阅，
   *    于是提醒永远不触发（AIG 那个工作区就是这样冻了 8 小时）。
   * 2. 同时算出**盲区**：改动了、但没有任何节点声明负责这些文件。那说明这段活树上
   *    根本没有落点，该提醒的是"建节点"而不是"更新进度"。
   *
   * 纯查询、不改业务状态；但会**取走**本回合的触碰记录（见 `takeSessionTouched`）。
   */
  reportCandidatesFor(
    actorId: string,
    graph: GraphSnapshot,
    derived: DerivedGraph,
  ): { candidates: ReportCandidate[]; touched: string[]; uncovered: string[] } {
    const touched = this.takeSessionTouched(actorId);
    if (touched === undefined) return { candidates: [], touched: [], uncovered: [] };
    const nodes: CandidateNode[] = [];
    for (const [nodeId, record] of Object.entries(graph.nodes)) {
      const view = derived.nodes.get(nodeId);
      if (view === undefined) continue;
      nodes.push({
        nodeId,
        name: record.name,
        ...(record.refs !== undefined ? { refs: record.refs } : {}),
        done: view.derivedState === 'done' || view.derivedState === 'removed',
      });
    }
    return {
      candidates: pickReportCandidates(touched, nodes),
      touched,
      uncovered: uncoveredPaths(touched, nodes),
    };
  }

  /**
   * 本回合是否已汇报过（读一次即消费，语义是"这一回合的账结掉"）。
   */
  consumeSessionReported(actorId: string): boolean {
    const had = this.sessionReported.has(actorId);
    this.sessionReported.delete(actorId);
    return had;
  }

  /** 用一次派生结果刷新同步快照（actorId → 绑定节点）。 */
  private refreshBoundFacts(graph: GraphSnapshot, derived: DerivedGraph): void {
    const actors = new Set<string>();
    for (const record of Object.values(graph.nodes)) {
      for (const binding of record.bindings ?? []) actors.add(binding.actorId);
    }
    this.boundFacts.clear();
    for (const actorId of actors) this.boundFacts.set(actorId, this.collectBoundNodes(graph, derived, actorId));
  }

  /**
   * **会话边界上的进度修正**（子代理 / 子任务回合 / 会话结束）。
   *
   * 由 `src/index.ts` 挂在 DSH 的 `agent/status`（→idle）与 `agent/disposed` 上调用。
   * 两层都不花 token：① 把该 actor 订阅过的 `pending` 节点推进为 `running`；
   * ② 给仍在进行中的节点投一条**不唤醒**的上下文（`agent.inject`），让模型在下一个
   * 真正需要动脑的时刻把数字补上（FR-114 口径）。
   *
   * 纪律：**绝不覆盖**人写过的进度（只推 `pending + 0`）、不碰已完成/已删除/被门控的节点、
   * 每个节点都写审计（谁在什么时候因为什么把它标成进行中）。
   */
  async sessionBoundary(input: {
    kind: BoundaryKind;
    actorId: string;
    now?: number;
    /**
     * 是否把提醒投进会话（`agent.inject`）。默认 true；`agent/disposed` 时调用方传 false
     * —— agent 都要没了，投进去也没人能看见。
     */
    remind?: boolean;
  }): Promise<BoundaryOutcome> {
    const now = input.now ?? Date.now();
    if (this.deps.config.sessionBoundaryWriteback === false) {
      return { patches: 0, reminded: false, stillRunning: [], runningTotal: 0, skipped: '设置里关掉了边界修正' };
    }
    if (!shouldHandleBoundary({ kind: input.kind, actorId: input.actorId, now, lastSeen: this.boundarySeen })) {
      return { patches: 0, reminded: false, stillRunning: [], runningTotal: 0, skipped: '去抖窗口内' };
    }
    this.boundarySeen.set(input.actorId, now);

    const { graph, derived } = await this.derive();
    const bound = this.collectBoundNodes(graph, derived, input.actorId);
    if (bound.length === 0) {
      return { patches: 0, reminded: false, stillRunning: [], runningTotal: 0, skipped: '该会话没有订阅任何节点' };
    }

    const plan = planBoundaryWriteback({ kind: input.kind, actorId: input.actorId, bound });
    // 只统计**真的落库成功**的写入：被校验拒绝（如 C5/C6）却报"已推进"是假汇报。
    const applied: string[] = [];
    for (const patch of plan.patches) {
      // 走 patchNode：`running` 是正常推进（不需要 force），且不覆盖已有进度
      const result = await this.patchNode({
        nodeId: patch.nodeId,
        patch: { selfState: patch.to },
        by: 'session',
        reason: patch.reason,
      });
      if (result.status === 'ok') {
        applied.push(patch.nodeId);
      } else {
        debugBus.warn(
          'session',
          `边界修正被拒（${patch.nodeId}）：${'code' in result ? result.code : result.status}`,
        );
      }
    }
    if (applied.length > 0) {
      debugBus.info(
        'session',
        `边界修正（${input.kind}）：${applied.length} 个节点 pending → running`,
        { actorId: input.actorId },
      );
    }
    // 审计：边界修正是"谁在什么时候因为什么把一个节点标成进行中"的事实记录。
    // **必须 try/catch**：审计写失败不该把已经落库的推进和提醒一起吞掉（这个 bug 真发生过 ——
    // 早先这里写 `nodeId: ''`，而 schema 是 `min(1)`，于是整个边界回调在写审计时抛掉，
    // 后面的统计与提醒全都没了，表面上却只看到"节点被推成 running 了"）。
    try {
      await this.port.appendAudit({
        attemptId: this.deps.random.uuid(),
        projectId: this.projectId,
        nodeId: null,
        block: 'session-boundary',
        op: {
          kind: input.kind,
          actorId: input.actorId,
          patched: applied,
          stillRunning: plan.stillRunning,
        },
        by: 'session',
        rev: 0,
        ts: this.deps.clock.now(),
      });
    } catch (error) {
      debugBus.warn(
        'session',
        `边界修正的审计写入失败（推进与提醒照常）：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // 提醒：走 `agent.inject`（**不唤醒** driver）—— 这是官方文档里 "添加模型可见上下文"
    // 的那条路：idle 的 agent 会把它挂到下一次 pre-step，因此**不会**在回合边界自动烧 token。
    //
    // 两种提醒，按"有没有证据"分：
    // ① **候选提醒（本回合有文件变动但没回写）**：这是"进度自动回写"的 ①+② ——
    //    证据来自写工具触碰的路径（`sessionTouched`）× 节点自己声明的 `refs`。
    //    它比下面那条"还在进行中"的提醒**有信息量得多**：模型拿到的不是"记得汇报"，
    //    而是"你改的这些文件属于这几个节点"。数字仍然只由模型给（本模块绝不猜数字）。
    // ② **仍在进行提醒**：原有的"该会话订阅的节点还没收尾"。
    /**
     * **已汇报**的回合不催：写过的回合再催一次就是打扰，也会让"提醒"这个信号贬值。
     *
     * 注意顺序：`reportCandidatesFor` 会**取走并清空**本回合触碰记录（有副作用），
     * 所以已汇报时**不要调用它** —— 否则会白白吃掉证据。
     * 汇报时 `noteSessionReported` 已经把触碰记录清掉了，所以这里不查也不会留下旧账。
     */
    const reported = this.consumeSessionReported(input.actorId);
    const probe = reported
      ? { candidates: [] as ReportCandidate[], touched: [] as string[], uncovered: [] as string[] }
      : this.reportCandidatesFor(input.actorId, graph, derived);
    const nudge = probe.candidates.length > 0 ? reportNudgeText(probe.candidates) : undefined;
    /**
     * **盲区提醒**：改了文件，但没有任何节点声明负责它 —— 说明这段活树上没有落点。
     *
     * 与上面的候选提醒是**两件事**：候选是"已有节点该更新了"，盲区是"树上缺节点"。
     * 这条正是用户质疑的落点（"这些是你刚加的，为什么需要我提醒你才行"）：做完一个功能却
     * 没人建节点，本来该由插件自己发现。
     */
    const blindSpot = blindSpotText(probe.uncovered);
    const stillRunningReminder = boundaryReminderText(plan);
    const parts = [nudge, blindSpot, stillRunningReminder].filter((text) => text !== undefined);
    const reminder = parts.length > 0 ? parts.join('\n') : undefined;
    let reminded = false;
    if (
      reminder !== undefined &&
      input.remind !== false &&
      this.deps.config.notifySilent !== true &&
      input.kind !== 'agent-disposed'
    ) {
      reminded = this.injectContext(input.actorId, reminder);
      if (reminded) this.boundaryStats.injected += 1;
    }

    this.boundaryStats.runs += 1;
    this.boundaryStats.patches += applied.length;
    if (reminded) this.boundaryStats.reminders += 1;
    if (nudge !== undefined) {
      this.boundaryStats.reportNudges += 1;
      this.boundaryStats.lastNudgeActorId = input.actorId;
    }
    if (blindSpot !== undefined) {
      this.boundaryStats.blindSpotNudges += 1;
      this.boundaryStats.lastNudgeActorId = input.actorId;
    }
    this.boundaryStats.lastKind = input.kind;
    this.boundaryStats.lastActorId = input.actorId;
    this.boundaryStats.lastAt = this.deps.clock.now();

    return {
      patches: applied.length,
      reminded,
      stillRunning: plan.stillRunning,
      runningTotal: plan.runningTotal,
      ...(reminder !== undefined ? { reminder } : {}),
    };
  }

  /**
   * 是否把"进度纪律"讲给模型听（配置开关的**同步**读法）。
   *
   * 存在的理由：提示词段的 provider 是同步函数，改设置时不可能重新注册段 ——
   * 所以 provider 每次组装都问一遍这个开关，关掉时返回空文本（官方口径：空段不贡献内容）。
   */
  boundaryPromptEnabled(): boolean {
    return this.deps.config.sessionBoundaryPrompt !== false;
  }

  /**
   * 是否开启**自动接续**（FR-162 ② 配置开关的同步读法），**默认关**。
   *
   * 与 `boundaryPromptEnabled` 同款理由：提示词 provider 是同步函数、改设置时不重新注册，
   * 所以每次组装都问一遍这个开关。**它不触发任何动作** —— 没有任何事件回调读它去唤醒会话，
   * 因此"开着"也只会让模型在用户下一次输入时自己接着做（T11：唤醒 = 自动花钱）。
   */
  autoContinueEnabled(): boolean {
    return this.deps.config.autoContinue === true;
  }

  /** 边界修正统计（FR-117 的同一份口径：设置页/诊断页可查）。 */
  boundaryStatsOf(): {
    runs: number;
    patches: number;
    reminders: number;
    injected: number;
    reportNudges: number;
    blindSpotNudges: number;
    lastNudgeActorId: string;
    /**
     * 当前**处于武装状态**的会话数：已经碰过文件、但还没汇报的会话。
     *
     * 为什么这个数值得暴露：它是"机制活着"的**实时证据**。数值 > 0 说明有会话改了文件却
     * 还没回写 —— 下一个回合边界就会催；长期恒为 0 则说明采集没生效（而不是"大家都汇报得很好"）。
     */
    nudgeArmed: number;
    /**
     * **投递失败的累计次数**（0.3.2 新增）：`injectContext` / `deliverNotice` 抛错的次数。
     *
     * 为什么必须暴露：0.3.1 的 P0 是"投一条消息 ⇒ 宿主拒绝 ⇒ 整个回合中断"，而插件诊断里
     * **一条记录都没有**（`inject()` 返回 void，拒绝发生在宿主持久化管线里）。这个计数是
     * 插件**能**掌握的那部分证据 —— 它一旦 > 0，就说明"该送到的提醒没送到"，不必再去
     * 解压会话文件才知道。恒为 0 才是正常。
     */
    deliveryFailures: number;
    lastKind: string;
    lastActorId: string;
    lastAt: string;
    enabled: boolean;
    prompt: boolean;
    promptState: 'pending' | 'registered' | 'unavailable';
    promptRegistered: boolean;
  } {
    return {
      ...this.boundaryStats,
      nudgeArmed: this.sessionTouched.size,
      deliveryFailures: this.deliveryFailures,
      enabled: this.deps.config.sessionBoundaryWriteback !== false,
      prompt: this.deps.config.sessionBoundaryPrompt !== false,
      promptState: this.promptRegistration,
      promptRegistered: this.promptRegistration === 'registered',
    };
  }

  /** 记录提示词层的注册结果（由 `src/index.ts` 在注册成功后/失败后调用）。 */
  notePromptRegistration(state: 'pending' | 'registered' | 'unavailable'): void {
    this.promptRegistration = state;
  }

  /** 读一次用量账本（懒加载：只有真要读/写统计时才碰盘）。 */
  private async ensureAiUsage(): Promise<void> {
    if (this.aiUsageLoaded) return;
    this.aiUsageLoaded = true;
    const loaded = await readAiUsage(this.ctx);
    this.aiUsage = loaded.ledger;
    if (loaded.learnedContextWindow !== undefined) {
      this.learnedContextWindow = loaded.learnedContextWindow;
    }
  }

  /**
   * 记一次插件自身的 AI 调用（并落盘）。
   *
   * 落盘失败**只留诊断、绝不抛出**：调用已经花过钱了，不能因为统计写不进去就丢掉结果。
   */
  private async recordAiUsage(call: AiUsageCall): Promise<void> {
    await this.ensureAiUsage();
    this.aiUsage = recordUsage(this.aiUsage, call);
    await writeAiUsage(this.ctx, this.aiUsage, this.learnedContextWindow);
    debugBus.debug('ai', `用量已记账：${call.outcome} · ${formatUsageLine(usageStatsOf(this.aiUsage))}`);
  }

  /**
   * **从提供方的拒绝里学出模型窗口并记住**（真机踩过：这台宿主对该模型不披露
   * `context.contextWindow`，所以"装不装得下"原本永远判不了）。
   *
   * 学到之后：下一次估算就能提前警告，不必再撞一次墙。
   * 识别只认明确的句式（见 `ai/prompt.ts::learnContextWindow`），
   * 而且**只在学到新值时落盘**（避免每次失败都重写账本）。
   */
  private async learnContextWindowFrom(message: string | undefined): Promise<void> {
    const learned = learnContextWindow(message);
    if (learned === undefined || learned === this.learnedContextWindow) return;
    this.learnedContextWindow = learned;
    await this.ensureAiUsage();
    await writeAiUsage(this.ctx, this.aiUsage, learned);
    debugBus.info(
      'ai',
      `从提供方拒绝里学到模型窗口 ${learned} token —— 之后的估算会据此提前警告超窗`,
    );
  }

  /**
   * 插件自身 AI 调用的 token 统计（设置页 / 诊断 / 工具共用同一份口径）。
   *
   * **只统计插件发起的调用**（建树、交接补写这类）；会话本身的 token 由宿主计量，不在这里。
   */
  async aiUsageStats(): Promise<AiUsageStats> {
    await this.ensureAiUsage();
    return usageStatsOf(this.aiUsage);
  }

  /**
   * 生成并写入一份交接文档（机械部分零 token）。
   *
   * 工作区根不可用时**不写**、并如实返回 undefined —— 不假装生成。
   */
  async writeHandoff(input: {
    nodeId: string;
    kind: HandoffKind;
    reason?: string;
    supplements?: HandoffSupplements;
    maxBytes?: number;
    excludePaths?: readonly string[];
    /** 发起这次写文档的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<HandoffDocument | undefined> {
    await this.bindForCall(input.sessionId);
    const root = this.resolveRoot(input.sessionId).root;
    if (!root) return undefined;
    const { graph, derived } = await this.derive(input.sessionId);
    const index = buildIndex(graph);
    const covered = [input.nodeId, ...subtreeIds(index, input.nodeId)];

    const doc = buildHandoffDocument(graph, derived, {
      kind: input.kind,
      nodeIds: input.kind === 'hold' ? [input.nodeId] : covered,
      rootNodeId: input.nodeId,
      now: new Date(this.deps.clock.now()),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.supplements !== undefined ? { supplements: input.supplements } : {}),
      ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
      ...(input.excludePaths !== undefined ? { excludePaths: input.excludePaths } : {}),
    });

    await writeHandoffFile({ root, relativePath: doc.relativePath, content: doc.markdown });
    await this.port.appendAudit({
      attemptId: this.deps.random.uuid(),
      projectId: this.projectId,
      nodeId: input.nodeId,
      block: 'gate',
      op: {
        handoff: doc.relativePath,
        kind: doc.kind,
        nodes: doc.nodeCount,
        bytes: doc.bytes,
        truncated: doc.truncated,
        supplementsSkipped: doc.supplementsSkipped,
      },
      by: input.kind === 'hold' ? 'user' : 'user',
      rev: 0,
      ts: this.deps.clock.now(),
    });
    return doc;
  }

  /**
   * 继续（FR-52）：解除门控 + 把《继续交接文档》内容作为**上下文注入**返回，
   * 再按参数删除文档。
   *
   * 说明：插件没有直接向会话注入消息的公开接口（§13 没有该能力），
   * 因此"注入"以**工具返回值**的形式交付给模型 —— 这是当前能真正工作的路径，
   * 比假装注入更诚实。
   */
  async resumeNode(input: {
    nodeId: string;
    consumeDoc?: boolean;
    by?: 'user' | 'session';
    /** 发起这次继续的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { handoff?: HandoffDocument; resumed?: boolean }> {
    return this.releaseGate({ ...input, kind: 'pause' });
  }

  /** 放行（FR-54）：解除门控 + 消费《放行交接文档》（多任务）。 */
  async releaseNode(input: {
    nodeId: string;
    consumeDoc?: boolean;
    by?: 'user' | 'session';
    /** 发起这次放行的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { handoff?: HandoffDocument; resumed?: boolean }> {
    return this.releaseGate({ ...input, kind: 'hold' });
  }

  private async releaseGate(input: {
    nodeId: string;
    kind: HandoffKind;
    consumeDoc?: boolean;
    by?: 'user' | 'session';
    /** 发起这次放行的会话（据此把项目绑到**该会话**的工作区）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { handoff?: HandoffDocument; resumed?: boolean }> {
    // 交接文档在**工作区根**下：先按调用会话绑对项目，再用该会话的根去找文档。
    // 此前这里用的是 `workspaceRoot()`（匿名/全局口径），别的会话刚绑过就会找错工作区，
    // 于是"放行了但读不到交接文档"（真机现场）。
    await this.bindForCall(input.sessionId);
    const root = this.resolveRoot(input.sessionId).root;
    const doc = root ? await this.readLatestHandoff(root, input.nodeId, input.kind) : undefined;

    const result = await this.setGate({
      nodeId: input.nodeId,
      gate: null,
      by: input.by ?? 'user',
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    });
    if (result.status !== 'ok') return result;

    const consume = input.consumeDoc !== false;
    if (doc && consume && root) {
      // 消费语义：返回内容供会话续接，然后按参数删除
      try {
        const absolute = `${HANDOFF_DIR}/${doc.fileName}`;
        await deleteWorkspaceFile(root, absolute);
      } catch {
        // 删除失败不影响恢复（文档留着当归档）
      }
    }

    return {
      ...result,
      resumed: true,
      ...(doc !== undefined ? { handoff: doc } : {}),
    };
  }

  /** 读取某节点最近一份指定种类的交接文档。 */
  async readLatestHandoff(
    root: string,
    nodeId: string,
    kind?: HandoffKind,
  ): Promise<HandoffDocument | undefined> {
    const files = await listHandoffFiles(root);
    // 文件名是 `<kind>-<nodeId>-<yyyymmdd-HHmmss>.md`。
    // **不能用 `split('-')`**：node id 本身含连字符（`pm_xxx-<uuid>`），
    // 按连字符切会读不到自己刚写的文档（实测踩过）。
    const parsed = files
      .map((name) => parseHandoffFileName(name))
      .filter((item): item is ParsedHandoffName => item !== undefined)
      .filter((item) => item.nodeId === nodeId)
      .filter((item) => kind === undefined || item.kind === kind);
    // listHandoffFiles 按文件名倒序 → 时间戳字典序 = 时间序，第一份即最新
    const match = parsed[0];
    if (!match) return undefined;
    const relativePath = `${HANDOFF_DIR}/${match.fileName}`;
    const text = await readWorkspaceFile(root, relativePath);
    if (text === undefined) return undefined;
    const document = parseHandoff(text);
    return {
      kind: match.kind,
      fileName: match.fileName,
      relativePath,
      markdown: text,
      bytes: utf8ByteLength(text),
      truncated: /已截断/.test(text),
      supplementsSkipped: document.supplementsSkipped,
      nodeCount: 0,
    };
  }

  /**
   * 分页读取交接文档（`pm_handoff_read`，§13.2：默认 ≤ 32 KB/次）。
   *
   * 200 KB 的文档**绝不**允许一次性进上下文。
   */
  async readHandoffPage(input: {
    nodeId: string;
    kind?: HandoffKind;
    offset?: number;
    limitBytes?: number;
    /** 发起这次读的会话：交接文档在**工作区根**下，必须按该会话的根去找。 */
    sessionId?: string;
  }): Promise<{
    found: boolean;
    fileName?: string;
    text?: string;
    nextOffset?: number | null;
    truncated?: boolean;
    supplementsSkipped?: boolean;
    reason?: string;
  }> {
    await this.bindForCall(input.sessionId);
    const root = input.sessionId !== undefined ? this.resolveRoot(input.sessionId).root : this.workspaceRoot();
    if (!root) return { found: false, reason: '无法确定工作区根目录' };
    const doc = await this.readLatestHandoff(root, input.nodeId, input.kind);
    if (!doc) return { found: false, reason: '该节点没有交接文档' };
    const page = sliceHandoffByBytes(doc.markdown, input.offset ?? 0, input.limitBytes ?? 32 * 1024);
    return {
      found: true,
      fileName: doc.fileName,
      text: page.text,
      nextOffset: page.nextOffset,
      truncated: page.truncated,
      supplementsSkipped: doc.supplementsSkipped,
    };
  }

  /** 设置标记位（回滚过、待确认停止等）。 */
  async setFlags(input: {
    nodeId: string;
    add?: NodeFlag[];
    remove?: NodeFlag[];
    lastRollbackAt?: string;
    by?: 'user' | 'session';
  }): Promise<ApplyResult> {
    const graph = await this.readGraph();
    const result = mutateFlags(
      graph,
      {
        nodeId: input.nodeId,
        by: input.by ?? 'user',
        ...(input.add !== undefined ? { add: input.add } : {}),
        ...(input.remove !== undefined ? { remove: input.remove } : {}),
        ...(input.lastRollbackAt !== undefined ? { lastRollbackAt: input.lastRollbackAt } : {}),
      },
      this.mutationContext(),
    );
    return this.persist(result);
  }

  /** 申请订阅（`pm_watch`）。 */
  async subscribe(input: {
    nodeId: string;
    actor: 'session' | 'subagent' | 'job' | 'user';
    actorId: string;
    intent: 'read' | 'write' | 'exclusive';
    touchedPaths?: string[];
    notify?: 'key' | 'full' | 'none';
    expiresAt?: string;
    /** 发起这次订阅的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<
    ApplyResult & {
      subscriptionId?: string;
      lock?: { kind: 'granted' | 'queued' | 'rejected'; blockedBy: string[]; reason?: string };
    }
  > {
    // 订阅是挂在**某个项目的节点**上的：先绑对项目，否则会在别人的项目里挂订阅
    // （`readGraph()` 读的是"当前项目"，而当前项目可能是别的会话刚绑上的那个）。
    await this.bindForCall(input.sessionId);
    const graph = await this.readGraph();
    const subscriptionId = this.deps.random.uuid();
    const touchedPaths = input.touchedPaths ?? [];
    /**
     * **先取文件锁，再登记订阅**（FR-107）。
     *
     * 排队/被拒时**仍然登记**订阅：`pm_watch_wait` 要能按 `subscriptionId` 等锁，
     * 用户也要在看板上看到"这条订阅在等"。锁状态本身就是返回值的一部分，不藏在日志里。
     */
    const outcome = this.locks.acquire({
      subscriptionId,
      nodeId: input.nodeId,
      intent: input.intent,
      touchedPaths,
      at: this.deps.clock.now(),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      onConflict: this.deps.config.conflictPolicy === 'always-arbitrate' ? 'reject' : 'queue',
    });
    if (outcome.kind === 'rejected' && input.intent === 'exclusive') {
      // 独占被拒时**不登记**订阅：登记了却拿不到锁，只会让人以为"订阅成功了"
      return {
        status: 'denied',
        reason: 'validation',
        code: 'C_EXCLUSIVE',
        message: outcome.reason,
        hint: '等对方释放，或改用 write 并声明互不相交的 touchedPaths',
      } as ApplyResult & { lock?: never };
    }
    const result = mutateSubscribe(
      graph,
      {
        nodeId: input.nodeId,
        by: input.actor,
        actorId: input.actorId,
        subscription: {
          subscriptionId,
          actor: input.actor,
          actorId: input.actorId,
          intent: input.intent,
          notify: input.notify ?? 'key',
          touchedPaths,
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        },
      },
      this.mutationContext(),
    );
    const applied = await this.persist(result);
    if (applied.status !== 'ok') {
      // 登记失败就把刚拿到的锁还回去，别留下没人认领的锁
      this.locks.release(subscriptionId, this.deps.clock.now());
    }
    return {
      ...applied,
      subscriptionId,
      lock: {
        kind: outcome.kind,
        blockedBy: outcome.kind === 'rejected' ? outcome.blockedBy : outcome.kind === 'queued' ? outcome.waitingFor : [],
        ...(outcome.kind === 'rejected' ? { reason: outcome.reason } : {}),
      },
    };
  }

  /** 释放订阅（同时释放它持有的文件锁，并让路给排队者）。 */
  async unsubscribe(input: {
    nodeId: string;
    subscriptionId: string;
    by?: 'session' | 'subagent' | 'job' | 'user';
    actorId?: string;
    /** 发起这次释放的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult & { releasedTo?: string[] }> {
    await this.bindForCall(input.sessionId);
    const graph = await this.readGraph();
    const result = mutateUnsubscribe(
      graph,
      {
        nodeId: input.nodeId,
        subscriptionId: input.subscriptionId,
        by: input.by ?? 'session',
        ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      },
      this.mutationContext(),
    );
    const applied = await this.persist(result);
    const releasedTo = this.locks.release(input.subscriptionId, this.deps.clock.now());
    if (releasedTo.length > 0) {
      debugBus.info('watch', `释放订阅 ${input.subscriptionId}，锁让给 ${releasedTo.join('、')}`, {
        nodeId: input.nodeId,
      });
    }
    return { ...applied, releasedTo };
  }

  /**
   * 请求人工裁决（`pm_watch_arbitrate`，§13.3 / FR-138a）。
   *
   * **子代理不得自行放行**：来源是 `subagent` / `job` 时直接回 `needs-human`，
   * 附一句话冲突说明 + preview，让父会话或面板去裁决 —— 与破坏性操作同一套 fail-closed 纪律。
   */
  async requestArbitration(input: {
    nodeId: string;
    reason: string;
    conflict: unknown;
    by: 'session' | 'subagent' | 'job' | 'user';
    actorId?: string;
    /** 发起这次裁决请求的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<{
    status: 'needs-human' | 'accepted';
    nodeId: string;
    reason: string;
    preview: string;
    hint?: string;
  }> {
    // 审计是按项目记的，先绑对再写（否则"谁请求的裁决"会记到别人项目里）。
    await this.bindForCall(input.sessionId);
    const preview = `${input.reason}\n当前锁冲突：${JSON.stringify(input.conflict)}`;
    await this.port.appendAudit({
      attemptId: this.deps.random.uuid(),
      projectId: this.projectId,
      nodeId: input.nodeId,
      block: 'watch-arbitrate',
      op: { reason: input.reason, by: input.by, conflict: input.conflict },
      by: input.by,
      rev: 0,
      ts: this.deps.clock.now(),
    });
    if (input.by === 'subagent' || input.by === 'job') {
      return {
        status: 'needs-human',
        nodeId: input.nodeId,
        reason: input.reason,
        preview,
        hint: '子代理不得自行裁决锁冲突：请由父会话或面板确认后重试（§13.3/FR-138a）',
      };
    }
    return {
      status: 'accepted',
      nodeId: input.nodeId,
      reason: input.reason,
      preview,
      hint: '已记入审计；可在看板/诊断里看冲突详情，或改用互不相交的 touchedPaths 重试',
    };
  }

  /** 某节点的订阅列表 + 锁状态（`pm_watchers`）。 */
  async watchers(nodeId: string, sessionId?: string): Promise<{
    nodeId: string;
    subscriptions: Array<{
      subscriptionId: string;
      actor: string;
      actorId: string;
      intent: string;
      notify: string;
      touchedPaths: string[];
      claimedAt: string;
      expiresAt?: string;
      holdsLock: boolean;
      blockedBy: string[];
    }>;
    conflicts: ReturnType<FileLockManager['snapshot']>['conflicts'];
  }> {
    const { graph } = await this.derive(sessionId);
    const node = graph.nodes[nodeId];
    const snapshot = this.locks.snapshot();
    const conflicts = snapshot.conflicts.filter((entry) =>
      (node?.bindings ?? []).some((subscription) => subscription.touchedPaths.includes(entry.path)),
    );
    return {
      nodeId,
      subscriptions: (node?.bindings ?? []).map((subscription) => ({
        subscriptionId: subscription.subscriptionId,
        actor: subscription.actor,
        actorId: subscription.actorId,
        intent: subscription.intent,
        notify: subscription.notify,
        touchedPaths: [...subscription.touchedPaths],
        claimedAt: subscription.claimedAt,
        ...(subscription.expiresAt !== undefined ? { expiresAt: subscription.expiresAt } : {}),
        holdsLock: this.locks.isHeldBy(subscription.subscriptionId),
        blockedBy: this.locks.blockedBy(subscription.subscriptionId),
      })),
      conflicts,
    };
  }

  // ── 进度回写会话投影（Q6 / FR-112–118）─────────────────────────

  /**
   * 把关键事件回写到相关会话（FR-112–117）。
   *
   * 投递面用官方 `agent.inbox.append('next-step', …)`：那是"插件把一条 user-role 消息
   * 交给模型在下一个步边界看到"的正式通道（`source.kind = 'plugin'` 标明来源）。
   * **只发给相关会话**：订阅过该节点的会话，或该节点在关注枝上时的本项目会话。
   */
  private async emitNotices(changedNodeIds: readonly string[]): Promise<void> {
    if (this.deps.config.notifySilent === true) return;
    if (this.deps.config.notifyKeyEvents === false) return;
    if (changedNodeIds.length === 0) return;
    const { graph, derived } = await this.derive();
    const focusIds = new Set<string>();
    for (const rootId of focusedRoots(derived.index)) {
      focusIds.add(rootId);
      for (const id of subtreeIds(derived.index, rootId)) focusIds.add(id);
    }
    /**
     * 每条会话"订阅过哪些节点"（FR-115 裁剪的依据）。
     *
     * **这里是按会话建索引**：`subscribedNodeIds` 的含义是"这条会话订阅的节点集合"，
     * 不是"订阅了这个节点的会话集合"。早先把两者写反了，于是 `inSessionScope` 永远判 false、
     * 一条回写都发不出去（e2e 当场抓到，记在这里免得再犯）。
     */
    const subscribedBySession = new Map<string, Set<string>>();
    for (const [id, record] of Object.entries(graph.nodes)) {
      for (const binding of record.bindings ?? []) {
        if (binding.actor !== 'session') continue;
        const known = subscribedBySession.get(binding.actorId) ?? new Set<string>();
        known.add(id);
        subscribedBySession.set(binding.actorId, known);
      }
    }
    // 关注枝是项目级语义：绑定了本项目的会话都算"相关"
    const projectSessions = new Set(subscribedBySession.keys());
    for (const [sessionId, root] of this.sessionRoots) {
      if (this.boundRoot !== undefined && isSameRoot(root, this.boundRoot)) {
        projectSessions.add(sessionId);
      }
    }
    const noNodes = new Set<string>();

    for (const nodeId of changedNodeIds) {
      const node = derived.nodes.get(nodeId);
      const record = graph.nodes[nodeId];
      if (node === undefined || record === undefined) continue;
      const change: NotifyNode = {
        id: node.node.id,
        name: record.name,
        derivedState: node.derivedState,
        progress: node.progress,
        gate: record.gate,
        childCount: node.childCount,
        unfinishedLeafCount: node.unfinishedLeafCount,
        leafCount: node.leafCount,
      };
      // 先算裁剪，再判事件：不在任何会话范围内就**不值得记账**（没打扰任何人）
      const targets = [...projectSessions].filter((sessionId) =>
        inSessionScope(nodeId, {
          subscribedNodeIds: subscribedBySession.get(sessionId) ?? noNodes,
          focusedNodeIds: focusIds,
        }),
      );
      if (targets.length === 0) {
        this.notifyLedger.countSuppressed();
        continue;
      }
      const notice = noticeFor(this.notifyLedger, change);
      if (notice === undefined) continue;
      let delivered = 0;
      for (const sessionId of targets) {
        if (this.deliverNotice(sessionId, notice.text)) delivered += 1;
      }
      // 一条都没真送达（如 agent 查不到）：**不记账**，否则这条变化被永久吃掉，
      // 等会话回来时再也收不到
      if (delivered > 0) {
        this.notifyLedger.commit(nodeId, change);
        for (let index = 0; index < delivered; index += 1) this.notifyLedger.countSent();
      }
    }
  }

  /**
   * 按 id 找活跃 agent（官方注入路优先，其余读法作为回退）。
   *
   * **真机实测教训（第二次踩同一个坑）**：未在插件 `inject` 里声明的服务在 cordis 里是 PENDING 的 ——
   * `ctx.get('agents')` 返回 undefined，属性读回来也不是可用的 agent 注册表。于是
   * "关键事件回写会话"（FR-112）与"边界提醒"**在真实宿主里全都没投出去**：
   * 表面上只是 `notify.sent = 0`（统计里看不出来是失败），调试页也一片安静。
   * 现在 `src/index.ts` 用官方 `ctx.inject(['agents'], …)` 把服务交进来（`attachAgents`），
   * 只有拿不到时才回退到旧读法。
   */
  attachAgents(agents: unknown): void {
    const candidate = agents as { get?: (id: string) => unknown } | undefined;
    if (candidate !== undefined && candidate !== null && typeof candidate.get === 'function') {
      this.agentsService = candidate;
      this.agentsMissingWarned = false;
    }
  }

  private agentFor(id: string):
    | {
        inbox?: { append?: (target: string, message: unknown) => void };
        inject?: (message: unknown) => void;
        /** 官方投递入口（`dsh-agent` 文档：`send(message, target, wakeup)`）。 */
        send?: (message: unknown, target: string, wakeup: boolean) => void;
      }
    | undefined {
    return readRegistry(this.agentsRegistry(), id) as
      | {
          inbox?: { append?: (target: string, message: unknown) => void };
          inject?: (message: unknown) => void;
          send?: (message: unknown, target: string, wakeup: boolean) => void;
        }
      | undefined;
  }

  /**
   * **某个会话的工作区根**（0.3.67）：`sessionRoots` 优先，其次问 agent 自己的 cwd。
   *
   * 为什么需要第二条：`sessionRoots` 只在**这个会话调过 `pm_*` 工具**时才写
   * （见 `noteWorkspaceRoot` 的调用点）。一个整回合都在改代码、没碰过树的长会话
   * —— 恰恰是最需要被看见的那种 —— 在这里是**空的**。
   * agent 对象上的 `session.header.cwd` 由宿主持有，**任何工具调用**都让它存在。
   *
   * 两处都拿不到就返回 `undefined`：调用方据此**不认领**（不许拿"最近绑定"去猜）。
   */
  private sessionWorkspaceRootOf(sessionId: string): string | undefined {
    const known = this.sessionRoots.get(sessionId);
    if (known !== undefined && known !== '') return known;
    try {
      const agent = this.agentFor(sessionId) as unknown as
        | { session?: { header?: { cwd?: unknown } } }
        | undefined;
      const cwd = agent?.session?.header?.cwd;
      return typeof cwd === 'string' && cwd !== '' ? cwd : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * **agents 注册表本身**（服务在不在），与"某个会话在不在"是**两件事** —— 必须分开判。
   *
   * 为什么要拆：真机诊断里出现过这样一条 warn：
   * `回写会话（session-9f2b…）失败：拿不到 agents 服务（…PENDING…）`，而它发生在**加载后 4 分半**、
   * 服务其实好好的 —— 真因是那条订阅属于**上一个宿主进程的会话**，新进程的注册表里按 id 查不到人。
   * 两件事被 `agentFor` 的同一个 `undefined` 合并了，于是消息把"会话已不在"说成了"服务拿不到"。
   * 在"拿本插件当项目自测"的场景里这尤其误导：树上留着历史会话建的订阅，是**正常现象**，
   * 而它会把状态条上的警示角标**长期点亮**（FR-174）—— 一个永远亮着的告警等于没有告警。
   */
  private agentsRegistry(): { get?: (id: string) => unknown } | undefined {
    if (this.agentsService !== undefined) return this.agentsService;
    try {
      const holder = this.ctx as unknown as {
        agents?: { get?: (id: string) => unknown };
        get?: (name: string) => unknown;
        reflect?: { get?: (name: string, strict?: boolean) => unknown };
      };
      const candidate =
        holder.agents ??
        holder.get?.('agents') ??
        holder.reflect?.get?.('agents', false);
      return candidate === undefined || candidate === null
        ? undefined
        : (candidate as { get?: (id: string) => unknown });
    } catch {
      return undefined;
    }
  }

  /**
   * **主动查一个会话现在是不是在跑**（`agent.status === 'running'`）。
   *
   * 为什么不只靠 `agent/status` 事件记账：实测"会话明明在跑、图上却没有 loading" ——
   * 事件可能因 scope 过滤/时序没到我们手里，而**查询是拉取**，不依赖事件送达。
   * 拿不到 agent 或它没有 `status` ⇒ 返回 `undefined`（**不确定**，调用方据此回落到事件记账，
   * 绝不把"查不到"当成"没在跑"）。
   */
  private sessionStatusOf(sessionId: string): 'running' | 'idle' | undefined {
    try {
      const agent = this.agentFor(sessionId) as unknown as { status?: unknown } | undefined;
      const status = agent?.status;
      return status === 'running' || status === 'idle' ? status : undefined;
    } catch {
      return undefined;
    }
  }

  /** agents 服务拿不到时，**只警告一次**（否则每次关键事件都刷一条，反而淹掉别的日志）。 */
  private warnAgentsMissing(where: string): void {
    if (this.agentsMissingWarned) return;
    this.agentsMissingWarned = true;
    debugBus.warn(
      'notify',
      `${where}：拿不到 agents 服务（未声明的服务在 cordis 里是 PENDING 的），本条与后续投递都会失败；` +
        '提示：由 `src/index.ts` 的 ctx.inject([\'agents\']) 注入后即可恢复',
    );
  }

  /**
   * **服务在、但注册表里没有这个会话** ⇒ 记 info，**不是 warn**。
   *
   * 这是**正常现象**：订阅是上一个宿主进程/已结束的会话建的，新进程里按 actorId 查不到活着的 agent。
   * 设计上就该"不送达、不记账、等它回来再试"（FR-112 的既有口径），不该报警告 ——
   * 否则状态条的警示角标会被它长期点亮（见 `agentsRegistry` 的说明）。
   * 按会话去重（有界保留），免得同一个死会话反复刷屏。
   */
  private noteAgentGone(sessionId: string, where: string): void {
    if (this.agentGoneNoted.has(sessionId)) return;
    if (this.agentGoneNoted.size >= 50) this.agentGoneNoted.clear();
    this.agentGoneNoted.add(sessionId);
    debugBus.info(
      'notify',
      `${where}：会话 ${sessionId} 不在活跃注册表里（多半是上一个宿主进程留下的订阅、或已结束的会话）` +
        '⇒ 本条不送达、不记账，等它回来再试',
    );
  }

  /**
   * 投递一条**模型可见的上下文**到某会话（`agent.inject`）。
   *
   * 这是官方文档明确的口径：`inject()` = "queue model-facing context for the next pre-step
   * **without waking the driver**"。对"会话边界上的进度修正"这一点是决定性的：
   * 回合结束时自动唤醒 agent 就会自动花钱（T11 禁止），而不唤醒的上下文会在下一次
   * 真正有用户输入时随首步一起被认领 —— 提醒到了，钱没花。
   */
  injectContext(sessionId: string, text: string): boolean {
    const agent = this.agentFor(sessionId);
    if (agent === undefined) {
      if (this.agentsRegistry() === undefined) this.warnAgentsMissing(`注入上下文（${sessionId}）失败`);
      else this.noteAgentGone(sessionId, '注入上下文');
      return false;
    }
    if (typeof agent.inject !== 'function') {
      // 会话在、但这条通道没有 inject ⇒ 是**形状**问题（第三种情形，不能和服务不可用混说）
      this.warnDeliveryShape(sessionId, agent);
      return false;
    }
    try {
      agent.inject(pmUserMessage(text) as never);
      return true;
    } catch (error) {
      this.deliveryFailures += 1;
      debugBus.warn(
        'session',
        `注入上下文到会话 ${sessionId} 失败（第 ${this.deliveryFailures} 次）：` +
          `${error instanceof Error ? error.message : String(error)}；` +
          '本条提醒没有送达，也不会计入边界统计 —— 若报错里出现 "producer-owned source kind"，' +
          '说明消息来源 kind 被宿主 v4 准入拒绝（见 src/shared/message.ts）',
        { sessionId },
      );
      return false;
    }
  }

  /** 投递到某会话的 inbox；拿不到 agent 就**如实失败**（不假装送达）。 */
  /**
   * 回写到某会话（关键事件，FR-112）。
   *
   * **真机诊断记录（含一次自我纠正）**：
   * ① 一开始 `sent` 一直是 0，我先怀疑 `inbox.append` 这条调用姿势有问题，于是改成
   *    "有 `agent.send(message, target, wakeup)` 就用它（官方文档入口，且能显式 `wakeup=false`），
   *    `inbox` 只作回退"；顺手修掉一个真实隐患：`append.call(agent?.inbox, …)` **两次读 `agent.inbox`**，
   *    若它是 getter（每次返回新包装），`this` 就不是同一个对象。
   * ② **但真机随后证明主因不是它**：重新用 `pm_watch` 登记订阅后，在**未加载本次修改**的宿主上
   *    就成功投出了（`notify.sent=1`，我自己的上下文里收到 `[pm] … done 100%`）。
   *    真正的原因是"订阅是上一个宿主进程建的" —— 新进程里按 actorId 查不到活着的 agent，
   *    于是投递被正确判为"没送达"（不记账、等会话回来再试，这条设计是对的）。
   * 结论：`send` 优先保留（文档入口 + wakeup 语义明确），但**不要再把它说成"修好了回写"**；
   * 回写之前不通，是因为订阅与新进程的时序，不是因为 `inbox.append` 坏了。
   */
  private deliverNotice(sessionId: string, text: string): boolean {
    const agent = this.agentFor(sessionId);
    if (agent === undefined) {
      // 分两件事：服务拿不到（真降级 → warn）/ 会话不在注册表里（正常 → info）
      if (this.agentsRegistry() === undefined) this.warnAgentsMissing(`回写会话（${sessionId}）失败`);
      else this.noteAgentGone(sessionId, '回写会话');
      return false;
    }
    try {
      // 消息**在 try 内**构造：`pmUserMessage` 会在来源 kind 非法时同步抛出（见 shared/message.ts），
      // 那也属于"这条没送到"，必须记进同一个失败计数，而不是漏出去。
      const message = pmUserMessage(text);
      if (typeof agent.send === 'function') {
        // 官方入口：target 用文档里的 'next-step'，wakeup=false（不唤醒 agent ⇒ 不产生 token）
        agent.send(message, 'next-step', false);
        return true;
      }
      // 回退：直接写 inbox。**一次抓取**（见上面 ① 的坑）
      const inbox = agent.inbox;
      const append = inbox?.append;
      if (typeof append === 'function') {
        append.call(inbox, 'next-step', message);
        return true;
      }
      this.warnDeliveryShape(sessionId, agent);
      return false;
    } catch (error) {
      this.deliveryFailures += 1;
      debugBus.warn(
        'notify',
        `回写会话 ${sessionId} 失败（第 ${this.deliveryFailures} 次）：` +
          `${error instanceof Error ? error.message : String(error)}`,
        { sessionId },
      );
      return false;
    }
  }

  /** 投递通道形状不对时只警告一次（把"找到了什么"写出来，便于下一次真机定位）。 */
  private warnDeliveryShape(sessionId: string, agent: { inbox?: unknown; inject?: unknown }): void {
    if (this.deliveryShapeWarned) return;
    this.deliveryShapeWarned = true;
    debugBus.warn(
      'notify',
      `回写通道不可用（${sessionId}）：agent 上既没有 send 也没有 inbox.append` +
        `（inbox=${agent.inbox === undefined ? 'undefined' : typeof agent.inbox}、inject=${typeof agent.inject}）`,
    );
  }

  /** 回写统计（FR-117：设置页可查看）。 */
  notifyStats(): { sent: number; suppressed: number; tracked: number; enabled: boolean } {
    return {
      ...this.notifyLedger.stats(),
      enabled: this.deps.config.notifySilent !== true && this.deps.config.notifyKeyEvents !== false,
    };
  }

  /** 全部锁冲突与等待队列（`pm_watch_conflicts`）。 */  watchConflicts(): ReturnType<FileLockManager['snapshot']> {
    this.expireSubscriptions();
    return this.locks.snapshot();
  }

  /**
   * 释放已过期的订阅与锁（FR-108：不留僵尸锁）。
   *
   * 订阅记录里的 `expiresAt` 到期就**同时**释放锁并写审计 —— 只放锁不记审计，
   * 事后没人知道"这把锁为什么没了"。
   */
  private expireSubscriptions(): string[] {
    const now = this.deps.clock.now();
    const expired = this.locks.sweepExpired(now);
    if (expired.length === 0) return expired;
    for (const subscriptionId of expired) {
      debugBus.info('watch', `订阅 ${subscriptionId} 已过期，自动释放其文件锁`, {});
    }
    void this.port.appendAudit({
      attemptId: this.deps.random.uuid(),
      projectId: this.projectId,
      nodeId: null,
      block: 'watch-expire',
      op: { released: expired, at: now },
      by: 'session',
      rev: 0,
      ts: now,
    });
    return expired;
  }

  /**
   * 释放某节点**及其整枝**上所有订阅的文件锁（回滚 FR-109 / 暂停拦停的挂起）。
   *
   * 为什么要按整枝算：锁是按 `nodeId` 挂的，但"回滚一个节点"要停的是**整枝**的写入
   * （子孙的订阅同样在写这棵子树的文件）。只按单节点释放会漏掉它们，留下僵尸锁。
   *
   * @returns 被释放的订阅 id（订阅记录本身由各自的生命周期释放）
   */
  async releaseLocksInBranch(nodeId: string): Promise<string[]> {
    const { graph } = await this.derive();
    const index = buildIndex(graph);
    const branchIds = new Set<string>([nodeId, ...collectBranch(index, nodeId)]);
    const now = this.deps.clock.now();
    const released: string[] = [];
    for (const held of this.locks.snapshot().holds) {
      if (!branchIds.has(held.nodeId)) continue;
      released.push(held.subscriptionId);
      this.locks.release(held.subscriptionId, now);
    }
    if (released.length > 0) {
      debugBus.info('watch', `整枝锁已释放（${released.length} 个订阅）：${released.join('、')}`, {
        nodeId,
      });
    }
    return released;
  }

  /**
   * 等待让路（`pm_watch_wait`，FR-129：截止时间语义）。
   *
   * 用轮询而不是 Promise 队列：锁的释放可能来自**另一个进程/另一个工具的调用**，
   * 这里没有可供注入回调的单一入口；轮询间隔 200ms、上限由调用方给（默认 30s）。
   */
  async watchWait(input: {
    subscriptionId: string;
    timeoutMs?: number;
  }): Promise<{ status: 'granted' | 'timeout' | 'unknown'; waitedMs: number; blockedBy: string[] }> {
    const timeoutMs = clampTimeout(input.timeoutMs, 30_000, 600_000, 'timeoutMs');
    const started = Date.now();
    for (;;) {
      this.expireSubscriptions();
      if (this.locks.isHeldBy(input.subscriptionId)) {
        return { status: 'granted', waitedMs: Date.now() - started, blockedBy: [] };
      }
      const blockedBy = this.locks.blockedBy(input.subscriptionId);
      const known =
        blockedBy.length > 0 ||
        this.locks.snapshot().holds.some((hold) => hold.subscriptionId === input.subscriptionId);
      if (blockedBy.length === 0 && !known) {
        // 既没持锁、也不在队列里：这个 subscriptionId 不是等待者（可能早就被拒或释放了）
        return { status: 'unknown', waitedMs: Date.now() - started, blockedBy: [] };
      }
      if (Date.now() - started >= timeoutMs) {
        return { status: 'timeout', waitedMs: Date.now() - started, blockedBy };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  // ── 快照操作（工具与菜单共用）───────────────────────────────────

  /**
   * 打回滚点（`pm_snapshot` / 菜单「打回滚点」）。
   *
   * 手动打点与暂停/拦停一样是**显式请求**，因此 `force: true`（绕过节流与无变化判定）。
   */
  async captureSnapshot(input: {
    nodeId: string;
    reason?: SnapshotReason;
    force?: boolean;
    /** 发起这次建点的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<CaptureResult & { nodeId: string }> {
    // 先按调用会话把项目绑对，再取快照管理器：`snapshotManager()` 是按**当前工作区根**
    // 建/取的，绑错就会把回滚点建到别的工作区去（真机现场：解析到的根是别的会话刚绑上的那个）。
    await this.bindForCall(input.sessionId);
    const manager = this.snapshotManager();
    if (!manager) {
      return {
        created: false,
        reason: '无法确定工作区根目录（缺少会话上下文），已拒绝建点而不是假装成功',
        nodeId: input.nodeId,
      };
    }
    const { graph, derived } = await this.derive(input.sessionId);
    const branch = buildIndex(graph);
    const ids = [input.nodeId, ...collectBranch(branch, input.nodeId)];
    const node = derived.nodes.get(input.nodeId);
    const result = await manager.capture({
      graph,
      nodeIds: ids,
      reason: input.reason ?? 'manual',
      force: input.force ?? true,
      coversUnfinishedNode:
        node === undefined || (node.derivedState !== 'done' && node.derivedState !== 'removed'),
    });
    return { ...result, nodeId: input.nodeId };
  }

  /**
   * 每个节点有几个可用回滚点（看板用；菜单据此决定「回滚」显不显示）。
   *
   * 一次读全量快照记录再按 `nodeIds` 归并 —— 比"每个节点查一次"少 n-1 次存储读。
   */
  async rollbackPointCounts(nodeIds: readonly string[]): Promise<Record<string, number>> {
    const manager = this.snapshotManager();
    const out: Record<string, number> = {};
    if (!manager) return out;
    const wanted = new Set(nodeIds);
    const rows = await this.port.listSnapshots(this.projectId);
    for (const row of rows) {
      for (const id of row.nodeIds) {
        if (!wanted.has(id)) continue;
        out[id] = (out[id] ?? 0) + 1;
      }
    }
    return out;
  }

  /**
   * 列出未清的 checkpoint（诊断用）。
   *
   * 多记录操作（整枝回滚/批量删除…）没有事务（§7.1），靠 checkpoint + 幂等重放收敛；
   * 因此"还留着 `running` 的 checkpoint"= **有一个多记录操作没走完**。
   * 这条信息出现在 `/pm/debug` 里，用户与后来的人都能看见"上次是不是半途断了"。
   */
  async listCheckpoints(): Promise<
    Array<{ checkpointId: string; kind: string; status: string; doneSteps: number; totalSteps: number; startedAt: string }>
  > {
    const rows = await this.port.listCheckpoints(this.projectId);
    return rows.map((row) => ({
      checkpointId: row.checkpointId,
      kind: row.kind,
      status: row.status,
      doneSteps: row.doneSteps.length,
      totalSteps: row.totalSteps,
      startedAt: row.startedAt,
    }));
  }

  /**
   * 运行期套用新配置（设置页改动 → 立即生效，FR-80/81/81a/81b/82/87/88）。
   *
   * **只覆盖传进来的字段**：设置页是"改一项存一项"的补丁语义，没传的字段必须保持原样
   * （否则一次保存会把其它字段悄悄重置成默认值）。
   *
   * 影响面如实说明：快照档位/冲突策略等**每次用到时都读配置**，所以立刻生效；
   * 已经在跑的扫描/建树不会被打断（下一次扫描才用新 glob）。
   */
  applyConfig(patch: Partial<ProjectServiceConfig>): void {
    const before = { ...this.deps.config };
    this.deps.config = { ...this.deps.config, ...patch };
    // 工作区根变了要丢掉快照管理器（档位可能因此改变）—— 这里只处理档位本身
    if (patch.snapshotMode !== undefined && patch.snapshotMode !== before.snapshotMode) {
      this.snapshotDecision = undefined;
    }
    debugBus.info('settings', '配置已更新', {
      changed: Object.keys(patch),
    });
  }

  /**
   * 当前生效的配置（设置页读回用）。
   *
   * **必须把排除项的默认值补齐**：宿主没配过这个字段时（`cordis.patch.yml` 里没写、
   * 单测直接传对象），真实生效的是内置默认值而不是 `undefined`。设置页显示 `undefined`
   * 会让人以为"这项没配"，而实际上建树的排除项用的是内置默认。
   */
  effectiveConfig(): ProjectServiceConfig {
    const c = this.deps.config;
    return {
      ...c,
      scanExclude: c.scanExclude ?? DEFAULT_SCAN_OPTIONS.exclude,
    };
  }

  /** 列出某节点的可用回滚点（`pm_snapshots`）。 */  async listSnapshots(
    nodeId: string,
    sessionId?: string,
  ): Promise<
    Array<{ snapshotId: string; reason: string; createdAt: string; mode: string; sizeBytes: number }>
  > {
    // 面板带上会话 id 时，先把项目绑到"你正在看的那个工作区"，否则会读到上一个操作根的快照
    const resolution = this.resolveRoot(sessionId);
    if (resolution.root !== undefined) {
      this.notePendingRoot(resolution, sessionId);
      await this.bindProjectToRoot(resolution.root, sessionId);
    }
    const manager = this.snapshotManager();
    if (!manager) return [];
    const rows = await manager.list(nodeId);
    return rows.map((r) => ({
      snapshotId: r.snapshotId,
      reason: r.reason,
      createdAt: r.createdAt,
      mode: r.mode,
      sizeBytes: r.sizeBytes,
    }));
  }

  /**
   * 回滚（`pm_rollback`）——**破坏性操作，必须取得一次性授权**（§13.1 / FR-64/136）。
   *
   * 未带 `confirmToken` 时只返回 `needs-confirm` + 影响范围，**不执行任何动作**。
   */
  async rollback(input: {
    nodeId: string;
    snapshotId?: string;
    scope: RollbackScope;
    confirmToken?: string;
    confirmShared?: boolean;
    toolName?: string;
    agent?: unknown;
    callId?: string;
    /** 发起这次回滚的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    // 同 `captureSnapshot`：管理器与快照索引都按工作区根走，绑错会回滚别人的工作区。
    await this.bindForCall(input.sessionId);
    const manager = this.snapshotManager();
    if (!manager) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NO_WORKSPACE',
        message: '无法确定工作区根目录，回滚不可用（不做半截回滚）',
        hint: '在有会话上下文的工具调用中重试',
      };
    }
    const { graph } = await this.derive();
    const node = graph.nodes[input.nodeId];
    if (!node) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NOT_FOUND',
        message: `节点 ${input.nodeId} 不存在`,
      };
    }

    const available = await manager.list(input.nodeId);
    const chosen = input.snapshotId
      ? available.find((s) => s.snapshotId === input.snapshotId)
      : available[available.length - 1];
    const preview = [
      `将回滚「${node.name}」到 ${chosen ? `${chosen.createdAt}（${chosen.reason}）` : '最近一个回滚点'}`,
      `- 可用回滚点：${available.length} 个`,
      `- 回滚范围：${input.scope === 'both' ? '代码 + 节点状态' : input.scope === 'code' ? '仅代码' : '仅节点状态'}`,
      '- 覆盖范围：仅节点已记录的路径与工作区 diff',
      // git 档如实交代未跟踪文件的覆盖情况（它们是**被覆盖**的，别让用户以为漏了）
      ...(chosen !== undefined && chosen.auxPaths.length > 0
        ? [
            `- 含 ${chosen.auxPaths.length} 个未跟踪文件（已随树对象一并记录，无需另行补丁）`,
          ]
        : []),
      '- 未覆盖项：shell 命令产生的写入、外部进程、其他工具与用户手动改动',
      '- 回滚前会先建 `pre-rollback` 快照，可「撤销这次回滚」',
      '- 本操作不可保证完整恢复，请自行确认',
    ].join('\n');

    if (input.confirmToken === undefined) {
      return {
        status: 'needs-confirm',
        confirmToken: this.deps.random.uuid(),
        preview,
        action: 'rollback',
      };
    }

    const authorized = await this.authorize({
      action: 'rollback',
      toolName: input.toolName ?? 'pm_rollback',
      reason: `回滚「${node.name}」（scope=${input.scope}）`,
      agent: input.agent,
      callId: input.callId,
    });
    if (!authorized.ok) {
      return {
        status: 'denied',
        reason: authorized.reason,
        code: authorized.reason,
        message: authorized.message,
        hint: authorized.hint,
      };
    }

    // C9：回滚期间锁定该子树，拒绝并发写入
    // FR-109：回滚一个节点必须**停掉整枝的全部订阅**（不止主订阅）——
    // 它们的文件锁在回滚期间只会挡路，回滚后再按需重新申请。
    const releasedSubscriptions = await this.releaseLocksInBranch(input.nodeId);
    this.lockSubtree(input.nodeId);
    try {
      const result = await manager.rollback({
        graph,
        nodeId: input.nodeId,
        ...(input.snapshotId !== undefined ? { snapshotId: input.snapshotId } : {}),
        scope: input.scope,
        confirmShared: input.confirmShared === true,
      });

      if (!result.ok) {
        return {
          status: 'denied',
          reason: result.sharedBlocked.length > 0 ? 'validation' : 'unavailable',
          code: result.sharedBlocked.length > 0 ? 'C_SHARED' : 'E_ROLLBACK',
          message: result.reason,
          ...(result.sharedBlocked.length > 0
            ? { hint: `以下文件被多个节点写过，确认后带 confirmShared=true 重试：${result.sharedBlocked.join('、')}` }
            : {}),
        };
      }

      // 节点状态回到快照点记录的状态（FR-67），并打 rolledBack 标记（§9.2b）
      // **注意 `restore: true`**：还原要能写回快照点的任意状态（含 done→pending），
      // 而且此时子树正被回滚锁保护 —— 不放这个标记，还原会被 C6/C9 拒掉、静默失败
      // （实测踩过：文件回来了、节点状态原地不动，看起来像"回滚只做了一半"）。
      const snapshot = chosen;
      if (snapshot && input.scope !== 'code') {
        const recorded = snapshot.nodeState[input.nodeId];
        if (recorded) {
          await this.patchNode({
            nodeId: input.nodeId,
            patch: {
              selfState: recorded.selfState as SelfState,
              progress: recorded.progress,
              gate: recorded.gate,
            },
            force: true,
            restore: true,
            by: 'user',
            reason: `回滚到 ${snapshot.snapshotId}`,
          });
        }
      }
      await this.setFlags({
        nodeId: input.nodeId,
        add: ['rolledBack'],
        lastRollbackAt: this.deps.clock.now(),
        by: 'user',
      });

      // 回滚留痕（FR-68）
      await this.port.appendAudit({
        attemptId: this.deps.random.uuid(),
        projectId: this.projectId,
        nodeId: input.nodeId,
        block: 'rollback',
        op: {
          scope: input.scope,
          snapshotId: snapshot?.snapshotId ?? null,
          restoredFiles: result.restoredFiles,
          deletedFiles: result.deletedFiles,
          preRollbackSnapshotId: result.preRollbackSnapshotId ?? null,
        },
        by: 'user',
        rev: 0,
        ts: this.deps.clock.now(),
      });

      return {
        status: 'ok',
        nodeId: input.nodeId,
        revision: 0,
        autoFixes: [],
        attempts: 1,
      };
    } finally {
      this.unlockSubtree(input.nodeId);
    }
  }

  /**
   * **面板路径**的回滚 / 整枝回滚（FR-51b / FR-53b，§6.7f 第 2 行）。
   *
   * 确认人是**面板前的当场用户**，所以确认由面板自己的确认框承载（与删除整枝同一条规矩）；
   * 模型走的 `rollback()` 那条路必须过 `ctx.approval` 且 fail-closed，两者不共用入口。
   *
   * **整枝回滚是多记录操作，而存储没有跨记录事务**（§7.1 known limitations）：
   * 因此先写一条 `checkpoint`（目标快照 + 覆盖节点 + 已完成步骤），逐条应用，成功后删掉 checkpoint。
   * 中途崩溃再点一次 = 重放，不会产生新的副作用（幂等）。
   */
  async panelRollback(input: {
    nodeId: string;
    /** true = 整枝回滚（该节点及其全部子孙）。 */
    branch?: boolean;
    snapshotId?: string;
    scope: RollbackScope;
    confirmShared?: boolean;
    confirm?: boolean;
    /** 面板当前会话 id：据此把项目绑到"你正在看的那个工作区"。 */
    sessionId?: string;
  }): Promise<
    | { status: 'needs-confirm'; preview: string; action: 'rollback' | 'branch-rollback' }
    | ApplyResult
    | { status: 'ok'; nodeId: string; revision: number; restoredFiles: string[]; deletedFiles: string[]; resetNodes: number; preRollbackSnapshotId?: string }
  > {
    const branchRollback = input.branch === true;
    const action = branchRollback ? 'branch-rollback' : 'rollback';
    const resolution = this.resolveRoot(input.sessionId);
    if (resolution.root !== undefined) {
      this.notePendingRoot(resolution, input.sessionId);
      await this.bindProjectToRoot(resolution.root, input.sessionId);
    }
    const manager = this.snapshotManager();
    if (!manager) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NO_WORKSPACE',
        message: '无法确定工作区根目录，回滚不可用（不做半截回滚）',
        hint: '先在工作区里打开会话或让工具调用上报 cwd',
      };
    }
    const { graph, derived } = await this.derive();
    const branch = buildIndex(graph);
    const record = graph.nodes[input.nodeId];
    const node = derived.nodes.get(input.nodeId);
    if (!node || !record) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NOT_FOUND',
        message: `节点 ${input.nodeId} 不存在`,
      };
    }

    const available = await manager.list(input.nodeId);
    if (available.length === 0) {
      // FR：无可用回滚点时不显示「回滚」；真被调到也如实说清，不假装成功
      return {
        status: 'denied',
        reason: 'unavailable',
        code: 'E_NO_SNAPSHOT',
        message: `「${record.name}」还没有回滚点`,
        hint: '先「打回滚点」，或让该节点执行/暂停一次（暂停与拦停会自动建点）',
      };
    }
    const chosen = input.snapshotId
      ? available.find((s) => s.snapshotId === input.snapshotId)
      : available[available.length - 1];
    if (!chosen) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NOT_FOUND',
        message: `回滚点 ${input.snapshotId ?? ''} 不属于该节点`,
      };
    }

    const ids = branchRollback
      ? [input.nodeId, ...collectBranch(branch, input.nodeId)]
      : [input.nodeId];
    const touched = new Set<string>();
    for (const id of ids) {
      for (const ref of graph.nodes[id]?.refs ?? []) touched.add(ref.target);
    }
    const scopeLabel =
      input.scope === 'both' ? '代码 + 节点状态' : input.scope === 'code' ? '仅代码' : '仅节点状态';
    const preview = [
      branchRollback
        ? `将**整枝回滚**「${record.name}」到 ${chosen.createdAt}（${chosen.reason}）`
        : `将回滚「${record.name}」到 ${chosen.createdAt}（${chosen.reason}）`,
      `- 覆盖节点：${ids.length} 个${branchRollback ? '（含全部子孙）' : ''}`,
      `- 已记录的引用路径：${touched.size} 个`,
      `- 回滚范围：${scopeLabel}`,
      `- 共享文件（多节点写过）：${chosen.sharedPaths.length > 0 ? chosen.sharedPaths.join('、') : '无'}`,
      '- 覆盖范围：仅节点已记录的路径与工作区 diff',
      '- 未覆盖项：shell 命令产生的写入、外部进程、其他工具与用户手动改动',
      '- 回滚前会先建 `pre-rollback` 快照，可「撤销这次回滚」',
      '- 本操作不可保证完整恢复，请自行确认',
    ].join('\n');

    if (input.confirm !== true) {
      return { status: 'needs-confirm', preview, action };
    }

    debugBus.info('rollback', `${action}（面板确认）：「${record.name}」→ ${chosen.snapshotId}`, {
      nodeId: input.nodeId,
      nodes: ids.length,
      channel: 'panel',
    });

    const checkpointId = this.deps.random.uuid();
    const now = this.deps.clock.now();
    await this.port.putCheckpoint({
      checkpointId,
      projectId: this.projectId,
      kind: 'branch-rollback',
      doneSteps: [],
      totalSteps: 1,
      payload: {
        nodeId: input.nodeId,
        nodeIds: ids,
        snapshotId: chosen.snapshotId,
        scope: input.scope,
      },
      status: 'running',
      startedAt: now,
      updatedAt: now,
    });

    this.lockSubtree(input.nodeId);
    try {
      const result = await manager.rollback({
        graph,
        nodeId: input.nodeId,
        nodeIds: ids,
        snapshotId: chosen.snapshotId,
        scope: input.scope,
        confirmShared: input.confirmShared === true,
      });

      if (!result.ok) {
        await this.port.deleteCheckpoint(checkpointId);
        return {
          status: 'denied',
          reason: result.sharedBlocked.length > 0 ? 'validation' : 'unavailable',
          code: result.sharedBlocked.length > 0 ? 'C_SHARED' : 'E_ROLLBACK',
          message: result.reason,
          ...(result.sharedBlocked.length > 0
            ? {
                hint: `以下文件被多个节点写过，确认后带“同时还原共享文件”重试：${result.sharedBlocked.join('、')}`,
              }
            : {}),
        };
      }

      // 节点状态：**覆盖范围内**每个在快照里记过状态的节点都回到那一刻（FR-67）
      if (input.scope !== 'code') {
        for (const id of ids) {
          const recorded = chosen.nodeState[id];
          if (!recorded) continue;
          await this.patchNode({
            nodeId: id,
            patch: {
              selfState: recorded.selfState as SelfState,
              progress: recorded.progress,
              gate: recorded.gate,
            },
            force: true,
            // 还原 ≠ 状态迁移：要能写回快照点的任意状态，且不被回滚锁挡住自己
            restore: true,
            by: 'user',
            reason: `回滚到 ${chosen.snapshotId}`,
          });
        }
      }
      for (const id of ids) {
        await this.setFlags({
          nodeId: id,
          add: ['rolledBack'],
          lastRollbackAt: this.deps.clock.now(),
          by: 'user',
        });
      }

      await this.port.appendAudit({
        attemptId: this.deps.random.uuid(),
        projectId: this.projectId,
        nodeId: input.nodeId,
        block: branchRollback ? 'branch-rollback' : 'rollback',
        op: {
          scope: input.scope,
          snapshotId: chosen.snapshotId,
          nodeIds: ids,
          restoredFiles: result.restoredFiles,
          deletedFiles: result.deletedFiles,
          preRollbackSnapshotId: result.preRollbackSnapshotId ?? null,
          channel: 'panel',
        },
        by: 'user',
        rev: 0,
        ts: this.deps.clock.now(),
      });

      await this.port.deleteCheckpoint(checkpointId);
      return {
        status: 'ok',
        nodeId: input.nodeId,
        revision: 0,
        restoredFiles: result.restoredFiles,
        deletedFiles: result.deletedFiles,
        resetNodes: result.resetNodes,
        ...(result.preRollbackSnapshotId !== undefined
          ? { preRollbackSnapshotId: result.preRollbackSnapshotId }
          : {}),
      };
    } finally {
      this.unlockSubtree(input.nodeId);
    }
  }

  /** 撤销上一次回滚（`pm_rollback_undo`）。 */
  async undoRollback(input: {
    nodeId: string;
    confirmToken?: string;
    toolName?: string;
    agent?: unknown;
    callId?: string;
    /** 发起这次撤销的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    await this.bindForCall(input.sessionId);
    const manager = this.snapshotManager();
    if (!manager) {
      return {
        status: 'denied',
        reason: 'validation',
        code: 'E_NO_WORKSPACE',
        message: '无法确定工作区根目录，撤销回滚不可用',
      };
    }
    if (input.confirmToken === undefined) {
      return {
        status: 'needs-confirm',
        confirmToken: this.deps.random.uuid(),
        preview: '将用 `pre-rollback` 快照撤销上一次回滚（恢复回滚前的现场）。',
        action: 'rollback-undo',
      };
    }
    const authorized = await this.authorize({
      action: 'rollback-undo',
      toolName: input.toolName ?? 'pm_rollback_undo',
      reason: '撤销上一次回滚',
      agent: input.agent,
      callId: input.callId,
    });
    if (!authorized.ok) {
      return {
        status: 'denied',
        reason: authorized.reason,
        code: authorized.reason,
        message: authorized.message,
        hint: authorized.hint,
      };
    }
    const { graph } = await this.derive();
    const result = await manager.undoRollback({ graph, nodeId: input.nodeId });
    if (!result.ok) {
      return {
        status: 'denied',
        reason: 'unavailable',
        code: 'E_UNDO',
        message: result.reason,
      };
    }
    return { status: 'ok', nodeId: input.nodeId, revision: 0, autoFixes: [], attempts: 1 };
  }

  /** 快照可达性自检（FR-89b）。 */
  async checkSnapshotReachability(sessionId?: string): Promise<{
    available: boolean;
    total?: number;
    orphaned?: Array<{ snapshotId: string; ref: string; reason: string }>;
    reason?: string;
  }> {
    // 索引是按工作区根找的：先按调用会话绑对，再去查（否则自检的是别人的工作区）。
    await this.bindForCall(sessionId);
    const manager = this.snapshotManager();
    if (!manager) return { available: false, reason: '无法确定工作区根目录' };
    const result = await manager.checkReachability();
    return { available: true, total: result.total, orphaned: result.orphaned };
  }

  // ── 读视图 ────────────────────────────────────────────────────

  /**
   * 派生图（UI 与工具共用同一口径）。
   *
   * @param sessionId 发起这次读的会话。带上它才能把项目绑到**该会话**的工作区；
   *                  不带则走"已绑定/匿名"语义（面板轮询那条路）。
   */
  async derive(sessionId?: string): Promise<{ graph: GraphSnapshot; derived: DerivedGraph }> {
    // 多工作区：读之前先把项目绑到"这次调用自己的根"（绑过就只剩一次字符串比较）
    await this.bindForCall(sessionId);
    const graph = await this.readGraph();
    const derived = deriveGraph(graph);
    // 顺手刷新"绑定事实"的同步快照：提示词 provider 是同步函数，只能读内存。
    // 放在这里而不是别处的原因：**所有**读写路径最终都会经过 derive（面板轮询、工具调用、边界修正）。
    this.refreshBoundFacts(graph, derived);
    return { graph, derived };
  }

  /**
   * 看板快照（面板一次拉全，避免多次往返）。
   *
   * @param sessionId 面板当前会话 id。带上它才能**精确**报告/解析工作区根
   *                  （见 `adapter/workspace-root.ts` 的解析顺序）。
   * @param root **面板要看哪个工作区**（0.3.2 新增，可选）。
   *
   * ## 为什么必须有 `root`
   *
   * 面板以前只带 `sessionId`，而客户端读它的方式是
   * `useSessions(state => state.current)` —— 该标准源的快照是 `SessionListState`，
   * **没有 `current` 字段** ⇒ 请求里什么都没带 ⇒ 这里解析出 `source: 'bound'`
   * （"沿用当前项目已绑定的工作区根"，也就是**最后一个动过树的那个工作区**）。
   * 实测对照：同一个时刻 `GET /pm/board` 给出 `E:\WxObj\COP`（77 节点），
   * 而 `GET /pm/board?sessionId=<本会话>` 给出 `E:\thirty\dsh-project-progress` —— 这就是"时灵时不灵"。
   *
   * 现在面板用 DSH 自己的工作区列表算出路径并**显式声明**，宿主按它绑定项目。
   *
   * ## 安全性：只认**存在**的目录
   *
   * 路径来自浏览器（同源 HTTP，与既有 `sessionId` 同等信任级别），但仍然不拿它乱建项目：
   * - 用 `normalizeRootPath` 归一（与项目侧 `isSameRoot` 同一口径，避免同一工作区两种写法各建一个项目）；
   * - `existsSync` 不通过就**照常返回当前绑定**（不报错、不新建）—— 面板不应因为一个过期路径而空白。
   */
  async board(sessionId?: string, root?: string): Promise<BoardSnapshot> {
    /**
     * 面板显式声明的工作区**优先**：它比任何"猜"都准（用户就在看这块）。
     * 拿不到/不合法就退回原路径（按会话解析 → 已绑定），行为与修复前一致。
     */
    const demanded = typeof root === 'string' && root.trim() !== '' ? normalizeRootPath(root) : undefined;
    const scoped = demanded !== undefined && existsSync(demanded);
    if (scoped) {
      /**
       * **记下"面板当前在看这里"**，让**整条读链路**（含内部的 `derive(sessionId)`）都用它。
       *
       * 不这么做就会出现 0.3.5 之前那个真机缺陷：这里按 root 绑好了项目，
       * 紧接着 `derive(sessionId)` 里的 `resolveRoot(sessionId)` 又按"该会话工具调用的 cwd"
       * 把项目拨回会话自己那个工作区 —— 于是切了工作区还是同一棵树（探针实测：
       * `root=e:/WxObj/COP → 节点=4`，而 COP 实际 83 个节点）。
       */
      this.panelScopeRoot = {
        root: demanded,
        ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
        at: Date.now(),
      };
    } else {
      /**
       * **不带 `root`（或路径不存在）⇒ 清掉作用域，回到原有语义**。
       *
       * 这条是 e2e 逼出来的真问题：面板的作用域如果一直留着，那么**旧客户端**
       * （或不带 scope 的任何读）就会被上一次的作用域劫持 —— 它想按"会话自己的 cwd"读，
       * 却拿到面板最后看过的那个工作区。取消声明就等于取消作用域，这是唯一不会串的语义。
       */
      this.panelScopeRoot = undefined;
    }
    /**
     * **把"面板在看这个工作区"作为瞬时上下文包住整个读取**（0.3.13）。
     *
     * 为什么要包住整段而不只是解析那一行：`derive()` 内部还会经
     * `bindForCall → resolveRoot` 再解析一次根，上下文必须活着穿过去，
     * 否则刚绑好的面板工作区会被**会话自己的 cwd** 拨回去
     * （"切了工作区还是同一棵树"就是这个成因）。
     *
     * ⚠️ **用 `withPanelReadContext` 而不是 `withPanelScope`**（0.3.27）：
     * 后者只设置字段，于是面板读取的 `await` 期间**同一会话的工具调用也能读到它**
     * —— 写入会被绑到面板在看的工作区。前者额外把 `panelReadDepth` 置位，
     * 而 `resolveRoot` 只在深度 > 0 时才认面板作用域 ⇒ 工具路径看不到。
     */
    return await this.withPanelReadContext(
      scoped
        ? { root: demanded, ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}), at: Date.now() }
        : this.panelScopeRoot,
      async () => {
        const resolution = scoped
          ? {
              root: demanded,
              source: 'panel-scope' as const,
              detail: '由面板显式声明的工作区路径（看板作用域）',
            }
          : this.resolveRoot(sessionId);
        if (resolution.root !== undefined) {
          // 面板正在看这个会话/这个工作区 → 它就是"当前意图"，与工具调用报告同级（后写者赢）
          this.notePendingRoot(resolution, sessionId);
          await this.bindProjectToRoot(resolution.root, sessionId);
        }
        // 会话 id 必须**传下去**：`derive()` 内部也会做绑定，不带会话时它按匿名兜底，
        // 会把刚绑好的项目拨到别的会话最后用过的那个（实测：面板带 id 读回来的还是别人的树）。
        const { graph, derived } = await this.derive(sessionId);
        const focusRoots = focusedRoots(derived.index);
        // 墓碑（已删除节点）不进看板：删除是 tombstone 记录（留作回滚/审计），
        // 但画布上再显示出来会让用户以为删除没生效（§9.1 墓碑不变量 T-c）
        const liveNodes = [...derived.nodes.values()].filter((d) => d.derivedState !== 'removed');
        const views = liveNodes
          .map((d) => this.toView(derived, d.node.id))
          .filter((v): v is NodeView => v !== undefined);

        return await this.assembleBoard({
          sessionId,
          graph,
          derived,
          views,
          liveNodes,
          focusRoots,
          resolution,
        });
      },
    );
  }

  /** 看板快照的组装（拆出来是为了让 `board()` 的主体只剩"作用域 + 绑定 + 组装"三段）。 */
  private async assembleBoard(input: {
    sessionId?: string;
    graph: GraphSnapshot;
    derived: DerivedGraph;
    views: NodeView[];
    liveNodes: Array<{ node: { id: string; name: string; focus: boolean }; derivedState: string }>;
    focusRoots: string[];
    /** 本次读取所用的工作区根解析（如实回报给面板，用于"宿主解析"那一行）。 */
    resolution: WorkspaceRootResolution;
  }): Promise<BoardSnapshot> {
    const { graph, derived, views, liveNodes, focusRoots, sessionId, resolution } = input;
    const conflicts = await this.port.listConflicts(this.projectId, 'pending');
    const snapshotDecision = resolveSnapshotMode(
      this.deps.config.snapshotMode,
      this.deps.capabilities,
    );
    const doc = await this.checkDocumentFile(graph);
    const meta = await this.port.getMeta(this.projectId);
    /**
     * 实时记账（跨项目的全局值）与本项目节点集合。
     *
     * `busySessions` 是**跨项目**记账：某个会话在别的工作区写节点时也会进 `activeNodeIds`。
     * 不过滤的话，**别的项目里正在写的节点会跑到本项目流程图上"转圈"** ——
     * 真机实测：我在 `E:\thirty` 写下节点后，`e:/CSP/PEIS/PEIS` 的看板 `activeNodeIds`
     * 里出现了**同一个 nodeId**（那棵树里根本没有这个节点）。
     */
    const liveLiveness = await this.busySessionAndActiveNodes();
    const ownNodeIds = new Set(liveNodes.map((d) => d.node.id));
    /**
     * **这个工作区里正在跑哪些会话**（0.3.67，用户："会话在跑，图上却什么都没有"）。
     *
     * `busySessionIds` 是**跨项目全局**的：同一台宿主里别的窗口/工作区在跑也会进来
     * （真机：我在 `E:\thirty` 写节点时，PEIS 的看板里也有我）。所以"有没有人在这个工作区
     * 里干活"必须按**每个会话自己的工作区根**过滤，不能拿全局清单冒充。
     *
     * 根从两处取：`sessionRoots`（这个会话调过 `pm_*` 时记下的 cwd）优先；
     * 其次问 agent 自己的 `session.header.cwd`（任何工具调用都有它，覆盖面更广）。
     * **两处都拿不到 ⇒ 不计入**（宁可不报，也不替它认领一个工作区）。
     */
    const busyHere = liveLiveness.busySessionIds.filter((id) => {
      const root = this.sessionWorkspaceRootOf(id);
      return root !== undefined && resolution.root !== undefined && isSameRoot(root, resolution.root);
    });
    /**
     * **文件活动 → 节点**（0.3.68）。
     *
     * 只在"本工作区有会话在跑"时才采集/采信：没人在跑的时候改文件，是**人**在改，
     * 不该让节点转圈（那也是谎称"有会话在动它"）。
     *
     * 窗口内的改动文件按 `refs` 映射到节点（纯函数 `domain/refs-activity.ts`），
     * 命中的节点就是"**代码正在被改**"—— 这是比"会话在忙"强得多的证据。
     */
    this.ensureActivityPolling(resolution.root, busyHere.length > 0);
    const hotFiles = this.hotFilePaths();
    const hotNodeIds = busyHere.length > 0 ? hotNodeIdsOf(views, hotFiles.map((f) => f.path)) : [];
    /**
     * **有多少改动文件不归任何节点**（0.3.68，给用户一句能照做的提示）。
     *
     * 用户现场：会话在改 `pkgbuild.rs`，而树里**没有**任何节点覆盖这个文件 ⇒
     * 按 refs 映射当然一个都不亮。这不是 bug，是"树该补了"——把它说出来，
     * 比沉默或乱点亮都有用。
     */
    const uncoveredFiles =
      busyHere.length > 0
        ? hotFiles
            .filter(
              (file) =>
                !views.some((view) => (view.refs ?? []).some((ref) => refCoversPath(ref, file.path))),
            )
            .map((file) => file.path)
            .sort()
        : [];
    const activity =
      busyHere.length > 0 && hotFiles.length > 0
        ? {
            files: hotFiles.length,
            at: new Date(Math.max(...hotFiles.map((f) => f.at))).toISOString(),
            uncovered: uncoveredFiles.length,
            /**
             * **未归属的改动文件**（0.3.69）：面板据此开一个"为这些文件新建节点"的入口。
             * 上限 50 —— 再多就不是"补一个节点"能解决的事了，列表也只是噪声。
             */
            uncoveredPaths: uncoveredFiles.slice(0, 50),
          }
        : null;

    return {
      projectId: this.projectId,
      projectName: graph.projectName,
      nodes: views,
      overall: derived.overall,
      focused: statsForRoots(derived, focusRoots),
      focusedRootIds: focusRoots,
      unfinished: unfinishedLeaves(derived).map((d) => this.toView(derived, d.node.id)).filter(
        (v): v is NodeView => v !== undefined,
      ),
      conflicts: conflicts.map((c) => ({
        conflictId: c.conflictId,
        nodeId: c.nodeId,
        code: c.code,
        message: c.message,
      })),
      scanBand: liveNodes
        .filter((d) => (derived.index.childrenOf.get(d.node.id) ?? []).length === 0)
        .map((d) => ({
          nodeId: d.node.id,
          name: d.node.name,
          derivedState: d.derivedState,
          isFocus: d.node.focus,
        })),
      degradation: this.deps.capabilities.degradations,
      // FR-174：宿主自己的错误/告警也要能被看见（钩子抛错、事件异常、降级路线……）
      alerts: alertsOf(debugBus),
      snapshot: snapshotDecision,
      /**
       * 正在真干活的会话 + **它们这轮真的动过的节点**（两者同源，见
       * `busySessionAndActiveNodes`）。客户端据此决定谁转圈。
       *
       * ⚠️ **节点列表必须与本项目的节点求交**（0.3.29 真机对照实验抓到）：`busySessions`
       * 是**跨项目的全局记账** —— 某个会话在别的工作区写节点时，它同样进 `activeNodeIds`。
       * 不筛的话，**别的项目里正在写的节点会跑到本项目流程图上"转圈"**。
       * 真机实测：我在 `E:\thirty` 写下节点后，`e:/CSP/PEIS/PEIS` 的看板 `activeNodeIds`
       * 里出现了**同一个 nodeId**（那棵树里根本没有这个节点）。
       */
      busySessionIds: liveLiveness.busySessionIds,
      /**
       * **只属于本工作区**的忙会话（0.3.67）：看板据此显示"有会话正在这个工作区里跑"。
       * 与 `busySessionIds` 的区别是**作用域**，不是口径 —— 后者是跨项目的全局记账。
       */
      busySessionIdsHere: busyHere,
      /**
       * **代码正在被改的节点**（0.3.68）：窗口内被改动/新增的文件落在它的 `refs` 里。
       * 只在"本工作区有会话在跑"时非空（人自己改文件不算"会话在动它"）。
       */
      hotNodeIds,
      /** 窗口内改动文件的摘要（给角标用）；没有就是 `null`（不编 0）。 */
      activity,
      activeNodeIds: liveLiveness.activeNodeIds.filter((id) => ownNodeIds.has(id)),
      lastTurnNodeIds: liveLiveness.lastTurnNodeIds.filter((id) => ownNodeIds.has(id)),
      // 每个节点有几个可用回滚点：菜单要**同步**决定「回滚 / 整枝回滚」显不显示
      // （FR：没有回滚点时不显示，而不是画一个点了没反应的项）
      rollbackPoints: await this.rollbackPointCounts(liveNodes.map((d) => d.node.id)),
      // AI 发起的待确认删除：画布据此把那枝标红（"知道要删哪个"）。
      // 这里**不做超时清理** —— 红线的生命周期跟着 ask 走，由用户交互或节点消失决定（见 removeBranch）。
      pendingRemovals: [...this.pendingRemovals].flatMap(([nodeId, entry]) => {
        if (graph.nodes[nodeId] === undefined) {
          // 节点已经没了（人从面板删了 / 别的路径删了）：记录留着没意义，顺手清掉
          this.pendingRemovals.delete(nodeId);
          return [];
        }
        return [{
          nodeId,
          name: graph.nodes[nodeId].name,
          policy: entry.policy,
          preview: entry.preview,
          origin: entry.origin,
          at: entry.at,
        }];
      }),
      confirmChannel: this.confirm?.describeChannel() ?? '确认路由未装配',
      // FR-167：正在跑的建树进度（没在跑就是 null，面板据此隐藏那一行）
      aiRun: this.aiRunProgress !== null && this.aiRunProjectId === this.projectId ? this.aiRunProgress : null,
      /**
       * **正在生成**的事实来源（0.3.64）：从扫描到收尾，整段都为 true。
       * 只对这一轮建的那个项目为 true —— 别的项目不替它认这件事（同 `aiRun` 的口径）。
       */
      aiBuildRunning: this.aiBuildRunning && this.aiBuildProjectId === this.projectId,
      /** 异步建树的结果（0.3.70）：只对这一轮建的那个项目可见。 */
      aiLastBuild:
        this.aiLastBuild !== null && this.aiLastBuild.projectId === this.projectId
          ? this.aiLastBuild
          : null,
      document: {
        path: this.deps.config.documentPath,
        exists: doc.exists,
        legal: doc.check?.ok ?? false,
        violations: (doc.check?.violations ?? []).map(
          (v) => `${v.rule}: ${v.message}（${v.hint}）`,
        ),
      },
      dataFormat: meta?.dataFormat ?? DATA_FORMAT,
      // 外部改动面包屑（R4/R6）：文档被外部工具改了、或 .pm/ 被动过
      externalChange: this.externalChange ?? null,
      workspaceRoot: {
        value: resolution.root ?? null,
        source: resolution.source,
        detail: resolution.detail,
      },
      // 读看板即视为需要外部改动感知 → 在这里惰性启动监听
      watchTargets: this.watchTargets(),
    };
  }

  /**
   * 单节点视图。
   *
   * @param sessionId 发起这次读的会话。**读路径也必须带上它** —— 不带就走"匿名/已绑定"
   *   语义，于是别的会话（另一个工作区）刚绑过项目时，这里会去**别人的项目**里找节点，
   *   返回 `not-found`（真机现场：本会话能写进自己的项目，却读不到刚写的那个节点）。
   */
  async nodeView(nodeId: string, sessionId?: string): Promise<NodeView | undefined> {
    const { derived } = await this.derive(sessionId);
    return this.toView(derived, nodeId);
  }

  private toView(derived: DerivedGraph, nodeId: string): NodeView | undefined {
    const d = derived.nodes.get(nodeId);
    if (!d) return undefined;
    const view: NodeView = {
      id: d.node.id,
      name: d.node.name,
      parentId: d.node.parentId,
      kind: d.node.kind,
      selfState: d.node.selfState,
      derivedState: d.derivedState,
      progress: d.progress,
      weight: d.weight,
      focus: d.node.focus,
      gate: d.node.gate,
      flags: d.node.flags ?? [],
      autoCreated: d.node.autoCreated === true,
      childCount: d.childCount,
      leafCount: d.leafCount,
      unfinishedLeafCount: d.unfinishedLeafCount,
      blockedBy: (d.node.dependsOn ?? []).filter((id) => {
        const dep = derived.nodes.get(id);
        return dep !== undefined && dep.derivedState !== 'done' && dep.derivedState !== 'removed';
      }),
      revision: d.node.revision,
      updatedAt: d.node.updatedAt,
      updatedBy: d.node.updatedBy,
      addedMidway: (d.node.flags ?? []).includes('addedMidway'),
      subscriptionCount: (d.node.bindings ?? []).length,
      // FR-110：数量之外还要**风险等级**与"有几条在等锁"，
      // 否则用户看到"2 个订阅"也不知道该不该担心（只读两条 vs 独占两条是两回事）
      ...subscriptionRiskOf(d.node.bindings ?? [], this.locks),
      branchPath: branchPath(derived.index, nodeId),
    };
    if (d.node.description !== undefined) view.description = d.node.description;
    /**
     * **未完成时"还差什么"**（0.3.2）：与 `description`（任务简述）分开暴露。
     * 不暴露出去的话，这个字段就只是"存进去了但谁也看不见"—— 等于没做。
     */
    if (d.node.note !== undefined) view.note = d.node.note;
    if (d.node.noteUpdatedAt !== undefined) view.noteUpdatedAt = d.node.noteUpdatedAt;
    if (d.node.refs !== undefined) view.refs = d.node.refs;
    // FR-158 ③：疑似遗留（本轮建树没再提到）。**照常计入统计**，只是可被看板标出来让用户决定去留。
    if (d.node.stale === true) view.stale = true;
    // 优先级（1 最高）：只服务"未完成的先做哪个"，不参与完成度
    if (d.node.priority !== undefined) view.priority = d.node.priority;
    if (d.node.prioritySource !== undefined) view.prioritySource = d.node.prioritySource;
    /** 待审查（FR-164）：画布要显示审查图标、取任务时它压过关注。 */
    if (d.node.needsReview === true) view.needsReview = true;
    // 完成后仍有遗留 ⇒ 界面要示警（黄底 + 感叹号），所以必须暴露出去
    if (d.node.hasFollowUp === true) view.hasFollowUp = true;
    // 「跳到处理它的那个会话」要有据可依：把最后写入它的会话带出去
    if (d.node.lastSessionId !== undefined) view.lastSessionId = d.node.lastSessionId;
    if (d.node.weightSource !== undefined) view.weightSource = d.node.weightSource;
    if (d.node.weightDetail !== undefined) view.weightDetail = d.node.weightDetail;
    return view;
  }

  /**
   * 树形返回（`pm_tree`）：按父子关系嵌套，返回极简字段（FR-74）。
   *
   * @param options.sessionId 发起这次读的会话（理由同 {@link nodeView}：读路径也要按会话解析）。
   */
  async tree(options: {
    rootId?: string;
    depth?: number;
    detail?: boolean;
    limit?: number;
    sessionId?: string;
  }): Promise<{ nodes: unknown[]; truncated: boolean; totalNodes: number }> {
    const { graph, derived } = await this.derive(options.sessionId);
    const index = derived.index;
    const roots = options.rootId ? [options.rootId] : graph.rootIds;
    const maxDepth = options.depth ?? Number.POSITIVE_INFINITY;
    const limit = options.limit ?? 50;
    const flat: NodeView[] = [];
    let truncated = false;

    const walk = (id: string, depth: number): void => {
      if (flat.length >= limit) {
        truncated = true;
        return;
      }
      const view = this.toView(derived, id);
      if (view) flat.push(view);
      if (depth >= maxDepth) return;
      for (const childId of index.childrenOf.get(id) ?? []) walk(childId, depth + 1);
    };
    for (const rootId of roots) walk(rootId, 1);

    return { nodes: flat, truncated, totalNodes: derived.nodes.size };
  }

  // ── 文档 ─────────────────────────────────────────────────────

  /**
   * FR-161 判据的输入：**只看结构**的节点投影（`id / name / parentId / focus / refs`）。
   *
   * 为什么另开一个方法而不是用 `board()`：写入类工具**每次调用**都要判一次
   * （`tools/pre-execute` 里），而 `board()` 会顺带算回滚点数量、文档合法性、未完成扫描带、
   * 待确认删除……那些与"这条改动会不会影响别的任务线"毫无关系，白花时间。
   * 这里只取判据真正要的五个字段，墓碑（已删除）不进。
   */
  async reviewIndexOf(): Promise<
    Array<{
      id: string;
      name: string;
      parentId: string | null;
      focus: boolean;
      kind: string;
      description?: string;
      progress: number;
      refs: string[];
    }>
  > {
    const { derived } = await this.derive();
    return [...derived.nodes.values()]
      .filter((entry) => entry.derivedState !== 'removed')
      .map((entry) => ({
        id: entry.node.id,
        name: entry.node.name,
        parentId: entry.node.parentId ?? null,
        focus: entry.node.focus === true,
        // 判据（重复枝合并、审查对象判定）要这几项：都从事实源直接取，不做推断
        kind: entry.node.kind,
        ...(entry.node.description !== undefined ? { description: entry.node.description } : {}),
        progress: entry.node.progress ?? 0,
        refs: (entry.node.refs ?? []).map((ref) => ref.target),
      }));
  }

  /**
   * 文件系统服务。
   *
   * 走 `serviceOf` 而不是直接写 `ctx.fs`：属性访问依赖模块增补被加载，
   * 且无法在测试替身下注入；两条路都试更稳（判定见 `adapter/capabilities.ts`）。
   */
  private fileSystem(): {
    resolve(path: string, opts?: { cwd?: string }): Promise<unknown>;
    readText(target: unknown): Promise<string>;
    writeText(target: unknown, content: string): Promise<unknown>;
  } {
    const fs = serviceOf<{
      resolve(path: string, opts?: { cwd?: string }): Promise<unknown>;
      readText(target: unknown): Promise<string>;
      writeText(target: unknown, content: string): Promise<unknown>;
    }>(this.ctx, 'fs');
    if (!fs) throw new Error('文件系统服务不可用（ctx.fs / ctx.get("fs") 均未解析到）');
    return fs;
  }

  /** 文档合法性检查（FR-02/04）。 */
  async checkDocumentFile(
    graph?: GraphSnapshot,
    sessionId?: string,
  ): Promise<{ exists: boolean; check?: DocCheckResult; markdown?: string }> {
    // 文档路径按工作区根解析，而图来自"当前项目" —— 两者都必须先按**调用会话**绑对。
    if (graph === undefined) await this.bindForCall(sessionId);
    const snapshot = graph ?? (await this.readGraph());
    try {
      const root = sessionId !== undefined ? this.resolveRoot(sessionId).root : this.workspaceRoot();
      const fs = this.fileSystem();
      const target = await fs.resolve(this.deps.config.documentPath, {
        ...(root !== undefined ? { cwd: root } : {}),
      });
      const text = await fs.readText(target);
      const known = new Set(Object.values(snapshot.nodes).map((n) => n.name));
      return { exists: true, check: checkDocument(text, known), markdown: text };
    } catch {
      return { exists: false };
    }
  }

  /** 投影文档内容（不写盘）。 */
  async renderDocument(): Promise<{ markdown: string; overflow: boolean; fingerprint: string }> {
    const graph = await this.readGraph();
    const projection = projectDocument(graph);
    return {
      markdown: projection.markdown,
      overflow: projection.overflow,
      fingerprint: projectionFingerprint(graph),
    };
  }

  /**
   * 把投影写入 `project-manager.md`（经 `ctx.fs` 版本守卫，FR-127）。
   *
   * 结构未变（指纹一致）时**短路不写**，避免无意义写盘与文件监听抖动。
   */
  async projectDocumentToDisk(sessionId?: string): Promise<{
    written: boolean;
    reason: string;
    path: string;
  }> {
    // 写盘是"写"：先按调用会话把项目绑对，再读图/解析根（否则会把投影写进别人的工作区）。
    await this.bindForCall(sessionId);
    const rendered = await this.renderDocument();
    if (rendered.overflow) {
      return {
        written: false,
        reason: '投影超过行数上限，已拒绝写入（避免静默截断）',
        path: this.deps.config.documentPath,
      };
    }
    const meta = await this.port.getMeta(this.projectId);
    if (meta?.projectionFingerprint === rendered.fingerprint) {
      return { written: false, reason: '结构未变化，跳过写入', path: this.deps.config.documentPath };
    }

    const root = this.workspaceRoot();
    try {
      const fs = this.fileSystem();
      const target = await fs.resolve(this.deps.config.documentPath, {
        ...(root !== undefined ? { cwd: root } : {}),
      });
      await fs.writeText(target, rendered.markdown);
    } catch (error) {
      return {
        written: false,
        reason: `写入失败：${error instanceof Error ? error.message : String(error)}`,
        path: this.deps.config.documentPath,
      };
    }

    if (meta) {
      await this.port.putMeta({
        ...meta,
        projectionFingerprint: rendered.fingerprint,
        updatedAt: this.deps.clock.now(),
      });
    }
    return { written: true, reason: '已投影', path: this.deps.config.documentPath };
  }

  // ── 确认 ─────────────────────────────────────────────────────

  /** 取得一次性授权（fail-closed，FR-136）。 */
  async authorize(input: {
    action: Parameters<ConfirmRouter['authorize']>[0]['action'];
    toolName: string;
    reason: string;
    agent?: unknown;
    callId?: string;
  }): Promise<{ ok: true } | { ok: false; reason: string; message: string; hint: string }> {
    /**
     * **完全权限 ⇒ 免审核**（FR-163，用户口径："完全权限是能删除且不审核的"）。
     *
     * 为什么必须在这里也判一次：`tools/pre-execute` 那道门只管"这次工具调用要不要弹窗"，
     * 而功能点的删除**在这里还有第二道**（`removeBranch` 按 `kind` 分级再要一次授权）。
     * 只在钩子里放行、这里照样问 ⇒ 表现仍然是"完全权限下删功能点被确定性拒绝"（策略 `never` 时），
     * 也就是**需求只落地了一半** —— 真机上正是这么表现的。
     *
     * 判据与钩子**同一处**（`effectiveSandboxMode`：会话实际生效档位，不是部署默认），
     * 免得两处各判一套、各自漂移。
     */
    const liveMode =
      effectiveSandboxMode(this.ctx, sessionOfAgent(this.ctx, input.agent)) ??
      this.deps.capabilities.sandboxMode;
    if (liveMode === 'danger-full-access') {
      debugBus.info('confirm', `完全权限：${input.action} 免审核直接执行（FR-163）`, {
        toolName: input.toolName,
      });
      return { ok: true };
    }
    if (!this.confirm) {
      return {
        ok: false,
        reason: 'no-channel',
        message: '确认路由未装配，破坏性操作一律拒绝',
        hint: '请在面板内右键确认',
      };
    }
    // 把 `undefined` 归一化为"没有归属会话"：确认路由据此返回 needs-human（FR-138a）。
    // 反过来（有 agent 却当 undefined）会误判成子代理/作业，必须避免。
    const result = await this.confirm.authorize({
      action: input.action,
      toolName: input.toolName,
      reason: input.reason,
      ...(input.agent === undefined || input.agent === null
        ? {}
        : { agent: input.agent as never }),
      ...(input.callId !== undefined ? { callId: input.callId as never } : {}),
    });
    if (result.ok) return { ok: true };
    return {
      ok: false,
      reason: result.reason,
      message: result.message,
      hint: result.hint,
    };
  }

  // ── 回滚锁（C9）──────────────────────────────────────────────
  lockSubtree(rootId: string): void {
    this.rollbackLocks.add(rootId);
  }

  unlockSubtree(rootId: string): void {
    this.rollbackLocks.delete(rootId);
  }

  markNeedsConfirm(nodeId: string): void {
    this.needsConfirmNodes.add(nodeId);
  }

  clearNeedsConfirm(nodeId: string): void {
    this.needsConfirmNodes.delete(nodeId);
  }

  /** 审计读取（状态条展示）。 */
  async recentAudit(limit = 50, sessionId?: string): Promise<AuditRecord[]> {
    // 审计是按**项目**存的（`listAudit(this.projectId, …)`），所以必须先按调用会话把项目
    // 绑对，否则读的是"当前全局绑定的那个项目"的审计 —— 别的会话刚绑过就会串项目。
    await this.bindForCall(sessionId);
    return this.port.listAudit(this.projectId, limit);
  }


  // ── AI 建树（阶段 B：唯一会花 token 的路径）────────────────────────

  /**
   * 单次 AI 调用的输出 token 上限。
   *
   * 配置缺失/非法时回落到保守默认值：早先直接把 `config.aiMaxOutputTokens` 往下传，
   * 在"配置不全"的宿主上会算出 `totalTokens: null` 并把档位误判成 large
   * （面板上就是一句吓人的假数字）。
   */
  private aiMaxOutputTokens(): number {
    const configured = this.deps.config.aiMaxOutputTokens;
    // 兜底值与设置页 schema 的默认值**同一份常量**（各写一个数迟早会漂）。
    // `0`（默认）= 跟随宿主，不设闸门 —— 见 `effectiveOutputLimit`。
    return Number.isFinite(configured) && configured > 0
      ? Math.round(configured)
      : DEFAULT_AI_MAX_OUTPUT_TOKENS;
  }

  /**
   * **宿主为这个模型披露的两个数**（都只用于显示/估算/事前判断，不替代宿主的决定）：
   * - `defaultMaxTokens`：我们不传 `maxTokens` 时宿主自己会落地的输出上限（本机 256K）；
   * - `contextWindow`：模型窗口（本机 1048576）—— 真机 `maximum context length`
   *   就是"输入 793147 + 输出上限 256000 > 窗口"造成的（见 `estimateAiBuild` 的 `context`）。
   *
   * 读不到就返回空对象 —— **不猜、不兜假数字**。
   */
  private async hostModelLimits(
    route: AiRoute,
  ): Promise<{ defaultMaxTokens?: number; contextWindow?: number; contextWindowSource?: 'host' | 'learned' }> {
    try {
      const llm = (this.ctx as unknown as { get?: (key: string) => unknown }).get?.('llm') as
        | {
            resolveModel?: (provider: string, model: string) => Promise<unknown>;
            resolveModelInfo?: (provider: string, model: string) => Promise<unknown>;
          }
        | undefined;
      const positive = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
      /**
       * 真机踩过：**适配器实现的方法名是 `resolveModel`**（`dsh-llm-deepseek` 第 1575 行），
       * 而不是接口上另一个同族名字 `resolveModelInfo`。早先只认后者 ⇒ 静默返回 undefined ⇒
       * 窗口永远读不到、`context` 判定形同虚设（而显示用的输出上限"看起来是好的"，
       * 因为适配器那条路本来就通）—— 所以两个都认，谁能用用谁。
       */
      const resolve =
        typeof llm?.resolveModel === 'function'
          ? llm.resolveModel.bind(llm)
          : typeof llm?.resolveModelInfo === 'function'
            ? llm.resolveModelInfo.bind(llm)
            : undefined;
      if (resolve === undefined) return {};
      const info = (await resolve(route.provider, route.model)) as
        | { defaultMaxTokens?: unknown; context?: { contextWindow?: unknown } }
        | undefined;
      const defaultMaxTokens = positive(info?.defaultMaxTokens);
      const contextWindow = positive(info?.context?.contextWindow);
      if (process.env['PM_PROBE_LIMITS'] !== undefined) {
        console.log('[limits]', JSON.stringify({ defaultMaxTokens, contextWindow }));
      }
      /**
       * 宿主没披露窗口时的**退路**：用"从提供方拒绝里学到的那个值"。
       * 学到过就当作窗口用（界面会标明来源是 `learned`，不冒充宿主披露值）。
       */
      const effectiveWindow = contextWindow ?? this.learnedContextWindow;
      return {
        ...(defaultMaxTokens !== undefined ? { defaultMaxTokens } : {}),
        ...(effectiveWindow !== undefined ? { contextWindow: effectiveWindow } : {}),
        ...(effectiveWindow !== undefined
          ? { contextWindowSource: contextWindow !== undefined ? ('host' as const) : ('learned' as const) }
          : {}),
      };
    } catch (error) {
      // 读不到不是错误：退回"插件不设限、也不做窗口判断"，照常能建树
      debugBus.debug('ai', `未能读到宿主的模型信息：${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  /**
   * **宿主要为这个模型用的输出上限**（`LlmResolvedModelInfo.defaultMaxTokens`）。
   *
   * 语义（宿主类型注释原话）："**Adapter-configured per-request output cap materialized when
   * callers omit one**" —— 也就是"我们不传 `maxTokens` 时，宿主会自己按模型设置落地"的那个值
   * （本机模型设置里写着 256K）。
   *
   * 读它只为了**显示与估算**：真正的上限由宿主决定（用户口径："上限应该和 harness 参数持平"）。
   * 读不到就返回 `undefined` —— **不猜、不兜一个假数字**。
   */
  private async hostMaxOutputTokens(route: AiRoute): Promise<number | undefined> {
    return (await this.hostModelLimits(route)).defaultMaxTokens;
  }

  /**
   * **本次建树的输出上限**：用户设了就用用户的，否则跟随宿主。
   *
   * 三者必须分清（混在一起就会出现"插件替模型设限"或"显示了编造的数字"）：
   * - `plugin`：用户在设置里填了数字（预算闸门）⇒ **真的传** `maxTokens`；
   * - `host`：用户没填，但读到了宿主的模型上限 ⇒ **不传** `maxTokens`（让宿主落地），只拿它显示；
   * - `unknown`：用户没填、宿主也读不到 ⇒ 不传、也不显示数字，如实说"跟随宿主（未读到具体值）"。
   */
  private async effectiveOutputLimit(
    route: AiRoute,
  ): Promise<{
    limit: number | undefined;
    source: 'plugin' | 'host' | 'unknown';
    /** 模型窗口（宿主披露；读不到就没有）—— 只为"装不装得下"的事前判断。 */
    contextWindow: number | undefined;
    /** 这个窗口值的来源（`learned` = 从提供方拒绝里学到的）。 */
    contextWindowSource: 'host' | 'learned' | undefined;
  }> {
    const configured = this.aiMaxOutputTokens();
    const limits = await this.hostModelLimits(route);
    if (configured > 0) {
      return {
        limit: configured,
        source: 'plugin',
        contextWindow: limits.contextWindow,
        contextWindowSource: limits.contextWindowSource,
      };
    }
    return limits.defaultMaxTokens === undefined
      ? {
          limit: undefined,
          source: 'unknown',
          contextWindow: limits.contextWindow,
          contextWindowSource: limits.contextWindowSource,
        }
      : {
          limit: limits.defaultMaxTokens,
          source: 'host',
          contextWindow: limits.contextWindow,
          contextWindowSource: limits.contextWindowSource,
        };
  }

  /**
   * 分批时**真实的**预估口径：把每一片要发出去的提示词都拼出来，再求和。
   *
   * ## 为什么必须这么算
   *
   * `aiBuildTree` 在骨架被截断时**直接分批**（批次 77），而分批是 **N 次调用、每片各带
   * 一份骨架**。若沿用单次那份 800 条骨架的预估，确认框里会写着
   * 「规模小，成本很低……**预计 1 次调用**、输入约 3536 token」，而**实际发了 6 次、
   * 输入 15,830 token**（真机实测，2026-10-11）—— 本仓库对这件事的口径是硬的：
   * **预估与实际不一致就是在骗人**（T6）。
   *
   * 与执行路径共用同一套分片与上限口径（`shardSkeleton` + `DEFAULT_MAX_SKELETON_ENTRIES`
   * + 按文件占比分摊节点数），所以这里算出来的就是真会发出去的那些字。
   */
  private async planShardPrompts(input: {
    root: string;
    projectName: string;
    entries: ReadonlyArray<{
      path: string;
      kind: 'file' | 'dir';
      sizeBytes?: number;
      mtimeMs?: number;
    }>;
    maxNodes: number;
  }): Promise<{ count: number; promptBytes: number; entries: number } | undefined> {
    const shards = shardSkeleton(input.entries);
    // 装不出 ≥2 片：与执行路径一样退回单次，所以**没有**分批口径可报
    if (shards.length <= 1) return undefined;
    const totalFiles = Math.max(1, input.entries.filter((entry) => entry.kind === 'file').length);
    let promptBytes = 0;
    let entries = 0;
    for (const shard of shards) {
      const per = await collectSkeleton({
        root: input.root,
        entries: shard.entries,
        maxEntries: DEFAULT_MAX_SKELETON_ENTRIES,
        countSource: input.entries,
      });
      const shardFiles = shard.entries.filter((entry) => entry.kind === 'file').length;
      const shardMaxNodes = Math.min(
        input.maxNodes,
        Math.max(4, Math.round((input.maxNodes * shardFiles) / totalFiles)),
      );
      const prompt = buildTreePrompt({
        projectName: input.projectName,
        skeleton: per.skeleton,
        maxNodes: shardMaxNodes,
        ...(per.truncated ? { truncated: true } : {}),
      });
      promptBytes += Buffer.byteLength(prompt, 'utf8');
      entries += per.skeleton.length;
    }
    return { count: shards.length, promptBytes, entries };
  }

  /**
   * AI 建树的成本预估（**不调用模型**）。
   *
   * 只用手上已有的元数据：遍历到的目录/文件数、关键文件签名字节。
   * 用户要先看到这个数字，才会被允许真正发起调用（§9.5 T3 / FR-39b）。
   */
  async aiBuildEstimate(input?: { sessionId?: string; maxNodes?: number }): Promise<
    | {
        available: true;
        estimate: AiEstimate;
        description: string;
        route: string;
        /** T6/T9：这次会走缓存还是真调模型（预估与实际共用同一份判定）。 */
        cache: {
          state: 'hit' | 'resume' | 'miss';
          savedTokens?: number;
          changed?: { added: string[]; removed: string[]; changed: string[] };
        };
      }
    | { available: false; reason: string; hint: string; estimate?: AiEstimate }
  > {
    const root = this.resolveRoot(input?.sessionId).root;
    if (root === undefined) {
      return {
        available: false,
        reason: 'no-workspace-root',
        hint: '还没解析到工作区根，AI 建树不知道要读哪个仓库。',
      };
    }

    const route = resolveAiRoute({
      ctx: this.ctx,
      configProvider: this.deps.config.aiProvider,
      configModel: this.deps.config.aiModel,
    });
    /**
     * **输出上限从哪来**（FR-172 修正版）：用户设了就用用户的，否则跟随宿主的模型设置。
     * `maxTokens`（真的发给模型的参数）只有 `plugin` 时才传 —— 见 `effectiveOutputLimit`。
     *
     * 放在 `route.ok` 之后：读宿主的模型信息需要 provider/model，路由没定就没得读。
     */
    const collected = await this.collectAiSkeleton(root);
    /** 面板路径的节点上限（默认 60，与 `aiBuildTree` 的默认一致）。 */
    const maxNodesForEstimate = input?.maxNodes ?? 60;
    /**
     * **上次实测**（FR-171）：账本里最近一次"成功 + 提供方真实用量"的建树调用。
     * 拿不到就**没有这个字段**（界面上也不会出现"上次实测"那句话）—— 不编。
     */
    await this.ensureAiUsage();
    const lastActual = lastProviderMeasuredTreeCall(this.aiUsage);
    if (!route.ok) {
      // 路由没定：上限也无从读起（读宿主的模型信息需要 provider/model），如实回"未知"
      const estimate = estimateAiBuild({
        entries: collected.skeleton.length,
        signatureBytes: collected.signatureBytes,
        promptBytes: collected.promptBytes,
        outputLimitSource: 'unknown',
        maxNodes: maxNodesForEstimate,
        likelyTooLarge: shouldShard(collected.entries),
        ...(lastActual !== undefined ? { lastActual } : {}),
      });
      return { available: false, reason: route.reason, hint: route.hint, estimate };
    }
    const outputLimit = await this.effectiveOutputLimit(route.route);
    const maxTokens = outputLimit.limit;
    /**
     * **骨架被截断 ⇒ 会直接分批**（批次 77）。所以预估值必须按**分批口径**给：
     * N 片、每片各带一份骨架。否则确认框会写着"1 次调用 / 输入约 3536 token"，
     * 而实际发 6 次、输入 15,830 token（真机实测）—— 那就是预估在骗人（T6）。
     */
    const shardedPlan = collected.truncated
      ? await this.planShardPrompts({
          root,
          projectName: collected.projectName,
          entries: collected.entries,
          maxNodes: maxNodesForEstimate,
        })
      : undefined;
    const estimate = estimateAiBuild({
      entries: shardedPlan?.entries ?? collected.skeleton.length,
      signatureBytes: collected.signatureBytes,
      promptBytes: shardedPlan?.promptBytes ?? collected.promptBytes,
      ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
      outputLimitSource: outputLimit.source,
      ...(outputLimit.contextWindow !== undefined ? { contextWindow: outputLimit.contextWindow } : {}),
      ...(outputLimit.contextWindowSource !== undefined
        ? { contextWindowSource: outputLimit.contextWindowSource }
        : {}),
      maxNodes: maxNodesForEstimate,
      // 事前提示（不是判定）：文件数超过单次请求的常规范围时，确认框里直说"可能被截断"
      likelyTooLarge: shouldShard(collected.entries),
      // 会直接分批时把片数交给预估：描述里的"N 次调用 / 直接分批"由它统一措辞
      ...(shardedPlan !== undefined ? { plannedShards: shardedPlan.count } : {}),
      ...(lastActual !== undefined ? { lastActual } : {}),
    });

    if (!llmAvailable(this.ctx)) {
      return {
        available: false,
        reason: 'llm-unavailable',
        hint: '宿主没有 llm 服务（ctx.llm 缺失），无法发起 AI 调用。',
        estimate,
      };
    }
    // T6/T9：**预估时就把缓存判定算出来**，让确认框能说"这次要不要花钱"。
    // 判据与执行阶段**完全同一份**（`canReuseCached`）：说不用花钱就真的一次调用都不发；
    // 条目结构不可用时如实降级为 miss（宁可说"要花钱"，也不能说"不花钱"却偷偷调模型）。
    const cache = await this.inspectAiCache(collected.prompt, route.route, maxTokens, collected.skeleton);
    const reusable = canReuseCached(cache.verdict);
    return {
      available: true,
      estimate,
      // 分批口径的措辞由 `describeEstimate` 统一给（受 `plannedShards` 驱动），这里不再叠一句
      description: describeEstimate(estimate),
      route: `${route.route.provider} / ${route.route.model}（${route.route.source === 'config' ? '设置' : '跟随默认模型'}）`,
      cache: {
        state: reusable && cache.verdict.kind === 'hit'
          ? 'hit'
          : reusable && cache.verdict.kind === 'resume'
            ? 'resume'
            : 'miss',
        ...(cache.diff !== undefined ? { changed: changedSummary(cache.diff) } : {}),
        ...(reusable && (cache.verdict.kind === 'hit' || cache.verdict.kind === 'resume')
          ? { savedTokens: cache.verdict.entry.tokens ?? estimate.totalTokens }
          : {}),
      },
    };
  }

  /**
   * **异步发起一轮建树**（0.3.70）：立即返回 `started`，结果随看板回传。
   *
   * ## 为什么必须异步（0.3.63 的事实）
   *
   * 一次分批建树跑了 **11 分 36 秒**，浏览器/代理把长连接掐断 ⇒ 面板只拿到
   * `Failed to fetch`，而树其实已经建好。**长连接必被掐，这与阶段快慢无关** ——
   * 所以 `POST /pm/ai/build` 不该等结果：它只负责"占位 + 开跑 + 立刻返回"，
   * 结果写进 `aiLastBuild`、进度写进 `aiRun`，都由面板轮询看板拿到。
   *
   * ## 占位为什么必须是同步的
   *
   * 从"返回 started"到内部把 `aiBuildRunning` 置真，中间隔着几个 await（绑定项目）。
   * 没有 `aiBuildPendingToken`，两个几乎同时的请求会**同时通过单飞闸门**。
   * 所以这里先在同步段占位，再把 token 交给 `aiBuildTree` 的闸门认领。
   *
   * @returns `started`（含发起时刻）；下一轮正在跑 ⇒ `denied`。
   */
  async startAiBuild(
    input: Parameters<ProjectService['aiBuildTree']>[0],
  ): Promise<
    | { status: 'started'; at: string }
    | { status: 'denied'; reason: string; hint: string }
  > {
    /**
     * 估价请求必须走同步路径（它会**立即**返回 needs-confirm）。
     * 这里显式拒绝，避免调用方误把"异步启动"当成估价。
     */
    if (input.estimateOnly === true || input.confirm === false) {
      return {
        status: 'denied',
        reason: 'estimate-only',
        hint: 'estimateOnly 请求请走 aiBuildTree（同步返回估价）。',
      };
    }
    if (this.aiBuildRunning || this.aiBuildPendingToken !== undefined) {
      return {
        status: 'denied',
        reason: 'build-in-progress',
        hint:
          '**有一轮建树正在跑**。等它结束（或先在面板上点"停止生成"）再发起新的 —— ' +
          '两轮并行会互相覆盖，结果是一棵混合的树。',
      };
    }
    const token = Symbol('ai-build');
    const at = this.deps.clock.now();
    this.aiBuildPendingToken = token;
    /** 新一轮开始：上一轮结果立刻作废（面板靠 `at` 分辨，不留旧结果冒充新结果）。 */
    this.aiLastBuild = null;
    let projectId: string | undefined;
    void this.aiBuildTree({
      ...input,
      __reserved: token,
      onProjectBound: (bound) => {
        projectId = bound;
      },
    })
      .then((outcome) => {
        this.aiLastBuild = this.summarizeAiBuild(outcome, projectId ?? this.projectId, at);
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        debugBus.error('ai', `异步建树异常：${message}`);
        this.aiLastBuild = {
          at,
          projectId: projectId ?? this.projectId,
          status: 'error',
          message,
        };
      })
      .finally(() => {
        if (this.aiBuildPendingToken === token) this.aiBuildPendingToken = undefined;
      });
    debugBus.info('ai', `异步建树已开始（${at}）`);
    return { status: 'started', at };
  }

  /** 把建树结果压成看板上的 `aiLastBuild`（成功摘要与原来的 HTTP 成功体同口径）。 */
  private summarizeAiBuild(
    outcome: Awaited<ReturnType<ProjectService['aiBuildTree']>>,
    projectId: string,
    at: string,
  ): AiLastBuildView {
    if (outcome.status === 'ok') {
      /**
       * **失败节点要有可追溯的落点**（0.3.75）：`aiLastBuild` 只带前 5 条样例，
       * 而诊断页能看到全部 —— 39 个失败到底是什么，翻 `/pm/debug` 的日志就有答案。
       */
      if (outcome.failures.length > 0) {
        debugBus.warn(
          'ai',
          `建树失败 ${outcome.failures.length} 个节点：` +
            outcome.failures
              .slice(0, 10)
              .map((failure) => `${failure.name}（${failure.reason}）`)
              .join('；') +
            (outcome.failures.length > 10 ? ' …' : ''),
        );
      }
      return {
        at,
        projectId,
        status: 'ok',
        created: outcome.created,
        updated: outcome.updated,
        removed: outcome.removed,
        proposed: outcome.proposed,
        failures: outcome.failures.length,
        ...(outcome.failures.length > 0
          ? {
              failureSamples: outcome.failures
                .slice(0, 5)
                .map((failure) => `${failure.name}：${failure.reason}`),
            }
          : {}),
        notes: outcome.notes,
        cache: outcome.cache,
      };
    }
    if (outcome.status === 'denied') {
      return { at, projectId, status: 'denied', message: `${outcome.hint}（${outcome.reason}）` };
    }
    if (outcome.status === 'error') {
      return {
        at,
        projectId,
        status: outcome.reason === 'aborted' ? 'aborted' : 'error',
        message: outcome.message,
      };
    }
    return {
      at,
      projectId,
      status: 'error',
      message: '仍在待确认状态（异步路径不应出现）',
    };
  }

  /**
   * 用 AI 从仓库生成功能/任务树（FR-39 默认建树路径）。
   *
   * 两阶段：`confirm !== true` 只回成本预估；确认后才调用模型并落库。
   * **确认人是面板前的用户**（§6.7f 第 2 行）；模型侧要走这条路必须显式说明来源，
   * 且本方法不经过 `ctx.approval` —— 因此**不注册成工具**，只挂 HTTP 路由。
   */
  async aiBuildTree(input: {
    /**
     * **兼容旧面板的两段式调用**（0.3.21 起语义变了，见下方"取消 token 预算前置"）。
     *
     * - 不给 / `true` ⇒ **直接建**（不再要求先估价）；
     * - `false` ⇒ 等同于 `estimateOnly: true`（只看估价、不调模型）。
     */
    confirm?: boolean;
    /** **只看估价、不调模型**（0.3.21 新增的显式开关；等价于 `confirm: false`）。 */
    estimateOnly?: boolean;
    sessionId?: string;
    /**
     * 发起方（会话/子代理）。**只有它存在时，"覆盖人改过的优先级"才可能拿到 ask 授权**。
     *
     * 面板路径（`POST /pm/ai/build`）没有 agent —— 那是"用户当场点的"，按既定纪律不占审批通道，
     * 所以那种情况下覆盖会被 fail-closed 拒绝并如实记进 notes（**不会静默覆盖**）。
     */
    agent?: unknown;
    callId?: string;
    maxNodes?: number;
    /**
     * 是否先清掉"上次自动建出的草稿节点"（默认 true）。
     *
     * 阶段 A 的草稿（目录骨架）与阶段 B 的 AI 树是**两套命名**，追加会得到一堆重复语义的节点。
     * 默认按 §6.4b 的语义"阶段 B 改写骨架"：只清掉**没人动过**的自动节点
     * （`autoCreated` 且 `pending` 且进度 0），人已经推进过的一律保留。
     */
    replaceAutoDraft?: boolean;
    /** 测试注入：假的流式实现（生产传 undefined，走 ctx.llm）。 */
    stream?: LlmStreamLike;
    signal?: AbortSignal;
    /**
     * 忽略缓存、强制重新调用模型（T6 的逃生口）。
     *
     * 为什么必须有：非关键文件的指纹是**大小 + 修改时间**（不读内容，见 §9.5 T3/T8），
     * 因此"同一时间刻度内的同尺寸改动"可能漏检。与其假装缓存永远对，
     * 不如把这件事说清楚并给用户一个"我就是要重算"的开关。
     */
    forceRebuild?: boolean;
    /**
     * **内部：异步启动的占位 token**（0.3.70）。
     *
     * 只有 `startAiBuild` 会传它；闸门据此区分"我占位的那一轮"与"别人插进来的调用"。
     * 非法值等同没传（照样被闸门挡住）。
     */
    __reserved?: symbol;
    /** **内部：绑定完成后回报项目 id**（异步启动据此把结果挂到正确的项目）。 */
    onProjectBound?: (projectId: string) => void;
  }): Promise<
    | {
        status: 'needs-confirm';
        estimate: AiEstimate;
        description: string;
        route: string;
        cache: {
          state: 'hit' | 'resume' | 'miss';
          savedTokens?: number;
          changed?: { added: string[]; removed: string[]; changed: string[] };
        };
      }
    | { status: 'denied'; reason: string; hint: string; estimate?: AiEstimate }
    | { status: 'error'; reason: string; message: string; rawText?: string }
    | AiBuildTreeOk
  > {
    const preflight = await this.aiBuildEstimate({
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.maxNodes !== undefined ? { maxNodes: input.maxNodes } : {}),
    });
    if (!preflight.available) {
      return {
        status: 'denied',
        reason: preflight.reason,
        hint: preflight.hint,
        ...(preflight.estimate !== undefined ? { estimate: preflight.estimate } : {}),
      };
    }
    /**
     * ⚠️ **这里不能清取消标记**（0.3.61 审查修正）。
     *
     * 原先是"只要 `confirm !== false` 就清" —— 而这个位置在**单飞闸门之前**：
     * 上一轮还在跑、用户已经点了"取消"，此时再点一次"建树"会先把它清掉，
     * 然后才被闸门以 `build-in-progress` 拒绝 ⇒ **被取消的那一轮在下一个分片处
     * 读到 `false`，继续把剩下的片跑完**（用户以为取消成功，实际还在烧 token）。
     *
     * 现在只在**真的拿到闸门之后**清（见 `this.aiBuildRunning = true` 那一段）。
     */
    /**
     * **取消 token 预算前置**（0.3.21，用户口径："不再做 token 预算，直接 AI 生成树和修复维护树"）。
     *
     * 原先这里是 `if (input.confirm !== true) return { status: 'needs-confirm', … }` ——
     * 也就是说**不先估一次价就不许建树**。现在反过来：
     *
     * - **默认直接建**（`confirm` 不给也建）；
     * - 想要"只看估价、先别调模型"的调用方显式传 `estimateOnly: true`；
     * - `confirm: false` 仍表示"只看估价"（兼容旧面板的两段式调用，不必同时改两侧）。
     *
     * **注意这里动的是"花钱闸门"，不是"破坏性操作审批"**：删除/改性质那类仍然走
     * `pm_remove` / 面板确认通道 —— 那一条是用户明确要求保留的，与本闸门无关。
     */
    const estimateOnly = input.estimateOnly === true || input.confirm === false;
    if (estimateOnly) {
      return {
        status: 'needs-confirm',
        estimate: preflight.estimate,
        description: preflight.description,
        route: preflight.route,
        // T6/T9：把缓存判定也交给调用方 —— 只是想看数字时仍然能看到
        cache: preflight.cache,
      };
    }

    /**
     * ⚠️ **整段建树必须在"面板正在看的那个工作区"上进行**（0.3.23 真机事故修的）。
     *
     * 原先这里只有 `this.resolveRoot(input.sessionId).root` —— 拿的是**本会话 cwd**，
     * 于是面板选着 PEIS、操作却落在别的工作区，删掉了那边的树（用户现场：
     * 提示"已删除项目（70 个节点一并删除）"，而 PEIS 那棵不是 70 个节点）。
     *
     * **建树是破坏性操作**（`replaceAutoDraft` 会删自动草稿），所以目标工作区必须是
     * "用户眼前那棵树的那个工作区"，不能是"这个会话碰巧在哪"。
     * 用 `withPanelIntent` 把显式的面板意图提升为上下文，工具调用路径不受影响。
     */
    return await this.withPanelIntent(input.sessionId, async () => {
    const buildRoot = this.resolveRoot(input.sessionId).root;
    if (buildRoot === undefined) {
      return { status: 'denied', reason: 'no-workspace-root', hint: '工作区根丢失，请刷新后重试。' };
    }
    /**
     * **整个建树期间钉住落点**（0.3.58 —— 2026-10-21 串仓库事故的**真根因**）。
     *
     * ## 为什么"每次写入前核对"不够（0.3.56 / 0.3.57 的补丁为什么没挡住）
     *
     * `applyAiTree` 里我先调 `ensureLanding(expectRoot)` 纠正落点，**紧接着**就 `await this.derive()`；
     * 而 `derive()` 第一行就是 `bindForCall(undefined)` ⇒ `operationRoot()`。匿名读那条分支里：
     *
     * ```ts
     * if (anonymous && this.boundRootSession !== undefined) {
     *   const anonymousOwned = this.lastSessionBound?.root ?? this.lastAnonymousBound?.root;
     *   if (… !isSameRoot(anonymousOwned, this.boundRoot)) return { root: anonymousOwned, … };
     * }
     * ```
     *
     * ⇒ 它可能回落到**另一个会话最近读过的那个根**，于是**刚纠正完的落点立刻被改回去**。
     * 核对变成了摆设 —— 这也是为什么真机上照样混：**纠正与写之间还夹着一次重新绑定**。
     *
     * ## 修法：用既有的"操作期锁"包住整段
     *
     * `enterOperation()` 把 `this.inFlightProject` 钉成当前项目；而 `bindForCall` 的第一条判据是
     * **"已经在一次操作执行期内 ⇒ 不重绑"**（`bindForCall` 里那段注释写得很清楚，它本来就是为
     * 这类场景准备的）。所以只要在**建树开始**绑对一次并上锁，中途所有 `derive/bindForCall`
     * 都会被锁挡住，落点在整个建树期间不可能再变。
     *
     * 这也解释了真机那次"读插件仓库、写 PEIS 项目"：**绑定在流程中间被改过**，而当时没有任何锁。
     */
    this.inFlightProject = undefined;
    this.inFlightDepth = 0;
    /**
     * **单飞闸门**（0.3.60，并发改树处理）：两轮建树并行会互相踩 ——
     * 各自读一份图、各自 upsert，`replaceAutoDraft` 会清掉对方刚建的节点，
     * 落点锁也会互相覆盖。面板按钮会禁用，但**路由 / 工具 / 连点竞态**都可能绕过 UI，
     * 所以闸门必须落在服务层：第二次调用直接拒绝，并给一句能照做的提示。
     */
    if (
      this.aiBuildRunning ||
      (this.aiBuildPendingToken !== undefined && input.__reserved !== this.aiBuildPendingToken)
    ) {
      return {
        status: 'denied',
        reason: 'build-in-progress',
        hint:
          '**有一轮建树正在跑**。等它结束（或先在面板上点"取消"）再发起新的 —— ' +
          '两轮并行会互相覆盖，结果是一棵混合的树。',
      };
    }
    this.aiBuildRunning = true;
    /**
     * **拿到闸门之后**才清上一轮的取消标记（0.3.61 审查修正）。
     *
     * 清早了一行，就会把"上一轮还在跑、用户已点取消"的意图抹掉（见上面那段说明）。
     * 放在这里以后，被闸门拒绝的那次调用不会产生任何副作用。
     */
    this.aiCancelRequested = false;
    /**
     * 闸门必须由 `finally` 释放，而且**从 `bindProjectToRoot` 开始就受保护**：
     * 绑定要读存储（`listProjects` / `openProject`），失败了会抛，
     * 如果它还留在 `try` 外面，闸门就永久卡在 `true` —— 之后每次建树都被
     * `build-in-progress` 拒掉，只能重启宿主。这是"一次失败=功能永久失效"的形状。
     */
    let releaseLanding: (() => void) | undefined;
    try {
    await this.bindProjectToRoot(buildRoot, input.sessionId);
    releaseLanding = this.enterOperation();
    /**
     * **这一轮落在哪个项目**（0.3.64）：绑定已经完成，就立刻记下来 ——
     * 面板的"正在生成"从这一刻起就该是真的（而不是等第一次模型调用）。
     */
    this.aiBuildProjectId = this.projectId;
    /** 异步启动者要知道"这一轮落在谁身上"（0.3.70）—— 结果字段按项目过滤。 */
    input.onProjectBound?.(this.projectId);
    const root = buildRoot;
    const route = resolveAiRoute({
      ctx: this.ctx,
      configProvider: this.deps.config.aiProvider,
      configModel: this.deps.config.aiModel,
    });
    if (!route.ok) return { status: 'denied', reason: route.reason, hint: route.hint };

    const collected = await this.collectAiSkeleton(root);
    /**
     * **本轮只需给"缺描述"的节点生成描述**（用户口径："修剪树时已有简述和简报的不必再次要求
     * AI 生成…省 token"）。
     *
     * 为什么要在**提示词**层做而不是落库时过滤：落库丢弃省不到钱 —— 模型已经把 token 吐出来了。
     * 把清单写进提示词、并明确"清单外一律不要输出 description"，省的是**输出 token**。
     */
    const describeOnly = await this.planDescriptionTargets();
    const prompt = buildTreePrompt({
      projectName: collected.projectName,
      skeleton: collected.skeleton,
      maxNodes: input.maxNodes ?? 60,
      ...(collected.truncated ? { truncated: true } : {}),
      ...(collected.skipped > 0 ? { skipped: collected.skipped } : {}),
      ...(describeOnly !== undefined ? { describeOnly } : {}),
    });
    /**
     * **输出上限**：用户设了闸门才真的传 `maxTokens`；没设就跟随宿主的模型设置
     * （`outputLimit.source === 'host'` ⇒ `limit` 只用于显示/估算，**不进请求**）。
     */
    const outputLimit = await this.effectiveOutputLimit(route.route);
    /**
     * **装不装得进模型窗口**（真机 `maximum context length` 的修复）。
     *
     * 现场：输入 793147 + 输出上限 256000 = 1049147 > 窗口 1048576（超 571）⇒ 提供方直接拒。
     * 两条处置（都只在**读到窗口**时生效，读不到就完全照旧）：
     * ① 输入本身已经超窗 ⇒ **不发这次请求**（发出去只会被拒，还白花时间），如实说清怎么缩；
     * ② 只是"输入 + 输出上限"超 ⇒ 把输出上限压到窗口剩余额度（剩余 ≤0 时按 ①处理）。
     *    **这是压输出、不是压输入**：模型少吐几个节点是能用的，超窗被拒则一个节点都拿不到。
     */
    const windowTokens = outputLimit.contextWindow;
    const requiredByInput = preflight.estimate.inputTokens;
    const inputOverWindow =
      windowTokens !== undefined && requiredByInput >= windowTokens;
    const safeOutputTokens =
      windowTokens === undefined ? undefined : Math.max(0, windowTokens - requiredByInput);
    const windowOverflow =
      windowTokens !== undefined &&
      !inputOverWindow &&
      outputLimit.limit !== undefined &&
      requiredByInput + outputLimit.limit > windowTokens;
    if (inputOverWindow) {
      const detail =
        `这次骨架的输入粗估 ${requiredByInput} token，已经吃掉模型窗口 ` +
        `${windowTokens} token 的全部（宿主披露值）—— 发出去必然被拒，所以**没有发起调用**。`;
      debugBus.warn('ai', `拒绝发起必被拒的 AI 调用：${detail}`);
      return {
        status: 'denied',
        reason: 'input-over-context',
        hint: `${detail}缩小扫描范围（深度/排除目录）或减少建树节点数后重试；也可先用「扫描」出一版零 token 骨架。`,
        estimate: preflight.estimate,
      };
    }
    const maxTokens = windowOverflow ? safeOutputTokens : outputLimit.limit;
    if (windowOverflow && maxTokens !== undefined) {
      debugBus.info(
        'ai',
        `窗口余量不足：把输出上限从 ${outputLimit.limit} 压到 ${maxTokens}（窗口 ${windowTokens} − 输入粗估 ${requiredByInput}）`,
      );
    }
    /**
     * **骨架没把仓库装下 ⇒ 直接分批，不等失败**（2026-10-11，真机现场驱动）。
     *
     * 原来的分工是"单次**失败**（空返回/输出不合法/被截断）才分批"。但大仓库可以
     * **"成功但浅"**：AIG 那次遍历 **15,398** 条、骨架只有 **800** 条（**只看到 5.2%**），
     * 单次一次成功、**没有任何失败信号**，于是静默漏掉整片内容 —— `aitest` 深层的
     * `verify_*` 一支从此不存在，而看板上连一条提示都没有（`droppedTops` 是空的，
     * 因为每个顶层都进了 ≥1 条）。
     *
     * 骨架被截断**本身就是"没看全"的直接证据**，有证据就不该再赌单次能覆盖。
     * 装不出 ≥2 片时（小仓库被误判）由 `aiBuildTreeSharded` 自己判失败，照旧走单次。
     */
    if (collected.truncated) {
      const direct = await this.aiBuildTreeSharded({
        skeleton: collected.skeleton,
        entries: collected.entries,
        root,
        projectName: collected.projectName,
        maxNodes: input.maxNodes ?? 60,
        describeOnly,
        replaceAutoDraft: input.replaceAutoDraft !== false,
        estimate: preflight.estimate,
        route: route.route,
        ...(outputLimit.source === 'plugin' && maxTokens !== undefined ? { maxTokens } : {}),
        ...(maxTokens !== undefined ? { displayLimit: maxTokens } : {}),
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        ...(input.callId !== undefined ? { callId: input.callId } : {}),
        ...(input.stream !== undefined ? { stream: input.stream } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        /** 0.3.64：分批路径也要带上会话（根归位 / 体检 / 回填 / 归拢都读它）。 */
        ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      });
      if (direct.status === 'ok') {
        debugBus.info(
          'ai',
          `骨架被截断（仓库没装下）⇒ 直接分批建树：${direct.shards} 片，` +
            `新建 ${direct.result.created}、更新 ${direct.result.updated}`,
        );
        return direct.result;
      }
      debugBus.info(
        'ai',
        `骨架被截断但切不出 ≥2 片（${direct.message}）→ 退回单次建树`,
      );
    }
    const cache = await this.inspectAiCache(prompt, route.route, maxTokens, collected.skeleton);
    // 强制重算：把命中/续跑一律降级为"未命中"（仍然照常写回新缓存）
    const verdict: CacheVerdict =
      input.forceRebuild === true ? { kind: 'miss' } : cache.verdict;

    // ── 缓存命中：**一次模型调用都不发**（T6/FR-104）────────────────
    if (verdict.kind === 'hit' || verdict.kind === 'resume') {
      const entryTokens = verdict.entry.tokens;
      const candidate =
        verdict.kind === 'hit'
          ? completeTreeOf(verdict.entry.tree)
          : safeParseCached(verdict.entry.rawText);
      if (candidate !== undefined) {
        const applied = await this.applyAiTree(candidate.value, candidate.notes, {
          replaceAutoDraft: input.replaceAutoDraft !== false,
          agent: input.agent,
          callId: input.callId,
          /** 落点必须与"这次读的仓库"一致（0.3.56 真机事故：读 A 写 B）。 */
          expectRoot: root,
          /**
           * **`resume` 是"半份输出"，必须按局部视图落库**（0.3.60，并发改树处理）。
           *
           * `resume` 复用的是上次被中断时存下的部分文本（`partial` 缓存）。不传 `partialView`
           * 时 `applyAiTree` 按**整棵树**的判据行事：其余自动节点全被标成"本轮没再提到 ⇒ 疑似遗留"，
           * 没人动过的草稿还会被清掉 —— 用户看到"复用了上次结果、没花钱"，
           * 实际却是一次**大规模误标/误删**（真机同类事故：52 个节点里 48 个被标 `stale`）。
           */
          ...(verdict.kind === 'resume' ? { partialView: true } : {}),
        });
        const kind = verdict.kind;
        const savedTokens = entryTokens ?? preflight.estimate.totalTokens;
        debugBus.info('ai', `AI 建树走缓存（${kind}）：零 token，新建 ${applied.created}`);
        // 用量账本：**命中缓存不是一次调用**，但它省下的量必须记（T6/T9 的价值证明）
        await this.recordAiUsage({
          at: this.deps.clock.now(),
          scenario: 'tree',
          route: `${route.route.provider} / ${route.route.model}`,
          outcome: 'reused',
          estimatedTokens: savedTokens,
          usageSource: 'none',
        });
        return {
          status: 'ok',
          projectName: applied.projectName,
          created: applied.created,
          updated: applied.updated,
          removed: applied.removed,
          failures: applied.failures,
          notes: [
            ...candidate.notes,
            ...applied.notes,
            kind === 'hit'
              ? '命中内容哈希缓存（输入与上次逐字节相同），本次**未发起任何模型调用**。'
              : '复用上次被中断时**已经拿到的结果**（续跑），本次未发起模型调用。',
          ],
          estimate: { ...preflight.estimate, calls: 0, totalTokens: 0 },
          proposed: candidate.value.nodes.length,
          cache: {
            state: kind,
            // 走到这里 `verdict` 必然是 hit/resume，`entry` 一定在
            savedTokens: entryTokens ?? preflight.estimate.totalTokens,
            changedPaths: cache.diff ? changedSummary(cache.diff) : { added: [], removed: [], changed: [] },
          },
        };
      }
      // 半份结果解析不出来（例如上次截断得太早）：如实说明，然后照常调模型
      debugBus.warn('ai', '缓存里的半份结果解析失败，改为重新调用模型');
    }

    const call = await this.callTreeBuilderWithProgress(
      {
        ctx: this.ctx,
        route: route.route,
        system: AI_TREE_SYSTEM_PROMPT,
        user: prompt,
        // 只有用户设了闸门（或窗口余量不足、必须压上限）才真的传上限；
        // 其余情况省略，让宿主按模型设置落地（用户口径："上限和 harness 持平"）
        ...((outputLimit.source === 'plugin' || windowOverflow) && maxTokens !== undefined
          ? { maxTokens }
          : {}),
        ...(input.stream !== undefined ? { stream: input.stream } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      },
      {
        mode: 'single',
        shardIndex: 1,
        shardTotal: 1,
        ...(maxTokens !== undefined ? { displayLimit: maxTokens } : {}),
      },
    );
    if (!call.ok) {
      debugBus.error('ai', `AI 建树失败：${call.message}`, { reason: call.reason });
      /**
       * **顺手学一次模型窗口**：提供方拒绝超窗时会在原话里给出窗口大小，
       * 而宿主不一定披露它 —— 学到之后下一次估算就能提前警告（见 `learnContextWindowFrom`）。
       * 放在记账**之前**，这样写账本时能把新学到的值一起落盘。
       */
      await this.learnContextWindowFrom(call.message);
      // 失败也烧了 token：如实记一笔（有提供方用量就用真实值，否则标"粗估"）
      await this.recordAiUsage({
        at: this.deps.clock.now(),
        scenario: 'tree',
        route: `${route.route.provider} / ${route.route.model}`,
        outcome: 'error',
        estimatedTokens: preflight.estimate.totalTokens,
        ...(call.usage !== undefined ? { usage: call.usage } : {}),
        usageSource: call.usage !== undefined ? 'provider' : 'estimate',
      });
      // T9：被取消/截断的那次**也要把已得文本落盘**，下次能续跑而不是从头再来
      if (call.rawText !== undefined && call.rawText.trim() !== '' && cache.key !== undefined) {
        await writeAiCacheEntry(this.ctx, {
          key: cache.key,
          status: 'partial',
          createdAt: this.deps.clock.now(),
          signatures: cache.signatures,
          rawText: call.rawText,
          route: `${route.route.provider} / ${route.route.model}`,
          maxTokens,
        });
        debugBus.info('ai', `已把本次已得输出存为 partial 缓存（${call.rawText.length} 字符），下次可续跑`);
      }
      /**
       * **大项目分批重试**（用户口径："由于项目大了可能出现空返回情况，需要分批处理"）。
       *
       * 判据 = **失败原因正是规模导致的**（空返回 / 输出不合法 / 被截断），
       * 并且骨架**确实能切出 ≥2 片**（那一条由 `aiBuildTreeSharded` 自己判，切不出就如实放弃）。
       *
       * **为什么不再要求"文件数 > 80"**：那个阈值本意是"单次请求大概够用"，但它是**代理指标**，
       * 而且刚被 FR-170 的范围收窄打了个正着 —— 本仓排除测试/脚本后只剩 75 个文件，
       * 于是"输出被截断"时反而**永远不会**再分批（截断本身就是"一次请求不够"的**直接证据**，
       * 有证据还去问代理指标，等于把已经发生的失败当没发生）。
       * 现在的分工：**事前**用 `shouldShard`（文件数）提示"这个仓库偏大、可能被截断"；
       * **事后**只看"失败原因 + 能不能切"，不做事后诸葛亮。
       */
      if (SHARD_RETRY_REASONS.has(call.reason)) {
        const retry = await this.aiBuildTreeSharded({
          skeleton: collected.skeleton,
          entries: collected.entries,
          root,
          projectName: collected.projectName,
          maxNodes: input.maxNodes ?? 60,
          describeOnly,
          replaceAutoDraft: input.replaceAutoDraft !== false,
          estimate: preflight.estimate,
          route: route.route,
          // 只有用户设了闸门才真的传上限；跟随宿主时省略（让宿主按模型设置落地）
          ...(outputLimit.source === 'plugin' && maxTokens !== undefined ? { maxTokens } : {}),
          ...(maxTokens !== undefined ? { displayLimit: maxTokens } : {}),
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
          ...(input.callId !== undefined ? { callId: input.callId } : {}),
          ...(input.stream !== undefined ? { stream: input.stream } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
          /** 0.3.64：同上 —— 分批重试这条路也要带会话。 */
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        });
        if (retry.status === 'ok') {
          debugBus.info(
            'ai',
            `分批建树成功：${retry.shards} 片，新建 ${retry.result.created}、更新 ${retry.result.updated}`,
          );
          return retry.result;
        }
        debugBus.error('ai', `分批建树也没成：${retry.message}`, { shards: retry.shards });
        return {
          status: 'error',
          reason: call.reason,
          message:
            `${call.message}\n已按顶层目录分批重试（${retry.shards} 片），分批也没成：${retry.message}`,
          ...(call.rawText !== undefined ? { rawText: call.rawText } : {}),
        };
      }
      return {
        status: 'error',
        reason: call.reason,
        message: call.message,
        ...(call.rawText !== undefined ? { rawText: call.rawText } : {}),
      };
    }

    // 成功：落一份 complete 缓存（下次同样输入零 token 复用）
    if (cache.key !== undefined) {
      await writeAiCacheEntry(this.ctx, {
        key: cache.key,
        status: 'complete',
        createdAt: this.deps.clock.now(),
        signatures: cache.signatures,
        tree: call.parsed.value,
        tokens: preflight.estimate.totalTokens,
        route: `${route.route.provider} / ${route.route.model}`,
        maxTokens,
      });
    }

    const applied = await this.applyAiTree(call.parsed.value, call.parsed.notes, {
      replaceAutoDraft: input.replaceAutoDraft !== false,
      agent: input.agent,
      callId: input.callId,
      /** 落点必须与"这次读的仓库"一致（0.3.56）。 */
      expectRoot: root,
    });
    // 用量账本：真实用量优先（提供方回的 usage），拿不到才标"粗估"
    const treeCall: AiUsageCall = {
      at: this.deps.clock.now(),
      scenario: 'tree',
      route: `${route.route.provider} / ${route.route.model}`,
      outcome: 'ok',
      estimatedTokens: preflight.estimate.totalTokens,
      ...(call.usage !== undefined ? { usage: call.usage } : {}),
      usageSource: call.usage !== undefined ? 'provider' : 'estimate',
    };
    await this.recordAiUsage(treeCall);
    debugBus.info(
      'ai',
      `AI 建树完成：新建 ${applied.created}，更新 ${applied.updated}，失败 ${applied.failures.length}`,
    );
    /**
     * **落库后做一次根节点归位**（0.3.35）。
     *
     * 三次真机重建、三次不同的错法，提示词路线已证伪（详见 `domain/root-normalize.ts`）。
     * 放在**落库之后**而不是改模型输出：这样用的是真实节点 id，能复用 `reparentNode`
     * （自带成环保护 + 审计），出问题也能回滚。
     */
    const normalized = await this.normalizeProjectRoot(input.sessionId);
    /**
     * **建树后自动做一次树体检**（0.3.48）。
     *
     * 用户问过两次"这棵树是否健康"，而我两次都是**临时写脚本**才算出来 ——
     * 判据不可见，用户就只能靠感觉。这里把结论写进建树说明，让它跟着建树一起出现。
     *
     * **只报，不改**：体检与修复是两个入口，混在一起出了错就分不清是谁干的。
     */
    const healthLine = await this.treeHealthSummary(input.sessionId, root);
    /**
     * **建树自己报"合不合适"**（0.3.74）：形状（根/最宽/深度）+ 文件覆盖，写进说明。
     *
     * 真机教训：updater 那次建树报"新建 20、失败 39"，看起来完成了，实际根下 14 支、
     * 覆盖 82.4% —— 当时是人另外写脚本才算出来的。用户的问题"什么时候算合适"，
     * 插件自己必须能答。
     */
    await this.ensureLanding(root);
    const shapeLine = describeTreeShape(
      summarizeTreeShape((await this.derive(input.sessionId)).graph, collected.entries),
    );
    return {
      status: 'ok',
      projectName: applied.projectName,
      created: applied.created,
      updated: applied.updated,
      removed: applied.removed,
      failures: applied.failures,
      notes: [
        ...call.parsed.notes,
        ...applied.notes,
        ...(normalized.moved > 0 ? [`根节点归位：${normalized.reason}`] : []),
        ...(healthLine !== undefined ? [healthLine] : []),
        shapeLine,
        ...(cache.diff && cache.diff.dirty
          ? [
              `增量：相比上次建树，文件新增 ${cache.diff.added.length}、删除 ${cache.diff.removed.length}、内容变化 ${cache.diff.changed.length}。`,
            ]
          : []),
      ],
      estimate: preflight.estimate,
      proposed: call.parsed.value.nodes.length,
      cache: {
        state: 'miss',
        savedTokens: 0,
        changedPaths: cache.diff ? changedSummary(cache.diff) : { added: [], removed: [], changed: [] },
      },
    };
    } finally {
      /**
       * **收尾时不许留一条 `running` 的假进度**（0.3.64）。
       *
       * 真路径：分批建树时第 N 片成功（还有片没跑 ⇒ 刻意标 `running`），
       * 用户在第 N 片与第 N+1 片之间点了「停止」⇒ 循环在"调用前先看取消标记"处退出，
       * **不会再写一份新快照** ⇒ 最后一份仍是 `running`。
       * 而面板把 `aiRun.phase === 'running'` 当作"正在生成"的退路（旧宿主没有
       * `aiBuildRunning` 时只能靠它）⇒ 这一轮明明结束了，面板却永远显示"正在生成"、
       * 停止按钮一点又回"没有正在跑的调用"。所以这里补一笔：还在 running 就是没跑完。
       */
      if (this.aiRunProgress?.phase === 'running') {
        this.aiRunProgress = { ...this.aiRunProgress, phase: 'error' };
      }
      /** 建树结束（正常/异常/取消）都必须松锁 + 放行单飞闸门，否则下一次永远被拒。 */
      releaseLanding?.();
      this.aiBuildRunning = false;
      this.aiBuildProjectId = null;
    }
    });
  }

  /**
   * **带运行中进度**地调一次建树模型（FR-167 的唯一落点）。
   *
   * 为什么单独包一层：进度的生命周期（开始置零 → 流式更新 → 结束清理）必须只有一处实现 ——
   * 分散在"单次调用"和"分批 N 次调用"两处，迟早出现"分批跑完还挂着一条 90% 的假进度条"。
   *
   * **结束时的语义**（都对面板可见，不做假动作）：
   * - 正常结束 / 其它失败 ⇒ **清空**（没有在跑就不该有进度条）；
   * - 被上限截断 ⇒ **留着最后一份并标记 `truncated`** —— 那正是用户最需要看见的一行，
   *   下一次建树开始时会被覆盖。
   */
  private async callTreeBuilderWithProgress(
    input: Omit<BuildTreeCallInput, 'onProgress'>,
    meta: {
      mode: 'single' | 'shard';
      shardIndex: number;
      shardTotal: number;
      /**
       * **显示用**的输出上限（可能来自宿主模型设置）。
       *
       * 与 `input.maxTokens`（真正发给模型的参数）**故意分开**：用户没设闸门时我们**不传** `maxTokens`
       * （交给宿主按模型配置落地），但进度条仍需要一个分母来显示"跑到哪了"。
       * 混成一个字段的话，"跟随宿主"就没法既省略参数又显示数字。
       */
      displayLimit?: number | undefined;
      /**
       * **这一片之后还有没有片**（0.3.36 修"面板显示已完成、其实还在跑"）。
       *
       * `phase: 'done'` 的语义必须是"**整轮**建树结束了"，而不是"这一片结束了"。
       * 原先每片结束都标 `done` —— 于是第一片一跑完，面板就打出"已完成 / 100%"，
       * 而后面还有几十片在跑（真机现场：35 次调用、27 万 token 还在涨，面板却说完成）。
       */
      moreShardsPending?: boolean;
    },
  ): Promise<BuildTreeCallResult> {
    const startedAt = this.deps.clock.now();
    /**
     * 每片都从"第 1 片"开始计数（单次调用也是 1）⇒ 这里正好是**一轮建树的开端**，
     * 用它把"本轮实际用量"清零；否则上一轮的数字会被累加进这一轮。
     */
    if (meta.shardIndex === 1) {
      this.aiRunActual = undefined;
      /** 记下"这一轮在建哪个项目"，供 board 按项目过滤（见 `aiRunProjectId` 的注释）。 */
      this.aiRunProjectId = this.projectId;
    }
    const limit = meta.displayLimit ?? input.maxTokens ?? 0;
    let lastChars = 0;
    const snapshot = (outputChars: number, truncated = false, phase?: 'running' | 'done' | 'error'): AiRunProgress =>
      aiRunProgressOf({
        startedAt,
        mode: meta.mode,
        shardIndex: meta.shardIndex,
        shardTotal: meta.shardTotal,
        outputChars,
        outputLimit: limit,
        truncated,
        ...(phase !== undefined ? { phase } : {}),
        ...(this.aiRunActual !== undefined ? { actual: this.aiRunActual } : {}),
      });
    /**
     * **调用前先看有没有被取消**（FR-168）：分批时用户在第二片点了取消，
     * 后面的片就不该再发起调用 —— 否则"取消"只是取消了当前这一次。
     */
    if (this.aiCancelRequested) {
      return { ok: false, reason: 'aborted', message: '这一轮建树已被用户取消。' };
    }
    const controller = new AbortController();
    const external = input.signal;
    if (external !== undefined) {
      if (external.aborted) controller.abort();
      else external.addEventListener('abort', () => controller.abort(), { once: true });
    }
    this.aiBuildAbort = controller;
    this.aiRunProgress = snapshot(0);
    try {
      const result = await callTreeBuilder({
        ...input,
        signal: controller.signal,
        onProgress: ({ outputChars }) => {
          lastChars = outputChars;
          this.aiRunProgress = snapshot(outputChars);
        },
      });
      /**
       * **实际用量逐次累加**（提供方回报才算）：分批时这一轮是 N 次调用，
       * 面板要显示的是"这一轮总共花了多少"，不是最后一片的。
       */
      const usage = result.usage;
      if (usage !== undefined) {
        const prev = this.aiRunActual ?? {};
        this.aiRunActual = {
          ...(typeof usage.inputTokens === 'number'
            ? { inputTokens: (prev.inputTokens ?? 0) + usage.inputTokens }
            : prev.inputTokens !== undefined
              ? { inputTokens: prev.inputTokens }
              : {}),
          ...(typeof usage.outputTokens === 'number'
            ? { outputTokens: (prev.outputTokens ?? 0) + usage.outputTokens }
            : prev.outputTokens !== undefined
              ? { outputTokens: prev.outputTokens }
              : {}),
        };
      }
      /**
       * **结束也留着这一份快照**（用户口径："生成后，进度条保留，保持 100%"）：
       * 清掉它，用户就看不到"刚刚花了多少 token" —— 而那正是他要看的东西。
       * 下一次建树开始时会被新的第 1 片覆盖。
       *
       * ⚠️ 但**分批时只有最后一片才算 `done`**（0.3.36）：否则"已完成"会提前几十片出现。
       * 还有片没跑 ⇒ 标 `running`，让面板继续显示"进行中"。
       */
      const finished = result.ok && meta.moreShardsPending !== true;
      this.aiRunProgress = snapshot(
        lastChars,
        !result.ok && result.reason === 'truncated',
        result.ok ? (finished ? 'done' : 'running') : 'error',
      );
      return result;
    } catch (error) {
      // 理论上 `callTreeBuilder` 不抛（它把失败都转成结构化结果），但这层不能因此挂着"进行中"
      this.aiRunProgress = snapshot(lastChars, false, 'error');
      throw error;
    } finally {
      if (this.aiBuildAbort === controller) this.aiBuildAbort = null;
    }
  }

  /**
   * **取消正在跑的 AI 建树**（FR-168，用户明确表态走这条）。
   *
   * 语义写清楚：
   * ① 中止**当前这一次模型调用**；分批时**剩下的片不再发起**（不是只取消当前片）；
   * ② 已经拿到的输出会被存成 partial 缓存（T9）⇒ 下次可续跑，**不白花**；
   * ③ 没有在跑时调用是**无害的**（返回 `cancelled: false`），不抛错。
   *
   * ⚠️ **判据是 `aiBuildRunning`，不是"有没有 abort 控制器"**（0.3.61 审查修正）。
   *
   * `callTreeBuilderWithProgress` 每跑完一次调用就把 `aiBuildAbort` 置空，
   * 于是**两次调用之间**（落库、回填、归拢——也就是最慢的那段）点"取消"会命中
   * `aiBuildAbort === null` ⇒ 返回 `cancelled:false`、标记也不置 ⇒ 下一片照发。
   * 用户看到的是"点了取消没反应，还在继续花钱"。现在只要这一轮还在跑，就一定置标记。
   */
  cancelAiBuild(): { cancelled: boolean } {
    if (!this.aiBuildRunning) return { cancelled: false };
    this.aiCancelRequested = true;
    this.aiBuildAbort?.abort();
    return { cancelled: true };
  }

  /**
   * **按顶层目录分批建树**（大项目专用；分片口径与边界都在 `ai/shard.ts`）。
   *
   * ## 为什么不做"树合并"
   *
   * 落库本来就是**按身份键 upsert**（FR-158）：N 片依次 `applyAiTree` 天然等价于"合并后的树"。
   * 自己再写一个树合并器只会多一处能出错的地方，而且它要处理跨片同名/同路径冲突 ——
   * 那正是 FR-158 已经解决过的问题（重复实现 = 两套判据，迟早打架）。
   *
   * ## 三个必须守住的边界
   *
   * ① **`replaceAutoDraft` 只在第一片生效**：它清的是"没人动过的自动草稿"，
   *    如果每片都清，第二片会把第一片**刚建好的新节点**当草稿删掉（同一次建树内部自相残杀）；
   * ② **单片失败不放弃整轮**：如实写进 `failures` 继续下一片（部分成果比全灭有用）；
   *    但**一片都没成功**时必须如实返回失败 —— 不能让"分批"把失败伪装成成功；
   * ③ **不写整份树缓存**：缓存条目是"这份提示词 → 这棵树"的对应关系，
   *    分批路径没有这样一份产物；写进去会让下次命中一棵**不完整**的树（比慢更糟）。
   */
  private async aiBuildTreeSharded(input: {
    skeleton: ReadonlyArray<SkeletonEntry>;
    /**
     * **未截断**的遍历结果（已过排除表）。分批按它切片、并按片各自设上限 ——
     * 用被全局砍过的 `skeleton` 切片会让大区域永远拿不到深度（见 `collectAiSkeleton` 的说明）。
     */
    entries?: Awaited<ReturnType<typeof scanWorkspaceEntries>>['entries'];
    /** 工作区根：按片采集骨架时要读关键文件签名。 */
    root?: string;
    projectName: string;
    maxNodes: number;
    describeOnly?: readonly string[] | undefined;
    replaceAutoDraft: boolean;
    estimate: AiEstimate;
    route: AiRoute;
    /** 真正发给模型的上限（**只有用户设了闸门时才有**；跟随宿主时省略）。 */
    maxTokens?: number | undefined;
    /** 显示用的上限（可能来自宿主模型设置）；进度条靠它算比例。 */
    displayLimit?: number | undefined;
    agent?: unknown;
    callId?: string;
    stream?: LlmStreamLike;
    signal?: AbortSignal;
    /**
     * **发起这次建树的会话**（0.3.64 补上）。
     *
     * 分批路径里的 `normalizeProjectRoot` / `treeHealthSummary` / 覆盖回填 / 按功能归拢
     * 都会读它 —— 而 `aiBuildTreeSharded` 的这个参数类型此前**没有这个字段**，
     * 调用方也没传 ⇒ 那几处一直在拿 `undefined`（退化成"按当前绑定"）。
     * 单次路径一直是带着会话走的，这里补齐只是让两条路径口径一致。
     */
    sessionId?: string | undefined;
  }): Promise<
    | { status: 'ok'; shards: number; result: AiBuildTreeOk }
    | { status: 'fail'; shards: number; message: string }
  > {
    /**
     * **分段计时**（0.3.63，真机诊断驱动）。
     *
     * 现场：一次分批建树的 HTTP 请求挂了 **11 分 36 秒**，而日志里
     * 01:06:01（分片跑完 + 根归位）→ 01:14:54（汇总）之间**一条都没有** ——
     * 用户看到 `Failed to fetch`，我们却说不清那 9 分钟花在哪。
     *
     * 所以每段都记耗时，收尾打一条总账。**慢必须先看得见，才谈得上修。**
     */
    const t0 = Date.now();
    let cursor = t0;
    const marks: string[] = [];
    const mark = (stage: string): void => {
      const now = Date.now();
      marks.push(`${stage} ${((now - cursor) / 1000).toFixed(1)}s`);
      cursor = now;
    };
    const source = (input.entries ?? []).length > 0 ? (input.entries as typeof input.skeleton) : input.skeleton;
    const shards = shardSkeleton(source);
    if (shards.length <= 1) {
      return {
        status: 'fail',
        shards: shards.length,
        message: '按顶层目录只切得出 1 片，分批没有意义（不重复烧一遍同样的请求）。',
      };
    }
    const totalEntries = Math.max(1, source.length);
    /**
     * **整轮的节点预算是 `maxNodes`，不是"每片各给一份"**。
     *
     * 不这么收的话，"最多 60 个节点"到了分批路径就变成 6 × 60 = 360 个 ——
     * 用户看到的承诺与实际能建的量对不上，而且每片都按 60 个要，输出照样会被上限截断。
     * 所以按**文件占比**分摊（纯比例，不引入任何"每节点多少 token"的猜测）：
     * 文件多的片分到的节点预算多。
     */
    const totalFiles = Math.max(
      1,
      source.filter((entry) => entry.kind === 'file').length,
    );
    let created = 0;
    let updated = 0;
    let removed = 0;
    let proposed = 0;
    let calls = 0;
    let okShards = 0;
    /** 各片"提到过"的判据集合，整轮结束后取并集做一次收口（0.3.61）。 */
    const shardScopes: MentionScope[] = [];
    /**
     * 项目名：**取各片报的里面最长的那个**（0.3.51）。
     *
     * 两个坑都踩过：
     * - 0.3.49 之前是"最后一片覆盖"⇒ 真机最后一片报 `"PEIS"`，把「PEIS 体检管理系统」退化掉了；
     * - 0.3.50 改成"第一片胜"⇒ 真机第一片恰好也报短名 `"PEIS"`，而根叫「PEIS 体检信息系统」。
     *
     * 取最长者更具体，且**与片的顺序无关**（顺序不该影响结果）；平手保留先到的（初值 `input.projectName` 兜底）。
     */
    let projectName = input.projectName;
    const failures: Array<{ name: string; reason: string }> = [];
    const notes: string[] = [
      `单次建树失败后改为**按顶层目录分批**（共 ${shards.length} 片），逐片建树并直接落库` +
        `（沿用同一套身份键 upsert 口径，不做树合并）。`,
    ];

    for (const [index, shard] of shards.entries()) {
      /**
       * **取消就停在当下**（FR-168）：已经从"用户明确表态"出发，不该再拿下一片去赌。
       * 已成功落库的片照常计入结果，只是剩下的不再发起调用。
       */
      if (this.aiCancelRequested) {
        notes.push(`已按用户请求取消：成功 ${okShards} 片后停止，剩下的 ${shards.length - index} 片未发起调用。`);
        break;
      }
      /**
       * **每片的节点上限按这一片的文件占比分摊整轮预算**：
       * 片里只有 9 个文件却要求它建 60 个节点，等于逼模型把模块拆成碎块（也会因此吐不完被截断）。
       * 下限给 4：小片（如只有 2 个文件的 docs）也该能拆出几个任务点。
       */
      const shardFiles = shard.entries.filter((entry) => entry.kind === 'file').length;
      const shardMaxNodes = Math.min(
        input.maxNodes,
        Math.max(4, Math.round((input.maxNodes * shardFiles) / totalFiles)),
      );
      /**
       * **每一片各自采集骨架、各自用一份条目预算**。
       *
       * 原来是拿**全局砍过**的骨架切片 —— 分片给了每片独立的**节点**预算，可**条目**早没了，
       * 于是大区域永远拿不到深度：真机上 `aitest` 深层的 `verify_*` / `*_golden` 全看不见，
       * `模型验证与数值比对` 那一支整支消失（而广度分配修好之后每个顶层都进得去）。
       * 目录的"N 个文件"仍按**完整**遍历结果统计，免得每片各算一份、把数说小。
       */
      const shardSkeletonResult = await collectSkeleton({
        root: input.root ?? '',
        entries: shard.entries,
        maxEntries: DEFAULT_MAX_SKELETON_ENTRIES,
        countSource: source,
      });
      const prompt = buildTreePrompt({
        projectName: input.projectName,
        skeleton: shardSkeletonResult.skeleton,
        maxNodes: shardMaxNodes,
        ...(shardSkeletonResult.truncated ? { truncated: true } : {}),
        ...(input.describeOnly !== undefined ? { describeOnly: input.describeOnly } : {}),
        /**
         * **告诉模型"你只看得到这一片"**（0.3.45 真机病灶）。
         *
         * 之前这句完全没有 —— 模型以为片内那几个目录就是整个仓库，
         * 于是把互不相关的目录串成一条链（真机 8 层深管道）。
         */
        shardScope: {
          index: index + 1,
          total: shards.length,
          label: shard.rootDir === '' ? '(仓库根下的散文件)' : shard.rootDir,
          groups: [...new Set(shard.entries.map((entry) => String(entry.path).split('/')[0] ?? ''))].filter(
            (group) => group !== '',
          ),
        },
      });
      const call = await this.callTreeBuilderWithProgress(
        {
          ctx: this.ctx,
          route: input.route,
          system: AI_TREE_SYSTEM_PROMPT,
          user: prompt,
          ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
          ...(input.stream !== undefined ? { stream: input.stream } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        },
        {
          mode: 'shard',
          shardIndex: index + 1,
          shardTotal: shards.length,
          /** 还有片没跑 ⇒ 不许标 done（否则面板会在第一片就显示"已完成"）。 */
          moreShardsPending: index + 1 < shards.length,
          ...(input.displayLimit !== undefined ? { displayLimit: input.displayLimit } : {}),
        },
      );
      calls += 1;
      /**
       * 这一轮的用量要**逐片记**：它是 N 次调用，不是一次。
       *
       * 没有提供方用量时按**条目占比**粗分：按片数均分会把"一小片"和"一大片"算成一个价。
       */
      const share = Math.max(1, Math.round((input.estimate.totalTokens * shard.entries.length) / totalEntries));
      const label = shard.rootDir === '' ? '(仓库根)' : shard.rootDir;

      if (!call.ok) {
        failures.push({ name: label, reason: call.message });
        await this.recordAiUsage({
          at: this.deps.clock.now(),
          scenario: 'tree',
          route: `${input.route.provider} / ${input.route.model}`,
          outcome: 'error',
          estimatedTokens: share,
          ...(call.usage !== undefined ? { usage: call.usage } : {}),
          usageSource: call.usage !== undefined ? 'provider' : 'estimate',
        });
        continue;
      }

      const applied = await this.applyAiTree(call.parsed.value, call.parsed.notes, {
        /**
         * ① **分片期间一律不清草稿**（0.3.61）：`deferGlobalScope` 让"清草稿 + 标 stale"
         * 全部推迟到整轮结束后、按所有片的并集做一次。原来的 `index === 0` 只是挡住了
         * "第二片删第一片刚建的节点"，挡不住"第一片删掉**别的片**还没重建的区域"。
         */
        replaceAutoDraft: false,
        deferGlobalScope: true,
        /** 落点必须与"这次读的仓库"一致（0.3.56 真机事故：分片里混进了别的仓库）。 */
        ...(input.root !== undefined ? { expectRoot: input.root } : {}),
        // ② 每片都是**局部**视图 ⇒ 不许做"本轮没再提到"这类全局判断（否则片 N 会
        //    把其余片刚建的节点全标成 stale —— 真机 52 个节点里 48 个被标）
        partialView: true,
        /**
         * **第 2 片起不许再写项目名**（0.3.50）：否则最后一片说了算，真机把项目名退化成 `"PEIS"`。
         * 项目名由第一片（或 `projectName` 的初值）定下来。
         */
        skipProjectNameWrite: index > 0,
        ...(input.agent !== undefined ? { agent: input.agent } : {}),
        ...(input.callId !== undefined ? { callId: input.callId } : {}),
      });
      okShards += 1;
      shardScopes.push(applied.scope);
      created += applied.created;
      updated += applied.updated;
      removed += applied.removed;
      proposed += call.parsed.value.nodes.length;
      /**
       * **只有第一片能决定项目名**（0.3.50 真机教训）。
       *
       * 原来写的是 `projectName = applied.projectName` —— **最后一片覆盖前面的**。
       * 23 片各报各的名字，最后一片恰好报了 `"PEIS"` ⇒ 项目名从
       * `「PEIS 体检管理系统」` 退化成 `"PEIS"`，**连带把根判定与整形全带偏**：
       *
       * - `root-not-project` 拿 `"PEIS"` 比根名「Web 与 API 站点宿主」⇒ 公共前缀 0 ⇒ 报 error；
       * - `decideRootNormalize` / `root-reshape` 也拿 `"PEIS"` 找项目本体 ⇒ 找不到 ⇒ 整形不生效。
       *
       * 现在：**取最长的那个非空项目名**（0.3.51 —— 0.3.50 只做到"第一片胜"，
       * 但真机第一片恰好报了个短名 `"PEIS"`，而根却叫「PEIS 体检信息系统」⇒ 面板标题太含糊）。
       * 取最长者更具体，且**与片的顺序无关**（顺序不该影响结果）；平手保留先到的。
       */
      if (applied.projectName.trim().length > projectName.length) {
        projectName = applied.projectName.trim();
      }
      failures.push(...applied.failures);
      await this.recordAiUsage({
        at: this.deps.clock.now(),
        scenario: 'tree',
        route: `${input.route.provider} / ${input.route.model}`,
        outcome: 'ok',
        estimatedTokens: share,
        ...(call.usage !== undefined ? { usage: call.usage } : {}),
        usageSource: call.usage !== undefined ? 'provider' : 'estimate',
      });
    }

    if (okShards === 0) {
      return {
        status: 'fail',
        shards: shards.length,
        message: failures[0]?.reason ?? '每一片都没成功。',
      };
    }

    mark('分片调用+落库');
    notes.push(`分批结果：成功 ${okShards}/${shards.length} 片；没成功的片已如实写进 failures。`);
    /**
     * **整轮收口**（0.3.61）：清草稿 + 标 stale 都**推迟到这里**做一次。
     *
     * 分批时每一片只看到自己那块：让第一片按"本片提到过"清草稿，会把**别的片**的自动节点
     * 当草稿删掉（第二次分批重建时尤其明显；只要后面某片失败，那块就空了）；
     * 让每片自己标 stale，就是 0.3.60 修过的 48/52 事故。
     *
     * 所以分片期间只落库、不判定；这里用**所有片提案的并集**跑同一套判据，
     * 语义与单次建树完全一致 —— 既不误删，也不漏标（大仓库的"只增不减"才真修好）。
     */
    /**
     * **有片失败就不收口**（0.3.61）：并集不完整时，"没被提到"可能只是因为那一片没跑成。
     * 拿残缺的并集去清草稿/标 stale，等于把**还没重建的区域**判成遗留 —— 比不判更糟。
     * 宁可这一轮不收缩（如实写进 notes），也不能在部分失败后再毁一块。
     */
    if (okShards === shards.length) {
      const scopeNames = new Set<string>();
      const scopeIdentities = new Set<string>();
      const scopeTokens: string[][] = [];
      for (const proposal of shardScopes) {
        for (const name of proposal.names) scopeNames.add(name);
        for (const identity of proposal.identities) scopeIdentities.add(identity);
        for (const tokens of proposal.tokens) scopeTokens.push(tokens);
      }
      const finalized = await this.finalizeShardedScope({
        names: scopeNames,
        identities: scopeIdentities,
        tokens: scopeTokens,
      });
      removed += finalized.removed;
      notes.push(...finalized.notes);
    } else {
      notes.push(
        `有 ${shards.length - okShards} 片没成功，**跳过本轮收口**（不清草稿、不标遗留）：` +
          '并集不完整时"没被提到"可能只是那一片没跑成 —— 保留优先于收缩。',
      );
    }
    /**
     * **分批路径也要归位**（0.3.35）：每片各建一棵局部树，落库后**共用一个根**才是完整的树，
     * 所以归位必须在**全部片落库之后**做一次 —— 放在片循环里做会把"某一片的局部根"当成根。
     */
    const shardedNormalized = await this.normalizeProjectRoot(input.sessionId, input.root);
    mark('根归位');
    if (shardedNormalized.moved > 0) notes.push(`根节点归位：${shardedNormalized.reason}`);
    /**
     * **覆盖回填**（0.3.53）：提示词只能"希望"模型别漏目录，这里用程序保证补上。
     * 没有缺口时**一次调用都不发**。
     */
    const backfilled = await this.backfillCoverage({
      route: input.route,
      ...(input.stream !== undefined ? { stream: input.stream } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      /** 落点核对要拿**本次仓库**做基准（0.3.62）：传 `boundRoot` 等于自己校验自己。 */
      ...(input.root !== undefined ? { expectRoot: input.root } : {}),
    });
    mark('覆盖回填');
    if (backfilled.status === 'ok') {
      notes.push(`覆盖回填：${backfilled.reason}`);
      calls += 1;
    } else if (backfilled.status !== 'skipped') {
      notes.push(`覆盖回填未生效：${backfilled.reason}`);
    }
    /**
     * **跨片按功能归拢**（0.3.46）。
     *
     * 用户原则（`docs/开发须知.md` §0.0）："切分单位 ≠ 树的分支单位，合并时必须按功能归拢。"
     *
     * 分批出来的分支天然是**目录形状**的；这一步拿"根的直接子节点"去问模型
     * "按业务功能该怎么归拢"，再把分组落到树上（只 create/move，**不删任何东西**）。
     *
     * **只有分批才做**：单次建树时模型本来就看得全仓库，不必再花一次调用。
     */
    const regrouped = await this.regroupShardedBranches({
      route: input.route,
      ...(input.stream !== undefined ? { stream: input.stream } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      /** 落点核对（0.3.57）：归拢搬分支走 addNode/reparentNode，不核对就会漂到别的仓库。 */
      ...(input.root !== undefined ? { expectRoot: input.root } : {}),
    });
    mark('按功能归拢');
    if (regrouped.status === 'ok' && regrouped.createdGroups > 0) {
      notes.push(`按功能归拢：${regrouped.reason}`);
      calls += 1;
    } else if (regrouped.status !== 'skipped') {
      /** 归拢没成就如实说 —— 别让人以为树已经是按功能长的。 */
      notes.push(`按功能归拢未生效：${regrouped.reason}`);
      if (regrouped.status === 'ok') calls += 1;
    }
    /**
     * **树体检放在最后**（0.3.54）：它要反映的是**最终**这棵树，而不是某个中间态。
     * （0.3.53 我把它夹在回填与归拢之间，报出来的就是"归拢之前"的形状。）
     */
    const shardedHealth = await this.treeHealthSummary(input.sessionId, input.root);
    mark('树体检');
    /**
     * 总账：一行看清"这十几分钟花在哪"（0.3.63）。
     * 这一条让"慢"变成可观测事实，而不是用户看到 Failed to fetch 之后我们一起猜。
     */
    debugBus.info(
      'ai',
      '分片总耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's：' + marks.join(' / '),
    );
    if (shardedHealth !== undefined) notes.push(shardedHealth);
    /**
     * **建树自己报"合不合适"**（0.3.74）：形状 + 文件覆盖。
     *
     * 分片建完是"各片并起来"的树，最容易出现**根下摊平**（每片各贡献几个一级节点）——
     * 这一步就是让数字直接出现在说明里，不合格时点名，而不是等人去写脚本。
     */
    await this.ensureLanding(input.root);
    const shapeGraph = (await this.derive(input.sessionId)).graph;
    notes.push(
      describeTreeShape(summarizeTreeShape(shapeGraph, input.entries ?? input.skeleton)),
    );
    notes.push(
      '分批路径**不写整份树缓存**（没有"一份提示词对应一棵树"的产物），所以下次会重新调用模型 —— ' +
        '这是刻意的：宁可慢，也不要下次命中一棵不完整的树。',
    );
    return {
      status: 'ok',
      shards: shards.length,
      result: {
        status: 'ok',
        projectName,
        created,
        updated,
        removed,
        failures,
        notes,
        // 真实成本是 N 次调用：**调用次数如实改掉**，token 总量仍用同一份粗估
        estimate: { ...input.estimate, calls },
        proposed,
        cache: {
          state: 'miss',
          savedTokens: 0,
          changedPaths: { added: [], removed: [], changed: [] },
        },
      },
    };
  }

  /**
   * **分批建树的整轮收口**（0.3.61）：用"所有片提案的并集"清一次草稿、标一次 `stale`。
   *
   * ## 为什么必须单独一步
   *
   * 分批时每一片只看得到自己那块：让它自己清草稿，会把**别的片**的自动节点当草稿删掉
   * （第二次分批重建时尤其明显：第一片把其余片尚未重建的区域整枝删掉，只要后面任一片失败，
   * 那块就空了）；让它自己标 `stale`，就是 0.3.60 修过的"52 个节点 48 个被标"。
   *
   * 而"索性都不做"也不行：大仓库永远走分批 ⇒ 草稿永远不清、`stale` 永远不标，
   * 用户最初抱怨的"节点只增不减"就只在小仓库上被修好了。
   *
   * 所以：**分片期间只落库，收口时用并集判一次**。判据本身没有第二份实现 ——
   * 调的就是单次路径用的 `removeUntouchedDrafts` / `markStaleNotMentioned`。
   */
  private async finalizeShardedScope(
    scope: MentionScope,
  ): Promise<{ removed: number; staleMarked: number; notes: string[] }> {
    const notes: string[] = [];
    const before = await this.derive();
    const cleaned = await this.removeUntouchedDrafts(before.graph, before.derived, scope);
    for (const failure of cleaned.failures) notes.push(failure);
    if (cleaned.keptForWork > 0) {
      notes.push(
        `另有 ${cleaned.keptForWork} 个"没人动过"的自动枝**没清**：它们的子树里还有动过的节点` +
          '—— 删除是整枝的，会连带埋掉那些（保留优先于收缩）',
      );
    }
    if (cleaned.removed > 0) {
      notes.push(
        `分批收口：按**所有片提案的并集**清掉 ${cleaned.removed} 个没人动过的自动节点` +
          '（不再由第一片按本片判定 —— 那样会误删别的片的区域）',
      );
    }
    const after = cleaned.removed > 0 ? await this.derive() : before;
    const stale = await this.markStaleNotMentioned(after.graph, after.derived, scope);
    if (stale.marked > 0) {
      notes.push(
        `有 ${stale.marked} 个自动建的节点**整轮没再被提到**（${stale.names.slice(0, 5).join('、')}` +
          `${stale.names.length > 5 ? ' 等' : ''}），已标为「疑似遗留」而不是直接删除 —— ` +
          '它们上面可能有已报过的进度；这些节点**照常计入统计**',
      );
    }
    return { removed: cleaned.removed, staleMarked: stale.marked, notes };
  }

  /**
   * 看一眼缓存会怎么走（估成本与实际调用共用，保证"预估说的"和"实际做的"一致）。
   *
   * @returns 输入指纹、骨架指纹、判定结果、以及与上一次完整结论的增量
   */
  private async inspectAiCache(
    prompt: string,
    route: { provider: string; model: string },
    maxTokens: number | undefined,
    skeleton: ReadonlyArray<{ path: string; signature?: string; sizeBytes?: number }>,
  ): Promise<{
    key: string | undefined;
    signatures: SignatureMap;
    verdict: CacheVerdict;
    diff?: SignatureDiff;
  }> {
    const signatures = signaturesOf(skeleton);
    if (!llmAvailable(this.ctx)) {
      // 没有 llm 时不必算键（也不会走到调用），保持 estimate 的既有语义
      return { key: undefined, signatures, verdict: { kind: 'miss' } };
    }
    const key = cacheKey({
      prompt,
      /**
       * **用骨架当输入指纹，而不是整份提示词的哈希**。
       *
       * 提示词里夹着"本轮只需给哪些节点补描述"这种**随树状态变化**的清单，
       * 若让它参与指纹，"某条描述被补上"就会把缓存打穿（实测：同骨架第二次建树从 hit 变 miss）。
       * 缓存该失效的判据只有一个：**仓库内容变了没有** —— 那是 `signatures`（路径 + 签名 + 大小）。
       */
      skeletonFingerprint: JSON.stringify(
        Object.entries(signatures)
          .map(([path, signature]) => `${path}:${String(signature)}`)
          .sort(),
      ),
      provider: route.provider,
      model: route.model,
      maxTokens,
      promptVersion: AI_PROMPT_VERSION,
    });
    const entries = await readAiCache(this.ctx);
    const verdict = decideCache(entries, key, signatures);
    const previous =
      verdict.kind === 'miss' ? verdict.previous : entries.find((entry) => entry.status === 'complete');
    const diff = previous === undefined ? undefined : diffSignatures(previous.signatures, signatures);
    return { key, signatures, verdict, ...(diff !== undefined ? { diff } : {}) };
  }

  /** 采集骨架 + 组装提示词（估成本与实际调用共用同一份输入）。 */
  private async collectAiSkeleton(root: string, maxNodes = 60): Promise<{
    skeleton: Awaited<ReturnType<typeof collectSkeleton>>['skeleton'];
    signatureBytes: number;
    /** 渲染好的提示词（估成本与实际调用共用**同一份字符串**，缓存键才可信）。 */
    prompt: string;
    promptBytes: number;
    truncated: boolean;
    skipped: number;
    projectName: string;
    /** 有内容却一条都没进骨架的顶层目录（截断时如实带给上层）。 */
    droppedTops: string[];
    /**
     * **未截断**的遍历结果（已过排除表）。
     *
     * 为什么要带出来：分批路径（`aiBuildTreeSharded`）此前拿的是**已经被全局砍过**的
     * `skeleton` —— 分片给每片独立的节点预算，可条目早没了，于是"大区域拿不到深度"
     * 分片也救不了（真机现场：公平分配后每个顶层都进得去，但 `aitest` 深层的
     * `verify_*` / `*_golden` 全看不见，`模型验证与数值比对` 那一支整支消失）。
     * 分批应当**按片采集、按片设上限**，而不是切一份全局残骸。
     */
    entries: Awaited<ReturnType<typeof scanWorkspaceEntries>>['entries'];
  }> {
    const walked = await scanWorkspaceEntries({
      root,
      maxDepth: 6,
      /**
       * 排除项三层叠加（顺序即优先级，都是"排除"）：
       * ① 通用排除（`node_modules` / `dist` / `lib` …）；
       * ② **建树专用范围**（FR-170：示例 / 测试 / 生成物 / 配置 —— 用户口径"仅主要代码就行"）；
       * ③ 用户自己配的 `scanExclude`（设置页那一项写着"叠加在内置排除项之上"，
       *    建树这条路径此前**没有**读它 —— 那条说明与实现不一致，一并修掉）。
       */
      exclude: [...DEFAULT_SCAN_EXCLUDE, ...AI_BUILD_EXCLUDE, ...(this.deps.config.scanExclude ?? [])],
      countLines: false,
    });
    const collected = await collectSkeleton({ root, entries: walked.entries });
    if (collected.unreadable.length > 0) {
      debugBus.warn('ai', `有 ${collected.unreadable.length} 个关键文件读不到签名（已如实跳过）`);
    }
    /**
     * **如实报告骨架覆盖不足**（FR-174 通道 → 看板 alerts 与 `/pm/debug` 同一个数）。
     *
     * 为什么必须报：没进模型的区域对模型**根本不存在**，建出来的树上当然不会有它们。
     * 而"每个顶层都进了 ≥1 条"**并不等于看全了** —— AIG 那次遍历 15,398 条、骨架只有
     * 800 条（只看到 **5.2%**），`aitest` 深层的 `verify_*` 整片没进，而 `droppedTops`
     * 是空的。所以这里必须报**覆盖率**，不能只报"哪些顶层一条没进"。
     */
    if (collected.truncated) {
      const totalEntries = collected.coverage.reduce((sum, row) => sum + row.total, 0);
      const keptEntries = collected.coverage.reduce((sum, row) => sum + row.kept, 0);
      const percent =
        totalEntries === 0 ? 0 : Math.round((keptEntries / totalEntries) * 1000) / 10;
      debugBus.warn(
        'ai',
        `骨架没把仓库装下：遍历 ${totalEntries} 条，只有 ${keptEntries} 条进了模型（**${percent}%**）` +
          (collected.droppedTops.length > 0
            ? `；其中 ${collected.droppedTops.length} 个顶层目录一条都没进（${collected.droppedTops.join('、')}）`
            : '；每个顶层都进了至少一条，但**内部被截断**') +
          '。建树会直接分批（每片各一份预算）；要更准就先用设置页的 scanExclude 收窄范围。',
      );
    }
    const projectName = walked.packageName ?? walked.rootDirName;
    /**
     * 估算用的提示词必须与**实际调用**的那份一致（T6：预估与实际不一致就是在骗人），
     * 所以这里同样带上"只需补描述的节点"清单。
     */
    const describeOnlyForEstimate = await this.planDescriptionTargets();
    const prompt = buildTreePrompt({
      projectName,
      skeleton: collected.skeleton,
      maxNodes,
      ...(collected.truncated ? { truncated: true } : {}),
      ...(walked.skipped > 0 ? { skipped: walked.skipped } : {}),
      ...(describeOnlyForEstimate !== undefined ? { describeOnly: describeOnlyForEstimate } : {}),
    });
    return {
      skeleton: collected.skeleton,
      signatureBytes: collected.signatureBytes,
      prompt,
      promptBytes: Buffer.byteLength(prompt, 'utf8'),
      truncated: collected.truncated,
      skipped: walked.skipped,
      projectName,
      droppedTops: collected.droppedTops,
      entries: walked.entries,
    };
  }

  /**
   * **"本轮提到过"的判据集合**（0.3.61，分批收口用）。
   *
   * 单次建树 = 这一棵树的提案；分批 = **所有片提案的并集** ——
   * 语义不变（"整轮没再提到"），但判据必须看到整轮，否则每片都会误判别的片。
   */
  private mentionedInScope(node: NodeRecord, scope: MentionScope): boolean {
    if (scope.names.has(node.name)) return true;
    const identity =
      node.identity !== undefined && node.identity !== ''
        ? node.identity
        : identityKeyOf({ name: node.name, refs: node.refs });
    if (scope.identities.has(identity)) return true;
    const tokens = refTokensOf({ refs: node.refs });
    if (tokens.length === 0) return false;
    return scope.tokens.some((proposal) => proposal.some((token) => tokens.includes(token)));
  }

  /**
   * **清掉"没人动过的自动草稿"**（阶段 A 骨架 + 上次 AI 建出且进度仍为 0 的）。
   *
   * 从 `applyAiTree` 里抽出来的理由（0.3.61）：分批时**每一片都不能自己清**
   * （它只看到自己那块，会把别的片的节点当草稿），但整轮结束后又必须清一次 ——
   * 两处需要同一套判据，所以只能有一份实现。
   *
   * ⚠️ 顺带修了一个真 bug：循环里**必须把 `working` 换成上一次删除后的图**。
   * 原实现每轮都拿**同一个**未更新的 `workingGraph` 去算，而 `persist()` 是按
   * "当前存储 vs 结果图"做增量写的 —— 于是第二次删除会把第一次删掉的节点**写回来**，
   * `removed` 却按次数累加：面板说"清掉 3 个"，实际只删掉 1 个。
   */
  private async removeUntouchedDrafts(
    graph: GraphSnapshot,
    derived: DerivedGraph,
    scope: MentionScope,
  ): Promise<{ removed: number; keptForWork: number; failures: string[] }> {
    const untouchedAuto = new Set<string>();
    for (const node of Object.values(graph.nodes)) {
      const state = derived.nodes.get(node.id);
      if (state === undefined || state.derivedState === 'removed') continue;
      if (node.selfState !== 'pending' || state.progress !== 0) continue;
      if (node.gate !== null) continue;
      if (node.flags?.includes('needsConfirm') || node.flags?.includes('rolledBack')) continue;
      /**
       * **按出身分两档**（与原先逐字一致）：
       * - 上次 AI 建出的树：模型换个说法重提同一批路径 = 同一个功能点改名 ⇒ 认名字/身份/引用；
       * - 阶段 A 的目录骨架：它是被整体改写的对象，只认名字（引用重叠恰恰是它该被替换的理由）。
       */
      if (node.weightSource === 'ai') {
        if (this.mentionedInScope(node, scope)) continue;
      } else if (scope.names.has(node.name)) {
        continue;
      }
      if (!(node.autoCreated === true || node.weightSource === 'ai')) continue;
      untouchedAuto.add(node.id);
    }

    const childrenOfAll = new Map<string, string[]>();
    for (const node of Object.values(graph.nodes)) {
      if (node.parentId === null) continue;
      const bucket = childrenOfAll.get(node.parentId);
      if (bucket === undefined) childrenOfAll.set(node.parentId, [node.id]);
      else bucket.push(node.id);
    }
    const subtreeIsAllDraft = (rootId: string): boolean => {
      const stack = [rootId];
      const seen = new Set<string>();
      while (stack.length > 0) {
        const current = stack.pop() as string;
        if (seen.has(current)) continue;
        seen.add(current);
        const state = derived.nodes.get(current);
        if (state !== undefined && state.derivedState === 'removed') continue;
        if (current !== rootId && !untouchedAuto.has(current)) return false;
        stack.push(...(childrenOfAll.get(current) ?? []));
      }
      return true;
    };

    const topCandidates = [...untouchedAuto].filter((id) => {
      const parentId = graph.nodes[id]?.parentId ?? null;
      return parentId === null || !untouchedAuto.has(parentId);
    });
    const topmost = topCandidates.filter((id) => subtreeIsAllDraft(id));
    const keptForWork = topCandidates.length - topmost.length;

    let working = graph;
    let removed = 0;
    const failures: string[] = [];
    for (const id of topmost) {
      const name = working.nodes[id]?.name ?? id;
      const result = mutateRemove(
        working,
        { nodeId: id, policy: 'record', by: 'user' },
        this.mutationContext(),
      );
      /** 先接住新图，再落盘：否则下一次删除会基于"还没删"的旧图（见上面的说明）。 */
      if (result.kind === 'ok') working = result.graph;
      const applied = await this.persist(result);
      if (applied.status === 'ok') removed += 1;
      else failures.push(`清理自动草稿「${name}」失败，已保留`);
    }
    return { removed, keptForWork, failures };
  }

  /**
   * **给"整轮没再提到的自动节点"打 `stale`**（只标不删，等用户确认）。
   *
   * 抽出来的理由同上：分批时不能由某一片刻判断，整轮结束后又必须判一次。
   * 判据比清理**窄**：只认名字与身份键（不看引用重叠），且只处理"已经推进过"的节点
   * —— 没推进过的归草稿清理管。
   */
  private async markStaleNotMentioned(
    graph: GraphSnapshot,
    derived: DerivedGraph,
    scope: MentionScope,
  ): Promise<{ marked: number; names: string[] }> {
    let marked = 0;
    const names: string[] = [];
    for (const candidate of Object.values(graph.nodes)) {
      const state = derived.nodes.get(candidate.id);
      if (state === undefined || state.derivedState === 'removed') continue;
      if (candidate.autoCreated !== true) continue;
      if (candidate.selfState === 'pending' && state.progress === 0) continue;
      if (candidate.stale === true) continue;
      const identity =
        candidate.identity !== undefined && candidate.identity !== ''
          ? candidate.identity
          : identityKeyOf({ name: candidate.name, refs: candidate.refs });
      if (scope.names.has(candidate.name) || scope.identities.has(identity)) continue;
      const patched = await this.patchNode({
        nodeId: candidate.id,
        patch: { stale: true },
        by: 'user',
        reason: '本轮建树没再提到这个自动节点：记 stale 等确认（FR-158 ③，不静默删除）',
      });
      if (patched.status === 'ok') {
        marked += 1;
        if (names.length < 20) names.push(candidate.name);
      }
    }
    return { marked, names };
  }

  /**
   * 把模型给的树落库。
   *
   * 约定（§9.3a/§9.3b）：
   * - `weight` → `weightSource: 'ai'` + `weightDetail = { source:'ai', note }`（可核对）；
   * - `progress` → 通过 `progress()` 写，**记为 AI 初判**（不会覆盖人写过的值，见下）；
   * - 已存在同名同父的**活**节点 → 复用并更新（幂等重跑不重复建树）。
   */
  private async applyAiTree(
    tree: AiTree,
    _notes: string[],
    options?: {
      replaceAutoDraft?: boolean;
      agent?: unknown;
      callId?: string;
      /**
       * **分批路径必须传 true**：这是一棵**局部**树（只覆盖一个分片），
       * 因此不许做"本轮没再提到"这类**全局**判断。
       *
       * 真机现场（AIG 第四次重建，2026-10-11）：6 片各自跑一遍 `applyAiTree`，
       * 每片都把**其余 5 片刚建的节点**判成"本轮没再提到" ⇒ 52 个节点里 **48 个**
       * 被标成 `stale`（疑似遗留）。这个标记本该是"一眼看出该清理哪些"，
       * 全树 92% 都被标上之后它彻底失去意义。
       * "回来了就撤销 stale"那半段仍然保留 —— 它只看本片用到的 id，是安全的。
       */
      partialView?: boolean;
      /**
       * **把"全局判断"（清草稿 / 标 stale）推迟到整轮结束后**（0.3.61，分批用）。
       *
       * 分批时每一片都只看到自己那块：让它自己清草稿，会把**别的片**的自动节点当草稿删掉
       * （审查发现的 P1：第二次分批重建时，第一片会按"本片提到过"清掉其余片尚未重建的区域，
       * 只要后面某片失败，那块就空了）；让它自己标 stale，就是 0.3.60 修过的 48/52 事故。
       *
       * 所以分批路径**全部传 `true`**：分片期间只落库、不判定；等所有片跑完，
       * 用"所有片提案的并集"调一次 {@link finalizeShardedScope}，语义与单次建树一致。
       */
      deferGlobalScope?: boolean;
      /**
       * **不写项目名到 meta**（0.3.50）。
       *
       * 分批时每片都会调一次 `applyAiTree`，而它内部会把 `tree.projectName` 直接写进 meta ——
       * 于是**最后一片说了算**：真机上最后一片报了 `"PEIS"`，把项目名从
       * 「PEIS 体检管理系统」退化掉了，连带让根判定与整形都失效
       * （拿 `"PEIS"` 去比根名「Web 与 API 站点宿主」⇒ 公共前缀 0）。
       *
       * 分批路径因此传 `true`（第 2 片起），项目名由调用方在第一片时定下来。
       */
      skipProjectNameWrite?: boolean;
      /**
       * **本次建树读的是哪个仓库**（0.3.56，真机事故驱动）。
       *
       * 落库前会核对"当前绑定项目的 `workspaceRoot`"与它是否一致；不一致就**按它重新绑定**。
       *
       * ## 事故现场（2026-10-21 真机）
       *
       * 用户重生成了 PEIS 的树，结果树上同时出现了：
       *
       * ```
       * PEIS.Web/Areas/...                          ← PEIS 的
       * src/ai, src/adapter, docs/开发须知.md, lib   ← **我们自己仓库的**
       * ```
       *
       * 而且 `pm_20a91cfe`（`E:\thirty\dsh-project-progress` 那个项目）**被改名成了「PEIS」**。
       *
       * 根因：`aiBuildTree` 只 resolve 了 `root`（这次要读的仓库），但**落点用的是全局
       * `this.projectId`**（由 `operationRoot()`/陈旧 `inFlightProject` 决定）。两者一旦不同源，就是
       * "**读 A 仓库、写 B 项目**"—— 骨架来自 A，节点落进 B，项目名也被 B 一起改掉。
       *
       * 这道防线把"读"和"写"钉在同一份事实上：**写之前核对，对不上就重新绑定**。
       */
      expectRoot?: string;
    },
  ): Promise<{
    projectName: string;
    created: number;
    updated: number;
    removed: number;
    failures: Array<{ name: string; reason: string }>;
    notes: string[];
    /** FR-158 ③：本轮标了 `stale` 的节点数（只标不删，等用户确认后清理）。 */
    staleMarked: number;
    /** 曾标过 `stale`、本轮又被提到因而撤销标记的节点数。 */
    staleCleared: number;
    /**
     * 本轮"提到过"的判据集合（名字 / 身份键 / 引用路径）。
     *
     * 分批路径要拿它做**并集**，整轮结束后统一判定；单次路径不需要，但返回它零成本。
     */
    scope: MentionScope;
  }> {
    const notes: string[] = [];
    /**
     * **落点核对**（0.3.56）：写之前先确认"当前项目"就是这个仓库的项目。
     *
     * 真机事故：读 A 仓库、写 B 项目 ⇒ PEIS 的项目里长出了我们仓库的 `src/ai` 节点，
     * 而我们仓库那个项目被改名成「PEIS」。
     *
     * 核对不上时不硬写：**先清陈旧锁、再按本次仓库重新绑定**，如实记进 notes。
     * 判定本身是纯函数（`decideLandingRebind`），所以它**能被单测真的测到**
     * —— 我第一版把整件事写在一体化 e2e 里，注入验证时它不变红，等于没测。
     */
    if (options?.expectRoot !== undefined) {
      /** 统一走 `ensureLanding`（0.3.57）：判据、清锁、重绑只有一处实现。 */
      const landing = await this.ensureLanding(options.expectRoot);
      if (landing.note !== undefined) notes.push(landing.note);
    }
    /**
     * **落库前先把根扶正**（0.3.41）。
     *
     * ## 为什么在这里，而不是落库后
     *
     * 我先前在落库后改父子关系，撞上领域层两条**正确**的不变量：提根 ⇒ `C13：项目根唯一`、
     * 降级旧根 ⇒ `E_CYCLE：不能挂到自己的子孙下面`（旧根正是项目本体的父）。
     * `E_CYCLE` 是树的基本性质，**事后不可能修**；而模型的输出只是"待整理的中间产物"
     * （`AiTree.nodes` 用数组下标表示父子），**在这里重排既合法又零丢失**。
     *
     * ## 为什么分批路径不整形
     *
     * 分批时每一片是**局部树**（只覆盖一个分片），片内的"根"不是整棵树的根 ——
     * 在那儿整形等于每片各自换一个根。整棵树的根只能等**全部片落库之后**看，
     * 而那正是落库后那条走不通的路 ⇒ **分批树不做这项整形**。
     */
    if (options?.partialView !== true) {
      const reshaped = reshapeRootToProjectBody(tree, tree.projectName ?? '');
      if (reshaped.reshaped) {
        /** 局部重绑参数即可：方法内后续引用 `tree` 的地方自动用上新形状。 */
        tree = reshaped.tree;
        if (reshaped.note !== undefined) notes.push(reshaped.note);
      }
    }
    /**
     * ⚠️ **必须 `let`**（0.3.60，对抗/并发处理）：下面清完自动草稿会刷新 `workingGraph`，
     * 而下游的 `liveByName` / `liveNodesForStale` / 身份索引 / `existingById` 全都读
     * `graph` 与 `derived`。若它俩停在**删除前**的快照，复用层就可能认领"刚被删掉的节点 id"
     * 当复用目标或当父节点 ⇒ 子节点写入被拒（`E_NOT_FOUND` / "父节点未建成"），
     * 或对已删节点打 `stale` 失败而**静默不计**（`staleMarked` 偏小、无 note）。
     * 用户看到的是"重建后一堆失败、节点又变少"。
     */
    let { graph, derived } = await this.derive();
    const failures: Array<{ name: string; reason: string }> = [];
    /**
     * 本轮会被 AI 覆盖的、**人改过优先级的**节点（循环里收集，循环后一次性审核）。
     * 逐节点弹窗是不可接受的打扰 —— 见循环末尾那段说明。
     */
    const pendingPriorityOverwrites: Array<{ nodeId: string; name: string; priority: number }> = [];
    let created = 0;
    let updated = 0;
    let removed = 0;
    let workingGraph = graph;
    /**
     * **「完成度初判」给了几条？一条都没给时要如实说出来。**
     *
     * 真机现场（AIG 重建，2026-10-11）：33 个节点**一个都没带 `progress`**，而新节点在存储里的
     * 默认值就是 `progress: 0` —— 于是看板显示 `整体 0.0%`，读起来像"这个项目什么都没做"，
     * 而仓库里明显有大量已完成代码。根因是提示词里"看不见就省略（不要猜 0）"这句，
     * 与"省略会被显示成 0%"是**互相矛盾**的：存储层根本表达不了"未评估"。
     *
     * 两头一起收紧：提示词改成**必须给**（看不到就给带依据的 0），这里再兜一层 ——
     * 真的一条都没给时，明确告诉用户"0% 是未评估，不是没做"。
     */
    const estimatedCount = tree.nodes.filter((node) => node.progress !== undefined).length;
    const progressNotes: string[] =
      estimatedCount === 0 && tree.nodes.length > 0
        ? [
            `⚠ 本轮**没有任何完成度初判**（${tree.nodes.length} 个节点都没给 progress）：` +
              '看板上的 0% 表示**未评估**，不是"没做"。',
          ]
        : [`完成度初判：${estimatedCount} / ${tree.nodes.length} 个节点给了 progress。`];

    /**
     * **根节点看起来像"某个端/子应用"时如实提醒**（0.3.30，真机 PEIS 现场）。
     *
     * 那次建树的根 = 「移动端外出登记」，于是 Web 门户 / 桌面客户端 / AI 接口服务
     * 全被挂到了**移动端下面** —— 用户看到的是"PEIS 是个 web 应用，为什么被判成 mobile 应用"。
     * **节点一个都不缺，错的是层级方向**。
     *
     * 提示词里已经加了"根必须是项目本体"的硬规则，但**提示词管不住模型**（这条正是它违反过的），
     * 所以再加一道事后检查：名字里带端/面词就先提醒 —— **不自动改**（自动改会掩盖问题，
     * 而且"移动端外出登记"这种名字也可能是真的项目名）。
     */
    const rootNodes = tree.nodes.filter((node) => node.parent === null || node.parent === undefined);
    /**
     * 词表**已抽到 `domain/root-normalize.ts`**（0.3.48）：树体检要用同一份判据，
     * 两处各写一份迟早分叉（我这轮的教训见 `pickMostLikeProject` 的注释）。
     * 这里只是给共用函数起个短名，**不是第二份实现**。
     */
    const looksLikeEndpoint = looksLikeEndpointName;
    if (rootNodes.length === 1 && looksLikeEndpoint(rootNodes[0]!.name)) {
      const others = tree.nodes.filter(
        (node) => node.parent === null || node.parent === undefined ? false : true,
      );
      progressNotes.push(
        `⚠ **根节点「${rootNodes[0]!.name}」看起来是"某个端/子应用"，不像项目本体**：` +
          '若这个项目是多端工程（Web + 客户端 + 移动端…），把它当根会让**其余各端全挂到它下面**，' +
          '层级方向整个反掉。建议重建成「' +
          `${tree.projectName}」为根、各端作为**并列**的大功能。` +
          `（本轮共 ${others.length} 个节点挂在这个根之下——是真的项目名叫这个，可以忽略本条。）`,
      );
    }
    if (estimatedCount === 0 && tree.nodes.length > 0) {
      debugBus.warn(
        'ai',
        '本轮建树没有任何完成度初判：看板上的 0% 表示"未评估"，不是"没做"（提示词已要求必须给，这轮模型没照做）',
      );
    }

    // ① 先清掉"没人动过的**阶段 A** 草稿"（阶段 B 改写阶段 A 的骨架，§6.4b）
    //
    // 只清阶段 A 的目录骨架（`autoCreated` 且**没有** AI 权重来源），理由：
    // ① AI 树的命名与目录骨架完全不同，追加会得到一堆语义重复的节点；
    // ② AI 上次建出的树**必须留着** —— 否则"重跑一次"会把人工已经推进过的
    //    AI 节点连同进度一起埋掉，那是最不能接受的一种自动清理。
    /**
     * **本轮"提到过"的判据：名字 + 身份键 + 引用路径**（FR-158）。
     *
     * 为什么三样都要收：下面"清自动草稿"要判"这条枝本轮是不是没再被提到"，
     * 而复用层（`findReusableNode`：身份 → 同名 → 引用重叠）判的是**同一件事**。
     * **两处各判一套就是 bug**（2026-09-25 补 e2e 时抓到）：
     * 模型**换了说法**重提同一批路径（`{a,b}` → `{a}`）时，清理只比名字 ⇒ 先把这条枝当草稿删掉，
     * 复用层再找不到它 ⇒ 这一轮的工作**整枝丢掉**、下一轮又建回来（节点数来回抖，
     * 正是用户那句"节点一直在变、进度推不动"）。
     * e2e「同父下已有 `{a,b}` 的枝，再提 `{a}` ⇒ 必须复用而不是新建」第一次跑就红在这里，
     * 所以这份判据**只留一处**：清理与复用都从这里读。
     */
    const proposedNames = new Set<string>();
    const proposedIdentities = new Set<string>();
    const proposedTokens: string[][] = [];
    for (const proposed of tree.nodes) {
      proposedNames.add(proposed.name);
      proposedIdentities.add(identityKeyOf({ name: proposed.name, refs: proposed.refs }));
      const tokens = refTokensOf({ refs: proposed.refs });
      if (tokens.length > 0) proposedTokens.push(tokens);
    }
    /**
     * 某个既有节点本轮**有没有被提到**（判据与复用层同一口径）。
     *
     * ⚠️ **只对"上次 AI 建出的树"（`weightSource === 'ai'`）用**：阶段 A 的目录/关键文件骨架
     * 是被整体改写的对象，"引路径重叠"在那里不算"提到过"（见下面清理循环里的分档说明）。
     *
     * 判据方向刻意**偏保守**：只要名字、身份键、引用路径任一条对得上就算"提到过" ⇒
     * 结果只会是"少删几个空壳"，绝不会是"删掉本轮刚要复用的那条枝"。
     */
    const mentionedThisRoundScope: MentionScope = {
      names: proposedNames,
      identities: proposedIdentities,
      tokens: proposedTokens,
    };

    if (options?.replaceAutoDraft !== false && options?.deferGlobalScope !== true) {
      /**
       * **清理判据只有一处**（`removeUntouchedDrafts`，0.3.61 抽出）：
       * 分批路径把这一步推迟到整轮结束，用**所有片提案的并集**跑同一条判据
       * （见 `finalizeShardedScope`）—— 这样既不会"第一片按本片清掉别的片"，
       * 也不会因为分片而**永远不清**（大仓库"只增不减"）。
       */
      const cleaned = await this.removeUntouchedDrafts(workingGraph, derived, mentionedThisRoundScope);
      removed += cleaned.removed;
      for (const failure of cleaned.failures) notes.push(failure);
      if (cleaned.keptForWork > 0) {
        notes.push(
          `另有 ${cleaned.keptForWork} 个"没人动过"的自动枝**没清**：它们的子树里还有动过的节点` +
            '—— 删除是整枝的，会连带埋掉那些（保留优先于收缩，只删记录那套不适用这里）',
        );
      }
      if (cleaned.removed > 0) {
        notes.push(
          `已先清掉 ${cleaned.removed} 个**没人动过**的自动节点（阶段 A 骨架 + 上次 AI 建出且进度仍为 0 的），` +
            '避免"重跑只增不减"；有过进度 / 状态 / 门控的一律保留（仅删记录，可回滚）',
        );
        const refreshed = await this.derive();
        workingGraph = refreshed.graph;
        /**
         * **三份快照必须一起刷**（0.3.60）：`graph`/`derived` 是下游索引
         * （`liveByName` / `liveNodesForStale` / 身份索引）的数据源，
         * 只刷 `workingGraph` 会让索引里留着**刚被删掉的节点 id**。
         */
        graph = refreshed.graph;
        derived = refreshed.derived;
      }
    }

    const idByIndex: Array<string | null> = [];
    /**
     * 全树（活节点）按名字索引。
     *
     * 用户反馈："相同的节点这里有一个那里有一个" —— 原来只在**同一个父**下按名字查重，
     * 模型把同一个功能点挂到别处（或两次建树根名不同）就会再建一个同名节点。
     */
    const liveByName = new Map<string, NodeRecord>();
    for (const candidate of Object.values(graph.nodes)) {
      if (derived.nodes.get(candidate.id)?.derivedState === 'removed') continue;
      if (!liveByName.has(candidate.name)) liveByName.set(candidate.name, candidate);
    }
    /** 本轮已经复用/用过的既有节点（同一个节点不该被两个位置同时认领）。 */
    const usedIds = new Set<string>();
    /**
     * **本轮某个身份键已经被哪个节点占住**（FR-158 ⑤：提案 ↔ 提案 的去重）。
     *
     * 与 `usedIds` 的区别：`usedIds` 是"既有节点只能被认领一次"，而这张表还要把
     * **本轮新建/复用的结果**记下来，好让后面那些"引用相同"的提案并进同一个节点
     * —— 少了它，同一轮里重复的分支就会各自新建（实测：5 棵 refs 全为 `src/ai` 的分支）。
     */
    const claimedKeyToId = new Map<string, string>();
    /**
     * 本轮树里提出过的**身份键**与**名称**（FR-158 ③：判断"某个旧节点本轮是不是没再被提到"）。
     *
     * 两者在函数开头就收了（`proposedIdentities` / `proposedNames`）—— 因为**草稿清理**也要用
     * 同一份判据，早先这里另外收一份、只比名字，两套判据当场就打起来了（见函数开头那段说明）。
     */
    let reused = 0;
    const reusedNames: string[] = [];
    /**
     * 既有活节点（FR-158 ③ 的 stale 处理与"回归撤销"都要用）。
     *
     * 刻意在循环**之前**建好：循环内的"新建分支"也要查它（同名回归要撤销老标记），
     * 放在循环后面会踩 TDZ。
     */
    const liveNodesForStale = Object.values(graph.nodes).filter(
      (candidate) => derived.nodes.get(candidate.id)?.derivedState !== 'removed',
    );
    /** FR-158 ③ 的计数与名单（循环内与收尾都要用，所以在这里先声明）。 */
    let staleMarked = 0;
    let staleCleared = 0;
    const staleNames: string[] = [];
    /** 单一根规范化要如实说出来的两件事（改了什么、为什么改）。 */
    const rootNotes: string[] = [];
    /** 模型给的顶级节点里，哪一个已经被认成"既有根本身"（只认一次）。 */
    let usedRootAsItself = false;

    /**
     * **单一根不变量**（用户实测反馈："顶级节点按理就只有一个，我用它看了 dsh-project-manager
     * 出现好几个顶级节点"）。
     *
     * 根因：模型给的 `parent: null` 有几个，就建几个顶级节点；跑两次 AI 建树、两次根名不一样
     * （实测那棵树就是 `侧边栏实时进度看板` 与 `侧边栏实时进度看板插件` 两个根），于是多根。
     *
     * 规则（项目根是**项目本身**，不由模型决定）：
     * - 已有活根 → 模型给的顶级节点全部挂到**既有根**下；
     * - 还没有根 → 用模型的**第一个**顶级节点当根，其余顶级节点挂到它下面（并如实记一条说明）。
     */
    const liveRootOf = (snapshot: typeof workingGraph): string | undefined =>
      snapshot.rootIds
        .map((id) => snapshot.nodes[id])
        .find(
          (candidate) =>
            candidate !== undefined &&
            candidate.parentId === null &&
            derived.nodes.get(candidate.id)?.derivedState !== 'removed',
        )?.id;
    let rootId = liveRootOf(workingGraph);
    /** 还没有根时，采用**第一个**顶级节点当项目根（其余顶级节点挂到它下面）。 */
    const topLevelIndexes = tree.nodes
      .map((node, index) => (node.parent === null ? index : -1))
      .filter((index) => index >= 0);
    const adoptedRootIndex = rootId === undefined ? (topLevelIndexes[0] ?? -1) : -1;
    const modelRootCount = topLevelIndexes.length;
    const adoptedRootName = adoptedRootIndex >= 0 ? tree.nodes[adoptedRootIndex]?.name : undefined;
    if (rootId !== undefined && modelRootCount > 0) {
      rootNotes.push(
        `模型给了 ${modelRootCount} 个顶级节点，已全部挂到**既有项目根**下（项目根唯一：根不由模型决定）`,
      );
    } else if (adoptedRootIndex >= 0) {
      if (modelRootCount > 1) {
        rootNotes.push(
          `模型给了 ${modelRootCount} 个顶级节点，已把第一个「${adoptedRootName ?? ''}」当项目根，其余挂到它下面（项目根唯一）`,
        );
      }
    }

    /**
     * 既有节点的**身份键索引**（FR-158）。
     *
     * 只收已登记的 `identity`：没有登记的老节点不在这里"现算身份"——
     * 现算会把 `weight` 这类非功能点节点按目录路径误配成功能点。
     * 它们的身份在**首次被复用时补录**（见下面的 reuseKey），第二次建树起就能按身份认了。
     */
    const identityByNodeId = new Map<string, string>();
    for (const candidate of Object.values(graph.nodes)) {
      if (derived.nodes.get(candidate.id)?.derivedState === 'removed') continue;
      if (candidate.identity !== undefined && candidate.identity !== '') {
        identityByNodeId.set(candidate.id, candidate.identity);
      }
    }
    /** 身份键 → 既有节点（首个命中者）。 */
    const identityIndex = new Map<string, NodeRecord>();
    for (const candidate of Object.values(graph.nodes)) {
      if (derived.nodes.get(candidate.id)?.derivedState === 'removed') continue;
      const key = identityByNodeId.get(candidate.id);
      if (key !== undefined && !identityIndex.has(key)) identityIndex.set(key, candidate);
    }

    /**
     * **丢弃指向不存在路径的 refs**（0.3.49，用户口径："**丢弃吧**"）。
     *
     * ## 为什么建树路径要丢，而工具路径只告警
     *
     * `refs` 是**身份键**的输入（`identityKeyOf({ name, refs })`）——
     * 路径写错，下次建树就按错路径认节点 ⇒ **同一个功能点被认成两个**，树越建越乱。
     *
     * 两处策略**故意不同**：
     * - **建树（批量）**：模型一次性给出几十上百条，没人会去逐条校对 ⇒ **假路径必须丢掉**，
     *   否则它们会长期污染身份键；
     * - **工具 `pm_progress` / `patchNode`（人工）**：那里"先声明后创建"是**真需求**
     *   （人会先写路径再写代码），所以只告警、照写。
     *
     * ## 拿不到工作区根时**不丢**
     *
     * 没有根就没法判"存在不存在" —— 宁可保留，也不要在没有依据时把真路径删掉。
     */
    const discardRoot = this.boundRoot;
    const droppedRefs: Array<{ node: string; target: string }> = [];
    const effectiveRefsOf = (node: AiTreeNode): Array<{ type: AiRefType; target: string }> => {
      const refs = node.refs ?? [];
      if (discardRoot === undefined || discardRoot === '') return [...refs];
      const kept = refs.filter((ref) => existsSync(join(discardRoot, ref.target)));
      if (kept.length !== refs.length) {
        const keptTargets = new Set(kept.map((ref) => ref.target));
        for (const ref of refs) {
          if (!keptTargets.has(ref.target)) droppedRefs.push({ node: node.name, target: ref.target });
        }
      }
      return kept;
    };

    for (const [index, node] of tree.nodes.entries()) {
      /** 过滤后的 refs —— 本循环里**一律用它**，不许再用 `node.refs`。 */
      const effectiveRefs = effectiveRefsOf(node);
      const reuseKey = identityKeyOf({ name: node.name, refs: effectiveRefs });
      /**
       * **同一轮里"引用相同"的提案必须并进同一个节点**（FR-158 ⑤，本条是"重复分支"的真凶修法）。
       *
       * 实测现场：树上有 **5 棵 refs 全是 `src/ai` 的分支**（`AI 建树与推理` / `AI 驱动建树` /
       * `AI 辅助建树` / `AI 建树能力` / `AI 解析与建树`），外加两条 refs 全是 `src/ai/prompt.ts`
       * 的叶子（`建树提示词编排` / `建树提示词组织`）。
       *
       * 根因**不是**身份匹配没写，而是它只做了一半：`findReusableNode` 会把提案匹配到**既有**节点，
       * 但 `claimedIds` 又规定"一个既有节点只能被认领一次" —— 于是**同一次建树里**模型提出的
       * 第 2、3 个同引用提案找不到可认领对象，就被**当成新节点建了出来**。
       * 换句话说：去重只做了"提案 ↔ 既有"，漏了"**提案 ↔ 提案**"。
       *
       * 现在的判据：身份键（`refs` 派生）在本轮已经被某个节点占住 ⇒ **这一支并进去**，
       * 记一条 note 说明并到谁身上，然后不再新建。模型"换个说法再提一次"是常态，
       * 靠这一条才能真正收敛（用户口径："让建树认领既有分支"）。
       */
      const claimedEarlier = claimedKeyToId.get(reuseKey);
      if (claimedEarlier !== undefined) {
        idByIndex[index] = claimedEarlier;
        usedIds.add(claimedEarlier);
        notes.push(
          `「${node.name}」与「${workingGraph.nodes[claimedEarlier]?.name ?? claimedEarlier}」引用相同` +
            `（${reuseKey}）：并进同一个节点，本支不再新建。`,
        );
        continue;
      }
      /**
       * 已有活根时：**模型给的顶级节点若就是那个根本身**（名字相同），仍然按"它就是根"处理
       * （parentId 保持 null，于是在 `existing` 查找里命中既有根 → 记 updated，而不是又建一个）。
       * 少了这一步，重复建树会把根挂到自己下面，凭空多出同名节点（实测：e2e "重复建树不得再新建节点" 立刻红）。
       */
      const existingRootName = rootId !== undefined ? (workingGraph.nodes[rootId]?.name ?? '') : '';
      /**
       * **片根"跟现有根同源" ⇒ 直接并到那个根上，不再新建节点**（0.3.50 真机教训）。
       *
       * ## 现场
       *
       * 分批时各片报的"项目根"名字会略有出入：
       *
       * ```
       * 片1 的根「PEIS 体检管理系统」  ← 建出了根
       * 片2 的根「PEIS 体检信息系统」  ← 名字不同 ⇒ 原来当成一个新子节点建出来
       * 片N 的根「PEIS」              ← 同上
       * ```
       *
       * 真机结果：树上多出「PEIS 体检信息系统」（**14 个孩子**）与「PEIS」（**8 个孩子**）
       * 两个**包装层** —— 正是用户明确要消掉的东西；项目名还被写成了 `"PEIS"`。
       *
       * ## 为什么不能只把 parentId 设成 null
       *
       * 那会**试图造第二个根**（`C13` 直接拒绝），而它下面的孩子会连带全失败。
       *
       * ## 所以：别名到既有根
       *
       * 把这一片的"项目名根"**映射到既有根**（`idByIndex[index] = rootId`）然后跳过创建 ——
       * 于是这一片的所有子节点**直接挂到根下**，等于把那层包装扁平化掉。
       * 判据用"同源"（公共前缀够长，与 `root-normalize` 同一口径），名字有出入也认得出。
       */
      const sameOriginRootAlias =
        node.parent === null &&
        rootId !== undefined &&
        existingRootName !== '' &&
        node.name.trim() !== existingRootName.trim() &&
        projectNamePrefixLength(existingRootName, node.name) >= 4 &&
        projectNamePrefixLength(existingRootName, node.name) * 2 >=
          Math.min(coreNameOf(existingRootName).length, coreNameOf(node.name).length);
      if (sameOriginRootAlias) {
        idByIndex[index] = rootId;
        usedIds.add(rootId);
        notes.push(
          `「${node.name}」与项目根「${existingRootName}」同源（都是项目本体）⇒ **并到根上**，` +
            '不再另起一个节点（这一支的子节点直接挂根下）',
        );
        continue;
      }
      const isExistingRootItself =
        node.parent === null &&
        rootId !== undefined &&
        !usedRootAsItself &&
        /** 同源不同名的情形已在上面**别名到根**（`sameOriginRootAlias`），这里只认完全同名。 */
        node.name === existingRootName;
      if (isExistingRootItself) usedRootAsItself = true;
      const parentId =
        node.parent !== null
          ? (idByIndex[node.parent] ?? null)
          : index === adoptedRootIndex || isExistingRootItself
            ? null // 项目根（第一个顶级节点，或既有根本身）
            : rootId !== undefined
              ? rootId // 已有根 → 挂到既有根下
              : (idByIndex[adoptedRootIndex] ?? null); // 刚建出的新根 → 挂在它下面
      if (node.parent !== null && parentId === null) {
        failures.push({ name: node.name, reason: `父节点 #${node.parent} 未建成` });
        idByIndex[index] = null;
        continue;
      }
      /**
       * ── 复用既有节点：**先按身份键，再按同父同名**（FR-158，本轮才真正接线） ──────────
       *
       * ⚠️ **这里曾经漏接了身份匹配**：`domain/identity.ts::findReusableNode` 写好了却**没有任何调用方**，
       * 于是建树实际只按"同父 + 同名"匹配 ⇒ 模型换个说法（`领域模型与进度计算` → `项目扫描与领域模型`）
       * 就长出一个**新节点**，旧节点留着 ⇒ 节点只增不减、分母被灌水、进度推不动。
       * 这正是用户最初那个痛点的真正病根（此前只修了"同名复用"这一半）。
       *
       * 现在的判据顺序（命中即止）：
       * 1. **身份键相同**（`refs` 路径派生）→ 复用，并顺手补登记 `identity`（存量树靠这一步收敛）；
       * 2. **同父同名** → 复用（老的兜底路径）；
       * 3. 都不中 ⇒ 下面按"同名全树复用"或新建处理。
       */
      const identityOfNode = (id: string): string => identityByNodeId.get(id) ?? '';
      const claimedIdentity = (key: string): boolean => {
        for (const id of usedIds) if (identityOfNode(id) === key) return true;
        return false;
      };
      const existingById = new Map<string, IdentityNode>();
      for (const candidate of Object.values(graph.nodes)) {
        if (derived.nodes.get(candidate.id)?.derivedState === 'removed') continue;
        existingById.set(candidate.id, {
          id: candidate.id,
          name: candidate.name,
          parentId: candidate.parentId,
          ...(candidate.refs !== undefined ? { refs: candidate.refs } : {}),
          ...(candidate.identity !== undefined ? { identity: candidate.identity } : {}),
        });
      }
      const match = findReusableNode({
        name: node.name,
        ...(effectiveRefs.length > 0 ? { refs: effectiveRefs } : {}),
        existingById,
        claimedIds: usedIds,
        identityOf: identityOfNode,
        hasLiveRoot: rootId !== undefined,
        /**
         * 引用路径读取器：给"目录改名/移动"兜底（身份键是**整串路径集合**的指纹，改名后整体变掉）。
         * 排在**同名之后** —— 同名是更强的语义信号，不能反过来。
         */
        refsOf: (id) => refTokensOf({ refs: existingById.get(id)?.refs }),
      });
      /**
       * ── 这里曾有一支"**并列副本预防**"（批次 64 加、批次 74 删）────────────────────────
       *
       * 原意：上面三层只回答"提案 ↔ **既有节点**"，所以模型把同一批路径挂到**同一个父**下时会各建一份
       * （真机后果：一棵树下五个 `refs=src/ai` 的并排分支）。于是补了一层"同父下已有 refs 互为子集的
       * 活节点 ⇒ 复用"。
       *
       * **删掉的理由：它结构上不可达。** 上面第 ③ 层（`findReusableNode` 的"引用路径有重叠就复用"）
       * 是**全树**扫的，而"互为子集"必然"有交集"，两层的"未被认领"守卫又是同一个 `usedIds`
       * ⇒ 只要这一支能命中，第 ③ 层早就命中了（甚至可能命中别的节点，那时 `match` 已有值，这一支照样不跑）。
       * 批次 74 补 e2e 时确认：`{a,b}` → `{a}` 这个形状就是第 ③ 层接住的。
       *
       * 留一个"看起来在保护、实际永不触发"的判据，正是本项目最忌讳的坑（"实现了但不生效"），
       * 所以直接删。**别再把它当兜底**：真要收紧第 ③ 层的宽口径（它对跨父也生效），
       * 那是改第 ③ 层本身，而不是在这里并排再写一套判据。
       */
      const existing: NodeRecord | undefined =
        match === undefined ? undefined : graph.nodes[match.id];

      if (existing !== undefined) {
        idByIndex[index] = existing.id;
        updated += 1;
        usedIds.add(existing.id);
        // 认领既有节点后也要占住这个身份键（FR-158 ⑤），否则同一轮后面的同引用提案会另起一枝
        claimedKeyToId.set(reuseKey, existing.id);
        const structural: string[] = [];
        /**
         * **换名 / 挂父**：身份相同 ⇒ 就是同一个功能点，模型这次的说法与位置应当接受。
         *
         * 不这么做的后果（实测推演过）：复用 A 却留着名字 A，下次模型再提新名 B 又匹配不上
         * ⇒ 又新建一个 B ⇒ 节点照样增长。"身份相同就跟着改名"才是收敛的关键一步。
         * 挂父前查环：绝不能把一个节点挂到自己的子孙下面（那会把树撕成环）。
         */
        const subtree = subtreeIds(derived.index, existing.id);
        if (
          existing.parentId !== parentId &&
          parentId !== existing.id &&
          (parentId === null || !subtree.includes(parentId))
        ) {
          structural.push('parentId');
        }
        if (existing.name !== node.name) structural.push('name');
        if (structural.length > 0) {
          /**
           * 改名与挂父走**两个不同的内核**：`patchNode` 管字段（`PatchFields` 里**没有** `parentId`，
           * 硬塞进去会被静默忽略 —— 所以这里绝不能图省事塞一个 `parentId`），
           * 父子关系必须走 `reparentSubtree`（它带重复枝/成环保护与自己的审计记录）。
           */
          if (structural.includes('name')) {
            const renamed = await this.patchNode({
              nodeId: existing.id,
              patch: { name: node.name },
              by: 'user',
              reason: '按身份复用并按本轮改名 —— FR-158：同一功能点只该有一个节点',
            });
            if (renamed.status !== 'ok') {
              notes.push(
                `「${existing.name}」按身份复用成功，但改名为「${node.name}」被拒（${
                  'message' in renamed && typeof renamed.message === 'string' ? renamed.message : renamed.status
                }），仍叫原名`,
              );
            }
          }
          if (structural.includes('parentId')) {
            const moved = await this.reparentSubtree({
              nodeId: existing.id,
              parentId,
              by: 'user',
              reason: '按身份复用并按本轮挂点 —— FR-158：结构变化跟着模型走，但不新建节点',
            });
            if (moved.status !== 'ok') {
              notes.push(
                `「${node.name}」按身份复用成功，但挂到新父节点被拒（${
                  'message' in moved && typeof moved.message === 'string' ? moved.message : moved.status
                }），保持在原位置`,
              );
            }
          }
        }
        if (match?.note !== undefined) notes.push(match.note);
        /**
         * **给已存在的节点补/刷描述 —— 但要省 token**（用户口径："修剪树时已有简述和简报的
         * 不必再次要求 AI 生成…省 token" + "未完成的如果某些会话动了节点功能是需要刷新描述的"）。
         *
         * 四档判据，只有"该写"的才写：
         * ① **已完成**（`done`）⇒ **跳过**：它的描述是**完成简报**（会话/人在收尾时改写的），
         *    AI 不许拿任务简述盖掉简报；
         * ② **没有描述** ⇒ 补上（建树/同步时顺手补全，树才越用越有信息量）；
         * ③ **有描述且没变旧**（`descriptionUpdatedAt` 不早于节点 `updatedAt`）⇒ **跳过**：
         *    描述还有效，重新生成纯属浪费 token（这是省 token 的主要来源）；
         * ④ **有描述但已变旧**（节点在描述写入之后又被改动过）⇒ **刷新**：
         *    用户说的"某些会话动了节点功能是需要刷新描述的"就是这一档。
         *
         * 判据用 `descriptionUpdatedAt` 而**不是** `updatedAt` 自己跟自己比 ——
         * 后者任何一次进度写入都会刷新，会把"报过一次进度"误判成"功能变了"（见 `mutatePatch` 的说明）。
         */
        if (node.description !== undefined && derived.nodes.get(existing.id)?.derivedState !== 'done') {
          const had = (existing.description ?? '').trim();
          const writtenAt = Date.parse(existing.descriptionUpdatedAt ?? '');
          const changedAt = Date.parse(existing.updatedAt);
          /** 描述是否"变旧"：写描述**之后**节点又被改过（时间戳都可信时才算）。 */
          const staleDescription =
            had !== '' &&
            Number.isFinite(writtenAt) &&
            Number.isFinite(changedAt) &&
            writtenAt < changedAt &&
            had !== node.description;
          if (had === '' || staleDescription) {
            const described = await this.patchNode({
              nodeId: existing.id,
              patch: { description: node.description },
              by: 'user',
              reason:
                had === ''
                  ? '建树时补充描述（原本没有；已完成节点不补，那是简报）'
                  : '描述已过时（写描述之后功能又被改动），按本轮刷新',
            });
            if (described.status === 'ok') {
              notes.push(had === '' ? `「${node.name}」补上了描述` : `「${node.name}」描述已刷新（功能有改动）`);
            }
          }
        }
        /**
         * **匹配即补录身份键**（FR-158）：老节点还没有 `identity` 就顺手登记，
         * 下次建树它就能按 `refs` 被认出来 —— 存量树靠这一步逐步收敛。
         * 只补空、不改已有值：身份一旦固定就不该被后续的 `refs` 漂移改写（否则认领链会断）。
         */
        if (!identityByNodeId.has(existing.id)) {
          const marked = await this.patchNode({
            nodeId: existing.id,
            patch: { identity: reuseKey },
            by: 'user',
            reason: '补登记稳定身份键（FR-158：建树幂等，存量树收敛）',
          });
          if (marked.status === 'ok') {
            identityByNodeId.set(existing.id, reuseKey);
          } else {
            notes.push(`「${node.name}」身份键未登记（${marked.status}），本次仍按名字复用`);
          }
        }
      } else if (
        /**
         * **同名节点全树复用**（用户反馈："相同的节点这里有一个那里有一个"）。
         *
         * 找到就复用，不再建一个孪生节点；并在 notes 里如实说明。
         * 为什么是"复用"而不是"搬过去"：搬动会改掉用户已经整理好的结构（还可能撞 C12/C9），
         * 复用只是"不重复建"，最保守。根节点不参与复用（它由单根规则决定）。
         */
        liveByName.has(node.name) &&
        (liveByName.get(node.name)?.parentId ?? null) !== null &&
        !usedIds.has((liveByName.get(node.name) as NodeRecord).id)
      ) {
        const sameName = liveByName.get(node.name) as NodeRecord;
        idByIndex[index] = sameName.id;
        usedIds.add(sameName.id);
        // 全树同名复用同样要占住身份键（FR-158 ⑤），否则同轮后面的同引用提案会另起一枝
        claimedKeyToId.set(reuseKey, sameName.id);
        reused += 1;
        reusedNames.push(node.name);
      } else {
        const added = await this.addNode({
          parentId,
          name: node.name,
          kind: node.kind,
          autoCreated: true,
          by: 'user',
          // 新节点一开始就带稳定身份键（FR-158）：下次建树按 `refs` 认它，模型换名字也不会再建一个
          identity: reuseKey,
          ...(effectiveRefs.length > 0 ? { refs: effectiveRefs } : {}),
          /**
           * **AI 给的描述直接写进 `description`**（用户诉求："AI 建树/修剪树/同步树时直接补充描述信息"）。
           *
           * **不做 `note` 回落**：`note` 的本义是"我凭什么这么判断"，它只留在 `weightDetail` 里供追溯。
           * 早先两者混用（`note` 被当成描述写进节点），于是节点描述里全是判断依据、
           * 而不是"这块要做什么" —— 语义一旦混过就再也分不开，宁可空着。
           */
          ...(node.description !== undefined ? { description: node.description } : {}),
          ...(node.weight !== undefined
            ? {
                weight: node.weight,
                weightSource: 'ai' as const,
                weightDetail: {
                  source: 'ai',
                  ...(node.note !== undefined ? { note: node.note } : {}),
                },
              }
            : {}),
        });
        if (added.status === 'ok' && added.nodeId !== undefined) {
          idByIndex[index] = added.nodeId;
          usedIds.add(added.nodeId);
          // 记下"这个身份键已经被它占了"（FR-158 ⑤）：后面同引用的提案并进它，不再新建
          claimedKeyToId.set(reuseKey, added.nodeId);
          created += 1;
          /**
           * FR-158 ③ 的"回归"路径：本轮**新建**的节点如果与某个带 `stale` 的老节点同名，
           * 说明那个功能点又回来了 —— 必须把老标记撤销，否则界面上会同时挂着一个"疑似遗留"和一个新节点，
           * 用户看到的是"它又要走、又刚来"这种自相矛盾的状态。
           */
          const revived = liveNodesForStale.find(
            (candidate) => candidate.stale === true && candidate.name === node.name,
          );
          if (revived !== undefined) {
            const cleared = await this.patchNode({
              nodeId: revived.id,
              patch: { stale: false },
              by: 'user',
              reason: '本轮建树又提到了这个节点（按名字回归），撤销 stale 标记（FR-158 ③）',
            });
            if (cleared.status === 'ok') staleCleared += 1;
          }
        } else {
          idByIndex[index] = null;
          failures.push({
            name: node.name,
            reason:
              'message' in added && typeof added.message === 'string'
                ? added.message
                : `写入被拒（${'code' in added ? String(added.code) : 'unknown'}）`,
          });
          continue;
        }
      }

      // 完成度初判：只在**从未写过进度**的节点上写，绝不覆盖人/会话写过的值（§9.3b 优先级）
      const nodeId = idByIndex[index];
      /**
       * **优先级初判**（用户诉求："优先级针对未完成的排序，优先做哪个"）。
       *
       * 两条纪律：
       * ① **人改过的不许覆盖**（`prioritySource === 'user'`）—— 与进度、权重同一个优先级口径：
       *    模型只能填"人还没表过态"的地方；
       * ② **已完成的节点不写** —— 优先级只服务"未完成里先做哪个"，给已完成节点标级没有意义，
       *    只会让界面多出一堆永远用不上的数字。
       */
      if (nodeId !== null && node.priority !== undefined) {
        const current = await this.nodeView(nodeId);
        if (current !== undefined && current.derivedState !== 'done') {
          /**
           * **人改过的优先级：允许 AI 覆盖，但必须过一次 ask 审核**（用户口径：
           * "人改过的节点可以被AI覆盖，需要项目进度审核权限(ask弹窗)"）。
           *
           * 这三者的差别很重要：
           * - 人**没**表过态 ⇒ 直接写（AI 初判本来就是干这个的）；
           * - 人**改过** ⇒ 先收集，循环走完**一次性**弹窗（逐节点弹窗会烦死人），
           *   批准才覆盖、拒绝就保留人的值并如实记进 notes；
           * - 通道不可用（无应答者 / 策略 never）⇒ `authorize` 返回拒绝 ⇒ 同样保留人的值，
           *   **fail-closed**，绝不静默覆盖。
           */
          if (current.prioritySource === 'user') {
            pendingPriorityOverwrites.push({ nodeId, name: node.name, priority: node.priority });
          } else {
            const marked = await this.patchNode({
              nodeId,
              patch: { priority: node.priority, prioritySource: 'ai' },
              by: 'user',
              reason: 'AI 建树时的优先级初判（未完成的先做哪个；人没表过态）',
            });
            if (marked.status === 'ok') {
              notes.push(`「${node.name}」优先级初判 ${node.priority}（1 最高，来源：AI）`);
            }
          }
        }
      }
      if (nodeId !== null && node.progress !== undefined && node.progress > 0) {
        const current = await this.nodeView(nodeId);
        const untouched =
          current !== undefined && current.selfState === 'pending' && current.progress === 0;
        if (untouched) {
          const written = await this.progress({
            nodeId,
            progress: node.progress,
            by: 'user',
            reason: 'AI 建树时的完成度初判（依据仓库现状；可被后续人工/会话值覆盖）',
          });
          if (written.status !== 'ok') {
            notes.push(
              `「${node.name}」的完成度初判未写入（${
                'message' in written && typeof written.message === 'string'
                  ? written.message
                  : written.status
              }）`,
            );
          } else {
            notes.push(`「${node.name}」完成度初判 ${Math.round(node.progress * 100)}%（来源：AI 初判）`);
          }
        } else if (current !== undefined && current.selfState !== 'pending') {
          notes.push(`「${node.name}」已有状态/进度，跳过 AI 初判`);
        }
      }
    }

    /**
     * ── FR-158 ③：**本轮建树没再提到的自动节点 → 记 `stale`，不删** ───────────────
     *
     * ## 为什么需要这一步（这是用户最初那个痛点的最后一块）
     *
     * 上面的"自动草稿清理"只覆盖**没人动过**的节点（`pending` + 进度 0 + 无门控）。
     * 凡是**报过一次进度**的旧自动节点就永久保留 —— 于是每跑一次建树，
     * 模型换个说法长出一批新节点、旧的又删不掉 ⇒ **只增不减、分母被灌水**
     * （用户原话："节点一直在变化…进度就无法推进甚至越来越小"）。
     *
     * 但也不能直接删：那些节点上有**人报过的进度**，自动删就是埋掉人的劳动。
     * 所以口径是 **标记 + 等用户确认**：`stale` 只是"疑似该走了"，**照常计入统计、照常参与进度**。
     *
     * ## 判据（保守）
     *
     * 同时满足才标：① 是自动生成的（`autoCreated`）；② **本轮没被认领**（`usedIds` 之外）；
     * ③ 状态已被推进（非 `pending` 或进度 > 0 —— 否则它早被上面的草稿清理删掉了）。
     * 另外：按**身份键**与**名称**双重判断"本轮是否真的没再提到"，两者有一个命中就不标。
     */
    for (const candidate of liveNodesForStale) {
      // ③ 被再次认领/复用 ⇒ 它又出现了，撤销 stale（"回来了就不算遗留"）。
      //    这半段对分批也安全：它只看**本片**用到的 id，不会冤枉别人。
      if (usedIds.has(candidate.id)) {
        if (candidate.stale !== true) continue;
        const cleared = await this.patchNode({
          nodeId: candidate.id,
          patch: { stale: false },
          by: 'user',
          reason: '本轮建树又提到了这个节点，撤销 stale 标记（FR-158 ③）',
        });
        if (cleared.status === 'ok') staleCleared += 1;
        continue;
      }
    }
    /**
     * ② **"整轮没再提到"的标记**：判据只有一份（`markStaleNotMentioned`）。
     *
     * 分批期间**不做**（`partialView` / `deferGlobalScope`）—— 一片只看到自己那块，
     * 让它判"没再提到"，结果是每片都把其余片刚建的节点标成遗留（真机 48/52 全被标）。
     * 整轮结束后由 `finalizeShardedScope` 用**并集**补做一次，语义与单次建树一致。
     */
    if (options?.partialView !== true && options?.deferGlobalScope !== true) {
      const stale = await this.markStaleNotMentioned(graph, derived, mentionedThisRoundScope);
      staleMarked += stale.marked;
      staleNames.push(...stale.names);
    }

    /**
     * ── **人改过的优先级：一次性 ask 审核后才覆盖**（用户口径见循环内那段说明）────
     *
     * 放在循环**之后**是刻意的：逐节点 `authorize` 会给用户弹 N 次窗（243 个节点的树不可用）。
     * 一次弹窗覆盖整批，拒绝时**全部保留**人的值 —— 半覆盖比不覆盖更难解释。
     */
    if (pendingPriorityOverwrites.length > 0) {
      const authorized = await this.authorize({
        action: 'ai-build-priority-overwrite',
        toolName: 'panel:ai-build',
        reason: `AI 建树想覆盖 ${pendingPriorityOverwrites.length} 个节点的优先级（这些是你手动改过的）：${pendingPriorityOverwrites
          .slice(0, 5)
          .map((item) => `「${item.name}」→${item.priority}`)
          .join('、')}${pendingPriorityOverwrites.length > 5 ? ' 等' : ''}`,
        agent: options?.agent,
        callId: options?.callId,
      });
      if (!authorized.ok) {
        notes.push(
          `有 ${pendingPriorityOverwrites.length} 个节点的优先级是**你手动改过的**，` +
            `本次 AI 建树想覆盖但未获授权（${authorized.message}）⇒ 已全部保留你的值`,
        );
      } else {
        let overwritten = 0;
        for (const item of pendingPriorityOverwrites) {
          const marked = await this.patchNode({
            nodeId: item.nodeId,
            patch: { priority: item.priority, prioritySource: 'ai' },
            by: 'user',
            reason: 'AI 建树覆盖优先级（已经人工审核授权）',
          });
          if (marked.status === 'ok') overwritten += 1;
        }
        notes.push(
          `已按审核授权覆盖 ${overwritten} 个**你手动改过**的节点优先级` +
            `（${pendingPriorityOverwrites.slice(0, 5).map((item) => `「${item.name}」→${item.priority}`).join('、')}` +
            `${pendingPriorityOverwrites.length > 5 ? ' 等' : ''}）；来源重新标为 AI`,
        );
      }
    }

    if (tree.projectName !== undefined && tree.projectName.trim() !== '' && options?.skipProjectNameWrite !== true) {
      const meta = await this.port.getMeta(this.projectId);
      if (meta) {
        await this.port.putMeta({
          ...meta,
          projectName: tree.projectName.trim(),
          updatedAt: this.deps.clock.now(),
        });
      }
    }

    return {
      projectName: tree.projectName?.trim() ?? workingGraph.projectName,
      created,
      updated,
      removed,
      failures,
      staleMarked,
      staleCleared,
      scope: mentionedThisRoundScope,
      // 单一根规范化与"同名复用"的说明放在最前面：它们改的是**结构**，比"新建了几个节点"更该先看到
      notes: [
        ...progressNotes,
        ...rootNotes,
        ...(droppedRefs.length > 0
          ? [
              /**
               * **丢弃了指向不存在路径的 refs**（0.3.49，用户口径："丢弃吧"）。
               *
               * 为什么必须丢（而不是像工具路径那样"只告警、照写"）：
               * refs 是**身份键**的输入 —— 路径写错，下次建树就按错路径认节点，
               * 于是"同一个功能点"被认成两个，树越建越乱。
               * 建树是**批量**写入，留着一批假路径没人会去逐条校对；工具路径是**人工**写入，
               * 那种场合"先声明后创建"是真需求，所以两处策略不同，这是刻意的。
               */
              `**丢弃了 ${droppedRefs.length} 条指向不存在路径的 refs**` +
                `（如「${droppedRefs[0]?.node ?? ''}」的 ${droppedRefs
                  .slice(0, 2)
                  .map((entry) => entry.target)
                  .join('、')}）—— 这类路径会让身份键算错，下次建树把同一个功能点认成两个`,
            ]
          : []),
        ...(reused > 0
          ? [
              `有 ${reused} 个节点与已有节点同名（${reusedNames.slice(0, 5).join('、')}${
                reusedNames.length > 5 ? ' 等' : ''
              }），已**复用**而不是再建一个 —— 避免"同名节点这里一个那里一个"`,
            ]
          : []),
        /**
         * FR-158 ③ 的如实交代：标了哪些、影响是什么、怎么处理。
         * **必须说清"还照常计入统计"** —— 否则用户会以为分母已经变小了。
         */
        ...(staleMarked > 0
          ? [
              `有 ${staleMarked} 个自动建的节点本轮没再被提到（${staleNames.slice(0, 5).join('、')}${
                staleNames.length > 5 ? ' 等' : ''
              }），已标为「疑似遗留」而不是直接删除 —— 它们上面可能有已报过的进度。` +
                '这些节点**照常计入统计**；确认确实不用了，再右键删除（看板与属性栏都会标出来）',
            ]
          : []),
        ...(staleCleared > 0
          ? [`有 ${staleCleared} 个曾标为「疑似遗留」的节点本轮又被提到，已撤销标记`]
          : []),
        ...notes,
      ],
    };
  }

  // ── 面板右键菜单的动作分发（FR-50–58b 的面板路径）────────────────────

  /**
   * **整理为单一根**（用户反馈"顶级节点按理就只有一个"，那是 AI 建树留下的历史数据）。
   *
   * 规范根取**子树任务点最多**的那一个（并列时取 `rootIds` 里靠前的，保证可重复）；
   * 其余顶级节点整枝并入它下面。逐枝独立判定：某一枝被拒（同名/成环/回滚锁）不影响其他枝，
   * 结果如实逐条返回。**只改父子关系，不删任何节点**（审计留 `reparent` 记录）。
   */
  /**
   * **会话忙闲记账**（由 `src/index.ts` 的 `agent/status` / `agent/disposed` 调用）。
   *
   * `running` = 这个会话开始干活；`idle` = 一次回合结束；`disposed` = 会话结束。
   * 看板据此告诉客户端"有没有人在跑"，好让进行中的图标在**会话真的在跑**时转圈，
   * 而不是只靠节点自己的 `updatedAt` 窗口去猜（那会漏掉"会话在跑但没写节点"的情形）。
   */
  noteSessionActivity(sessionId: string, status: 'running' | 'idle' | 'disposed' | string): void {
    if (sessionId === '') return;
    if (status === 'disposed') {
      this.busySessions.delete(sessionId);
      return;
    }
    if (status === 'running') {
      const at = this.deps.clock.now();
      const existing = this.busySessions.get(sessionId);
      /**
       * `nodeIds` 只在"这一段忙开始"时清空：`running` 对一个已经忙着的会话重复到达时
       * （每一步都可能来一条）保留本轮已记的节点，否则刚点亮一会儿又灭。
       */
      this.busySessions.set(sessionId, {
        at,
        nodeIds: existing?.nodeIds ?? new Map<string, number>(),
      });
      return;
    }
    if (status === 'idle') {
      /**
       * **回合结束：把这一轮动过的节点留成"上一轮"**（0.3.17，用户口径：
       * "标出有会话在跑 + 上一轮的节点"）。
       *
       * 为什么不能直接删：图表要能回答"这个会话**在弄哪块**"。而 `pm_*` 只在**收尾**时
       * 才写节点 —— 一个正在读代码/跑命令的长回合里，"本轮动过的节点"必然是空的，
       * 图上就一片静止（用户："COP 正在跑，流程图没有正确反馈"）。
       * 留住上一轮的清单，图就能说"它上一轮弄的是这几个"，而**不必**谎称"正在动它们"。
       */
      const entry = this.busySessions.get(sessionId);
      if (entry !== undefined && entry.nodeIds.size > 0) {
        this.lastTurnNodeIds.set(sessionId, [...entry.nodeIds.keys()].slice(0, MAX_LAST_TURN_NODES));
      }
      // 回合结束 = 这一刻没在跑；不进 `busySessions` 即可（保留旧值会让它一直"忙"）
      this.busySessions.delete(sessionId);
    }
  }

  /**
   * 记账：**这个会话这一轮动过这个节点**（由写路径在真正落盘后调用）。
   *
   * ## 闸门：只认"确实在忙"的会话
   *
   * 没在忙的会话动过节点是**常态**（面板操作、收尾补记、AI 建树都可能来自已经歇下的会话），
   * 那些节点**不该**被报成"正在跑"（0.3.13 的 e2e 钉过：一个从未 running 的会话写一个节点，
   * 不能因此进 `activeNodeIds`）。
   *
   * ## ⚠️ 但"查不到记账"不等于"不在忙"（0.3.16 真机事故）
   *
   * 真机现场：宿主**重启把内存记账清零**，而正在跑的会话是在重启**之前**开始跑的 ——
   * 它不会再收到一次 `agent/status: running`，于是这里 `entry === undefined` 直接 return，
   * **它的每一次写入都被静默丢弃** ⇒ `activeNodeIds` 恒为空 ⇒ 面板一个 loading 都没有
   * （用户："COP 正在跑，流程图没有正确反馈"）。
   *
   * 所以补一步**惰性认领**：查不到记账时，向 agent 的实时状态问一次
   * （`sessionStatusOf` 是 pull 语义、不依赖事件送达）；确实在 running 就当场建账并记上。
   * 事件路径仍是首选（它不需要额外查表）。
   */
  noteNodeTouched(sessionId: string | undefined, nodeId: string): void {
    if (sessionId === undefined || sessionId === '' || nodeId === '') return;
    let entry = this.busySessions.get(sessionId);
    if (entry === undefined) {
      if (this.sessionStatusOf(sessionId) !== 'running') return;
      entry = { at: this.deps.clock.now(), nodeIds: new Map<string, number>() };
      this.busySessions.set(sessionId, entry);
    }
    /**
     * ⚠️ **刻意不刷新 `entry.at`**（0.3.13 审查的 M2）：`at` 是"会话在忙"的信号新鲜度，
     * 只有 `agent/status: running` 该刷新它。若写入路径也刷，一个"agent 已经不在跑、
     * 但仍在写节点"的会话就永远不会因 TTL 过期 —— TTL 本来是为"漏收 idle 事件"兜底的。
     */
    entry.nodeIds.set(nodeId, Date.now());
  }

  /**
   * **活跃记账的内部状态**（诊断用，只读；0.3.16 新增）。
   *
   * 排查"流程图没有正确反馈"时必须能一眼区分：
   * - 会话确实没写过节点（`nodeCount: 0` 且有账）；
   * - 写了但记账被丢弃（**根本没有账**）—— 0.3.16 修的就是这条路径。
   */
  livenessDebugState(): {
    sessions: Array<{ sessionId: string; at: string; ageMs: number; nodeCount: number; newestNodeAgeMs: number | null }>;
    busyFromEvents: string[];
  } {
    const now = Date.now();
    const sessions: Array<{
      sessionId: string;
      at: string;
      ageMs: number;
      nodeCount: number;
      newestNodeAgeMs: number | null;
    }> = [];
    for (const [sessionId, entry] of this.busySessions) {
      const stamps = [...entry.nodeIds.values()];
      const newest = stamps.length === 0 ? null : Math.max(...stamps);
      sessions.push({
        sessionId,
        at: entry.at,
        ageMs: Number.isFinite(Date.parse(entry.at)) ? now - Date.parse(entry.at) : -1,
        nodeCount: entry.nodeIds.size,
        newestNodeAgeMs: newest === null ? null : now - newest,
      });
    }
    return {
      sessions,
      /** 事件路径记下的会话 id（有账的那些）；**缺账的忙会话**就是本轮要查的对象。 */
      busyFromEvents: [...this.busySessions.keys()],
    };
  }

  /**
   * **根节点归位**：项目本体被建成"某个端的子节点"时，把它提升为根（0.3.35）。
   *
   * 判据是**纯函数** `decideRootNormalize`（`domain/root-normalize.ts`，含三次真机现场与边界）。
   * 这里只负责"按决定搬节点"，并保证：
   *
   * - **不在部分视图下做**（分批路径的每片是局部树，根的概念不存在于单片里）；
   * - 用 `reparentNode` 搬（成环保护 + 审计 + 可回滚），不直接改图；
   * - **失败不影响建树结果**：归位是"整理"，整理不成不该把整次建树判失败。
   *
   * **公开方法**（`public`）：建树流程会自动调它，但**也要能单独触发** ——
   * 已经建好的树不该为了修一层层级而整个重建一次（那要花几万 token）。
   * 见 HTTP `POST /pm/roots/normalize`。
   */
  async normalizeProjectRoot(
    sessionId: string | undefined,
    /**
     * **本次要动的仓库**（0.3.57）：入口先核对落点。
     * 归位靠 `reparentNode` 落库，它走 `bindForCall(undefined)` ⇒ `pendingRoot`，
     * 所以不核对就可能把**别的仓库那棵树**的父子关系改掉。
     */
    expectedRoot?: string,
  ): Promise<{ moved: number; reason: string }> {
    try {
      /** 必须在 `derive()` 之前：derive 自己会把绑定拨到 `pendingRoot`。 */
      await this.ensureLanding(expectedRoot);
      const { graph, derived } = await this.derive(sessionId);
      /**
       * ⚠️ **归位必须作用在"刚才读的那棵树"所属的项目上**（0.3.38 真机取证）。
       *
       * 真机现场：面板看的是 A 工作区，而建树是给 B 工作区建的 —— 分批时**第一片落库就把
       * 绑定改成 B**，`derive(undefined)` 于是读到 B 的图、算出了要提升的节点 id；
       * 可紧接着 `reparentNode` 内部又 `bindForCall(sessionId)` **拨回 A** ⇒ 在那个项目里
       * 找 B 的节点 ⇒ `E_NOT_FOUND`。用户看到的结果是那句毫无信息量的
       * `{"ok":true,"moved":0,"reason":"归位失败（提根）：denied"}` ——
       * **点了按钮"没变化"**。
       *
       * 修法：把**读到的那个项目**显式绑回来再搬。`switchProject` 本身是幂等的
       * （同一个 id 进去时 `changed === false`，只是重置快照缓存），所以这里安全。
       */
      const targetProjectId = this.projectId;
      const targetRoot = this.boundRoot;
      if (targetRoot !== undefined && targetRoot !== '') {
        this.switchProject(targetProjectId, targetRoot, sessionId);
      }
      const alive = (id: string): boolean =>
        graph.nodes[id] !== undefined && derived.nodes.get(id)?.derivedState !== 'removed';
      const roots = graph.rootIds.filter((id) => alive(id));
      if (roots.length !== 1) {
        /**
         * ⚠️ **"没动"也必须留痕**（0.3.36）。
         *
         * 真机教训：我先只写了"成功搬动"的日志，结果归位**悄悄什么都没做**时，
         * 日志里一条都没有 ⇒ 我无法判断是"没跑到"还是"跑了但判据没命中"，
         * 只能靠猜。**判定类逻辑的默认分支必须说话。**
         */
        debugBus.info('ai', `根节点归位：顶级节点 ${roots.length} 个（不是 1），跳过`);
        return { moved: 0, reason: '顶级节点不是恰好 1 个，跳过归位' };
      }
      const rootId = roots[0] as string;
      const children = derived.index.childrenOf.get(rootId) ?? [];
      const decision = decideRootNormalize(
        graph.projectName,
        graph.nodes[rootId]?.name ?? '',
        children
          .filter((id) => alive(id))
          .map((id) => ({ id, name: graph.nodes[id]?.name ?? '' })),
      );
      if (decision.promoteId === null) {
        debugBus.info(
          'ai',
          `根节点归位：不动（项目名「${graph.projectName}」核心串「${decision.projectCore}」，` +
            `根「${graph.nodes[rootId]?.name ?? ''}」，子节点 ${children.length} 个）。${decision.reason}`,
        );
        return { moved: 0, reason: decision.reason };
      }

      const promoteId = decision.promoteId;
      /**
       * **让项目本体成为唯一的根**。
       *
       * ## 提根会被单根不变量挡下
       *
       * 真机取证的原文（0.3.38 补的诊断信息直接把它指出来了）：
       *
       * ```
       * 根节点归位失败（提根）：C13：项目根唯一：已存在顶级节点「Web 服务端」
       * ```
       *
       * `mutateReparent` 的检查表写着「**提升为根时已有活根 ⇒ `C13`**」，
       * 所以"把某个**非根**节点提为根"在根已存在时走不通。
       *
       * ## 但"根与根互换层级"是可以的（我 0.3.40 下错了结论）
       *
       * 我在 0.3.40 断言过"事后归位做不到"，理由是"降级旧根会成环（`E_CYCLE`）"。
       * **那个结论是错的** —— 我只试了搬"非根"节点。`mergeRoots()` 早就在用另一条路：
       * 把**根**挂到另一个**根**下面。成环检查是"从新父往上走，看会不会走到自己"，
       * 而被搬的是根 ⇒ 祖先只有它自己 ⇒ **永不成环**；根数 2 → 1 ⇒ **不触发 C13**。
       *
       * 于是两种情形各有出路：
       *
       * | 树的现状 | 做法 |
       * |---|---|
       * | **一个**根 + 本体是它的子节点（单次建树） | 提根（`parentId: null`）—— 此时根就是本体的父，提根不新增根 |
       * | **两个**根（分批建树每片各自成根） | 把"端"那个根**降级**到本体下（`decideRootCollapse` 判据） |
       *
       * ⚠️ **刻意不传 `sessionId`**：`reparentNode` 内部第一件事是 `bindForCall(sessionId)`，
       * 而具名会话会**按它自己的 cwd 重新解析根** ⇒ 把上面刚绑好的项目又拨走，
       * 搬动就会打到另一个项目上（真机就是 `E_NOT_FOUND`）。
       * 传 `undefined` ⇒ `bindForCall` 走"匿名"分支，认的就是上面绑定的那棵树。
       */
      /** 把归位结果里的 `code：message` 如实带出来（0.3.38 的教训：只记 status 等于没记）。 */
      const describeReject = (result: Awaited<ReturnType<typeof this.reparentNode>>): string =>
        'code' in result && typeof result.code === 'string'
          ? `${result.code}${'message' in result && typeof result.message === 'string' ? `：${result.message}` : ''}`
          : result.status;

      /** ① 先试"提根"：只有一个根、且本体是它的子节点时，这一步就能成。 */
      const promoteFirst = await this.reparentNode({
        nodeId: promoteId,
        parentId: null,
        reason: decision.reason,
      });
      if (promoteFirst.status === 'ok') {
        /**
         * 提根成功 ⇒ 原根与本体的其余子节点并入本体下面。
         * 顺序上**先提根再搬孩子**：反过来会把孩子挂到"即将失去根地位"的节点上，中间态更乱。
         */
        let moved = 1;
        for (const childId of children) {
          if (childId === promoteId || !alive(childId)) continue;
          const movedOne = await this.reparentNode({
            nodeId: childId,
            parentId: promoteId,
            reason: '根节点归位：原根的其余子节点并入项目本体',
          });
          if (movedOne.status === 'ok') moved += 1;
        }
        debugBus.info('ai', `根节点归位：提根 1 个、并入 ${moved - 1} 个。${decision.reason}`);
        return { moved, reason: decision.reason };
      }
      /**
       * ② **必须"先降旧根、再升本体"** —— 顺序反了的话两条路都会死。
       *
       * ## 我在这里犯过的错（0.3.43 自查）
       *
       * 我原来的顺序是"先试提根、失败再降级"。但**单根 + 本体是它的子节点**这种形状
       * （也就是最要紧的那一种）**两条路都死**：
       *
       * - 提根：`C13：项目根唯一`（根已存在）；
       * - 降级：只有**一个**根，没有"另一个根"可降 ⇒ `decideRootCollapse` 返回 `null`。
       *
       * 而 C13 自己的 `hint` 就写着答案：「**若要换根，请先把旧根并入新根下**」。
       * 按它做就是：**先把旧根挂到本体下**（此时根数 1 → 0，不成环：旧根的祖先只有它自己），
       * **再把本体提为根**（此时已经没有别的根 ⇒ 不触发 C13）。
       */
      const otherRoots = roots.filter((id) => id !== promoteId);
      const bodyName = graph.nodes[promoteId]?.name ?? '';
      const demotionReason =
        `根节点归位：把当前根「${graph.nodes[rootId]?.name ?? ''}」并入项目本体「${bodyName}」下面` +
        `（${decision.reason}）`;

      if (otherRoots.length > 0) {
        /**
         * ⚠️ **这里其实只可能是"单根 + 本体是它的子节点"**（0.3.59 深审发现）。
         *
         * 上面那道 `if (roots.length !== 1) return` 已经把**真正的多根**提前挡掉了，
         * 所以走到这里时 `roots.length` 恒为 1、`otherRoots` 恒为 `[rootId]`，
         * 而 `promoteId` 是 `rootId` 的**子节点**。于是下面那步"降级"等于
         * `reparentNode(rootId → promoteId)` —— **必然 `E_CYCLE`**（promoteId 的祖先里就有 rootId）。
         *
         * 也就是说这个功能**从来没有真正搬动过任何节点**（`moved` 永远 0），
         * 用户看到的就是"点了没变化"。真机日志里那条 `归位失败（降级旧根）：E_CYCLE`
         * 不是"这次刚好分不出本体"，而是**这条死路**。
         *
         * 所以这里**不再去试**：如实说清形状为什么改不了，并给出唯一有效的出路。
         * 真要支持多根，得先把上面那道 guard 放开，按 `decideRootCollapse` 收缩（另开工单）。
         */
        if (roots.length === 1) {
          const detail = describeReject(promoteFirst);
          const reason =
            `根节点归位做不到：当前形状是"单根 + 项目本体是它的子节点"` +
            `（根「${graph.nodes[rootId]?.name ?? ''}」→ 本体「${bodyName}」）。` +
            '把根挂到自己子孙下面必然成环（`E_CYCLE`），提根又会变成两个根（`C13`）——' +
            '**这个形状在事后改不了**。有效做法是**重建一次**：建树阶段的整形会在落库前把方向扶正。' +
            (detail !== 'ok' ? `（提根尝试：${detail}）` : '');
          debugBus.info('ai', reason);
          return { moved: 0, reason };
        }
        /**
         * **多个根**（分批建树每片各自成根）：直接按判据把"端"降级到本体下 ——
         * 根数 N → N-1，不触发 C13、不成环（被搬的是根）。
         */
        const collapse = decideRootCollapse(
          [...otherRoots, promoteId].map((id) => ({ id, name: graph.nodes[id]?.name ?? '' })),
          graph.projectName,
        );
        if (collapse === null) {
          const detail = describeReject(promoteFirst);
          debugBus.warn(
            'ai',
            `根节点归位失败（提根 ${detail}）；多个根但判据不成立（并列/同名/没一个像项目名）`,
          );
          return { moved: 0, reason: `归位失败：提根 ${detail}；多根但分不出本体` };
        }
        const demoted = await this.reparentNode({
          nodeId: collapse.demoteId,
          parentId: collapse.bodyId,
          reason: `根节点归位：${collapse.reason}`,
        });
        if (demoted.status !== 'ok') {
          const detail = describeReject(demoted);
          debugBus.warn('ai', `根节点归位失败（降级旧根）：${detail}`);
          return { moved: 0, reason: `归位失败（降级旧根）：${detail}` };
        }
        debugBus.info(
          'ai',
          `根节点归位：把「${graph.nodes[collapse.demoteId]?.name ?? ''}」降级到「${
            graph.nodes[collapse.bodyId]?.name ?? ''
          }」下面。${collapse.reason}`,
        );
        return { moved: 2, reason: collapse.reason };
      }

      /**
       * **只有一个根、而项目本体是它的子节点**：靠 `reparentNode` **做不到**。
       *
       * ## 这不是"没实现"，是树的性质
       *
       * 形状是 `旧根 R → 本体 B`（`B.parent === R`）。两种做法都死：
       *
       * | 做法 | 结果 |
       * |---|---|
       * | 提 B 为根 | `C13：项目根唯一`（根已存在） |
       * | 把 R 挂到 B 下 | `E_CYCLE` —— **B 的祖先链里就有 R**，父挂到子下必然成环 |
       *
       * C13 的 `hint` 写着"先把旧根并入新根下"，**但那个建议只适用于多根情形**
       * （旧根不是新根的祖先）；单根形状下它就会绕回来变成环。
       * 我一度按那个 hint 写了"先降后升"，自查时发现**第一步就成环** —— 那是死路，不能装作能走。
       *
       * ## 所以这里如实报告
       *
       * 这种形状的修法只有一条：**建树时别让它长成这样**。
       * 而那道防线在 0.3.41 已经落地了（`ai/root-reshape.ts`：落库前重排模型输出）。
       * 已建错的树只能**重建** —— 重建时整形会在落库前把根扶正。
       */
      const detail = `${decision.reason}；但**单根形状下无法靠改父子关系换根**：提根会被单根不变量（C13）挡下，而把旧根挂到本体下必然成环（E_CYCLE，本体的祖先链里就有旧根）。这种情况只能重建 —— 建树时整形（0.3.41）会在落库前扶正。`;
      debugBus.warn('ai', `根节点归位：判定要归位但单根形状下做不到。${detail}`);
      return { moved: 0, reason: detail };
    } catch (error) {
      /**
       * 归位只是整理：**它失败不该让建树整体失败**（树已经落库了）。
       * 如实记一条日志，让人能从诊断里看到"这次没归位"。
       */
      const message = error instanceof Error ? error.message : String(error);
      debugBus.warn('ai', `根节点归位出错（建树结果不受影响）：${message}`);
      return { moved: 0, reason: `归位出错：${message}` };
    }
  }

  /**
   * **跨片按功能归拢**（0.3.46）。
   *
   * ## 补的是哪一块
   *
   * 用户原则（`docs/开发须知.md` §0.0）：
   * > "不能按目录…切分单位 ≠ 树的分支单位，合并时必须按功能归拢。"
   *
   * 0.3.45 修的是"一片吞 20 个目录被串成链"；这一步补的是"**分支仍是目录形状**"。
   * 拿"根的直接子节点"去问模型"按业务功能该怎么归拢"，再把分组落到树上。
   *
   * ## 为什么这套可以**自动应用**（而 `aiPlanRepair` 只能提议）
   *
   * 动作集只有两种：**建一个组节点** + **把分支挂到它下面**。
   * 不删节点、不合并节点、不改任何节点的内容 —— 最坏情况是"层多加了一个"，而不是"东西没了"。
   * 加上五条硬校验（`ai/regroup.ts` 文件头）与**应用前建回滚点**，风险可控。
   *
   * ## 判据都在纯函数里
   *
   * `parseRegroupPlan` / `validateRegroupPlan` 负责结构解析与五条硬约束；
   * 这里只负责"读树 → 调模型 → 按方案搬节点"，不重写任何判据。
   */
  /**
   * **读一遍树，算出健康报告**（0.3.48）。
   *
   * 判据全在纯函数 `domain/tree-health.ts` 里；这里只负责把"图"与"文件系统事实"喂进去：
   * - 节点的 refs / 描述 / 进度 / 状态来自派生视图；
   * - **refs 是否存在**用工作区根 `existsSync` 判 —— 拿不到根就**跳过这一项**
   *   （宁可不说，也不要在没有依据时报一条"路径不存在"）；
   * - "名字像不像某个端"复用根归位那套词表，不在这里重写第二份。
   */
  async treeHealth(sessionId?: string): Promise<HealthReport> {
    const { graph, derived } = await this.derive(sessionId);
    const nodes: HealthNode[] = [];
    for (const node of Object.values(graph.nodes)) {
      const state = derived.nodes.get(node.id);
      if (state === undefined) continue;
      nodes.push({
        id: node.id,
        name: node.name,
        parentId: node.parentId,
        kind: node.kind,
        refs: (node.refs ?? []).map((ref) => ref.target),
        ...(node.description !== undefined ? { description: node.description } : {}),
        state: state.derivedState,
        progress: state.progress,
        selfState: node.selfState,
      });
    }
    const root = this.boundRoot;
    const knownTopDirs = root !== undefined && root !== '' ? this.scannableTopDirs(root) : undefined;
    return analyzeTreeHealth({
      projectName: graph.projectName,
      nodes,
      ...(root !== undefined && root !== ''
        ? { refExists: (target: string) => existsSync(join(root, target)) }
        : {}),
      ...(knownTopDirs !== undefined ? { knownTopDirs } : {}),
      looksLikeEndpointName,
    });
  }

  /**
   * **仓库里"应当被覆盖"的顶层目录**（0.3.53）：根下一级目录，**去掉扫描排除项**。
   *
   * 排除项必须复用同一份（`DEFAULT_SCAN_EXCLUDE` + `AI_BUILD_EXCLUDE` + 用户 `scanExclude`），
   * 否则 `tmp` / `out` / `packages` / `TestResults` 这些产物目录会被当成"没覆盖"永远报出来 ——
   * **判据一旦与建树口径不一致，报出来的就是噪声**。
   *
   * 体检与覆盖回填**共用这一份**：两处各算一次迟早分叉（这轮的教训反复在这上面）。
   */
  private scannableTopDirs(root: string): string[] | undefined {
    try {
      const excluded = [...DEFAULT_SCAN_EXCLUDE, ...AI_BUILD_EXCLUDE, ...(this.deps.config.scanExclude ?? [])];
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .filter((name) => !excluded.some((glob) => matchesGlob(name, glob)));
    } catch {
      /** 读不到仓库根就不做覆盖检查 —— 宁可不说。 */
      return undefined;
    }
  }
  /**
   * 树体检的一行摘要（进建树说明用）。**拿不到图就返回 `undefined`** —— 不编。
   *
   * `expectedRoot`（0.3.73）：建树收尾阶段传入本次仓库，体检前先核对落点。
   * 真机现场：面板轮询把绑定拨走时，体检读到了**另一个项目**（46 节点、根 dsh-project-progress），
   * 于是 updater 的建树说明里写着别人的树 —— 数据没错，结论全错。
   */
  private async treeHealthSummary(
    sessionId?: string,
    expectedRoot?: string,
  ): Promise<string | undefined> {
    try {
      await this.ensureLanding(expectedRoot);
      const report = await this.treeHealth(sessionId);
      return summarizeHealth(report);
    } catch (error) {
      debugBus.warn('tree', `树体检没跑成（不影响建树结果）：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /**
   * **覆盖回填**（0.3.53）：有顶层目录完全没被覆盖时，补一次调用把那些目录建出来。
   *
   * ## 为什么必须有它（0.3.52 的提示词规则不够）
   *
   * 0.3.52 在分批话术里写了硬规则"这一片的每个目录都必须至少有一个节点覆盖"，
   * 真机上覆盖缺口从 **13 个降到 8 个** —— 有效，但**不可靠**：
   * `Mobile`（791 项、整个移动端）仍然一条 refs 都没有。
   *
   * 原因很实在：每片分摊到的**节点预算**是有限的（`shardMaxNodes` 按文件占比分摊），
   * 模型在预算紧张时就会挑"看着重要"的目录、把其余整块跳过。**提示词只能希望，程序才能保证。**
   *
   * ## 做法（确定性、只补缺口）
   *
   * 1. 算出"应当被覆盖、但树里一条 refs 都没有"的顶层目录（与体检**同一份**判据 `scannableTopDirs`）；
   * 2. **只把缺的那几个目录**的骨架喂给模型，要求每个目录 1~3 个节点；
   * 3. 按普通分片落库（`partialView`），节点挂到既有根/分支下；
   * 4. **再算一次覆盖**，把"补了几个、还剩几个"如实写进结果。
   *
   * **没有缺口就一次调用都不发** —— 这条路径平时不花钱。
   */
  async backfillCoverage(input: {
    route: AiRoute;
    stream?: LlmStreamLike;
    signal?: AbortSignal;
    sessionId?: string;
    /**
     * **本次建树读的仓库**（0.3.62）。
     *
     * 这一条原来是 `ensureLanding(this.boundRoot)` —— **拿自己校验自己**：
     * 落点核对的意义是"项目根 vs 本次仓库"，两个参数都取 `boundRoot` 时永远相等，
     * 于是这道核对在回填里形同虚设（0.3.61 的交接文档已如实登记）。
     *
     * 现在由调用方（`aiBuildTreeSharded`，它知道本次 `root`）传进来；
     * 拿不到时才退回 `boundRoot`，并**如实记进 notes**，不假装核对过。
     */
    expectRoot?: string;
  }): Promise<
    | { status: 'ok'; targetDirs: number; stillMissing: number; created: number; reason: string }
    | { status: 'skipped'; reason: string }
    | { status: 'error'; reason: string }
  > {
    try {
      /**
       * **落点核对放在最前**（0.3.57）：下面 `derive()` 会把绑定拨到 `pendingRoot`，
       * 而 `boundRoot` 是**上一次绑定**留下的值 —— 两者不同源时，
       * "算缺口"用的仓库与"落库"用的项目就不是一回事。
       *
       * ⚠️ 参数必须是**调用方给的本次仓库**（0.3.62）：传 `this.boundRoot` 就是自证。
       */
      const expectedRoot = input.expectRoot ?? this.boundRoot;
      const landingNote =
        input.expectRoot === undefined
          ? '覆盖回填：调用方没给本次仓库，落点核对退回当前绑定（**等于没核对**）'
          : undefined;
      await this.ensureLanding(expectedRoot);
      const root = expectedRoot;
      if (root === undefined || root === '') return { status: 'skipped', reason: '拿不到工作区根，不做覆盖回填' };
      const topDirs = this.scannableTopDirs(root);
      if (topDirs === undefined || topDirs.length === 0) {
        return { status: 'skipped', reason: '读不到仓库顶层目录，不做覆盖回填' };
      }

      const { graph, derived } = await this.derive(input.sessionId);
      const refsOfAlive = Object.values(graph.nodes)
        .filter((node) => {
          const state = derived.nodes.get(node.id);
          return state !== undefined && state.derivedState !== 'removed';
        })
        .flatMap((node) => (node.refs ?? []).map((ref) => String(ref.target).replace(/\\/g, '/').replace(/\/+$/, '')));
      const uncovered = topDirs.filter(
        (dir) => !refsOfAlive.some((ref) => ref === dir || ref.startsWith(`${dir}/`)),
      );
      if (uncovered.length === 0) return { status: 'skipped', reason: '没有覆盖缺口（一个顶层目录都不缺）' };

      /**
       * **上限保护**：一次只补前这么多个目录。
       * 缺口特别多说明这一轮建树整体偏了，硬补十几个会把成本和时间拉爆 ——
       * 宁可如实说"补了一部分、还剩多少"，也不要闷头跑十几分钟。
       */
      const MAX_DIRS = 10;
      const targets = uncovered.slice(0, MAX_DIRS);

      /**
       * 只遍历仓库、再筛出目标目录的条目：**不另写一套遍历**。
       * 扫描本身在 0.3.30 修过排除项之后是几百毫秒级（真机 579ms），不值得为它加一条旁路。
       */
      const walked = await scanWorkspaceEntries({
        root,
        maxDepth: DEFAULT_SCAN_OPTIONS.maxDepth,
        exclude: [...DEFAULT_SCAN_EXCLUDE, ...AI_BUILD_EXCLUDE, ...(this.deps.config.scanExclude ?? [])],
        countLines: false,
      });
      const entries = walked.entries.filter((entry) =>
        targets.some((dir) => entry.path === dir || entry.path.startsWith(`${dir}/`)),
      );
      if (entries.length === 0) {
        return { status: 'skipped', reason: `缺口目录扫出来 0 条条目（${targets.join('、')}）` };
      }
      const collected = await collectSkeleton({ root, entries: entries.map((entry) => ({ ...entry })) });

      const prompt = buildCoveragePrompt({
        projectName: graph.projectName,
        dirs: targets,
        skeleton: collected.skeleton,
      });
      const call = await this.callTreeBuilderWithProgress(
        {
          ctx: this.ctx,
          route: input.route,
          system: AI_TREE_SYSTEM_PROMPT,
          user: prompt,
          ...(input.stream !== undefined ? { stream: input.stream } : {}),
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        },
        { mode: 'shard', shardIndex: 1, shardTotal: 1 },
      );
      if (!call.ok) {
        return { status: 'error', reason: `覆盖回填调用没成功：${call.reason}` };
      }

      const applied = await this.applyAiTree(call.parsed.value, call.parsed.notes, {
        partialView: true,
        skipProjectNameWrite: true,
        /** 回填读的就是 `boundRoot`，落点也必须是它（0.3.56）。 */
        expectRoot: root,
        /**
         * ⚠️ **必须显式传 `false`**（0.3.53 自己踩到的坑）。
         *
         * `applyAiTree` 里判的是 `options?.replaceAutoDraft !== false` —— 也就是
         * **不传等于 true**，它会清掉"没人动过的自动节点"。而刚建完的树里，节点全是这种状态。
         *
         * 我第一版没传，结果 e2e 里 `board()` 返回 **0 个节点**：回填那次把整棵树清空了。
         * 这要是上了真机，就是"点一次重建、树没了"。
         */
        replaceAutoDraft: false,
      });

      /** 再算一次：还剩哪几个目录没覆盖（0.3.75：点名，并做大小写归一 —— Windows 上
       *  目录名 `Updater-Go` 与 refs 里写的 `updater-go` 是同一个目录，精确比较会误报"仍缺"）。 */
      const after = await this.derive(input.sessionId);
      const normDir = (value: string): string =>
        value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      const refsAfter = Object.values(after.graph.nodes)
        .filter((node) => {
          const state = after.derived.nodes.get(node.id);
          return state !== undefined && state.derivedState !== 'removed';
        })
        .flatMap((node) => (node.refs ?? []).map((ref) => normDir(String(ref.target))));
      const stillMissingDirs = topDirs.filter(
        (dir) => !refsAfter.some((ref) => ref === normDir(dir) || ref.startsWith(`${normDir(dir)}/`)),
      );
      const stillMissing = stillMissingDirs.length;

      return {
        status: 'ok',
        targetDirs: targets.length,
        stillMissing,
        created: applied.created,
        reason:
          `有 ${uncovered.length} 个顶层目录一条 refs 都没有，已按 ${targets.length} 个补建 ` +
          `（新建 ${applied.created} 个节点）` +
          (uncovered.length > targets.length ? `；另有 ${uncovered.length - targets.length} 个超出单次上限未补` : '') +
          `；补完后仍缺 ${stillMissing} 个` +
          (stillMissingDirs.length > 0 ? `（${stillMissingDirs.join('、')}）` : '') +
          (landingNote !== undefined ? `。${landingNote}` : ''),
      };
    } catch (error) {
      return {
        status: 'error',
        reason: `覆盖回填出错：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async regroupShardedBranches(input: {
    route: AiRoute;
    stream?: LlmStreamLike;
    signal?: AbortSignal;
    sessionId?: string;
    /**
     * **本次建树读的仓库**（0.3.57）：入口先核对落点，再动任何节点。
     *
     * 归拢用 `addNode` + `reparentNode` 落库，而这两个方法走
     * `bindForCall(undefined)` ⇒ `operationRoot()` ⇒ **`pendingRoot`
     * （面板最近一次轮询写进去的根）**。没有这道核对，建树期间别的会话轮询一次，
     * 归拢就会把节点建到**那个会话的仓库**里 —— 与 2026-10-21 那次事故同一类。
     */
    expectRoot?: string;
  }): Promise<
    | { status: 'ok'; createdGroups: number; moved: number; reason: string }
    | { status: 'skipped'; reason: string }
    | { status: 'error'; reason: string }
  > {
    try {
      /** 落点核对必须在 `derive()` 之前：derive 自己会把绑定拨到 `pendingRoot`。 */
      await this.ensureLanding(input.expectRoot);
      const { graph, derived } = await this.derive(input.sessionId);
      const alive = (id: string): boolean =>
        graph.nodes[id] !== undefined && derived.nodes.get(id)?.derivedState !== 'removed';
      const roots = graph.rootIds.filter((id) => alive(id) && graph.nodes[id]?.parentId === null);
      if (roots.length !== 1) {
        return { status: 'skipped', reason: `顶级节点 ${roots.length} 个（不是 1），不归拢` };
      }
      const rootId = roots[0] as string;
      const childIds = (derived.index.childrenOf.get(rootId) ?? []).filter((id) => alive(id));
      /**
       * **分支太少就不值得再花一次调用**：2~4 个分支本来就能一眼看完，
       * 强行归拢只会把两三个分支塞进一个"大功能"里，反而更难理解。
       */
      const MIN_BRANCHES = 5;
      if (childIds.length < MIN_BRANCHES) {
        return {
          status: 'skipped',
          reason: `根下只有 ${childIds.length} 个分支（少于 ${MIN_BRANCHES} 个，不值得再调一次模型）`,
        };
      }

      const branches = childIds.map((id) => {
        const node = graph.nodes[id] as (typeof graph.nodes)[string];
        return {
          id,
          name: node.name,
          refs: (node.refs ?? []).map((ref) => ref.target),
          childCount: (derived.index.childrenOf.get(id) ?? []).length,
          ...(node.description !== undefined && node.description.trim() !== ''
            ? { description: node.description }
            : {}),
        };
      });

      const prompt = buildRegroupPrompt({ projectName: graph.projectName, branches });
      /**
       * **与建树/修复同一个出口**（0.3.61）：这里原来是手写的 for-await，不读 `finish`。
       * 归拢是**自动应用**的（不弹确认），所以"半份方案"比修复那条更危险：
       * 模型可能只分了前 3 组就被上限切断，剩下的分支保持原位 —— 用户看到的是
       * "归拢完成"，实际是一棵只搬了一半的树。
       */
      const call = await callModelText({
        ctx: this.ctx,
        route: input.route,
        system: AI_REGROUP_SYSTEM_PROMPT,
        user: prompt,
        ...(input.stream !== undefined ? { stream: input.stream } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (!call.ok) {
        return {
          status: 'error',
          reason: call.reason === 'llm-unavailable' ? '没有可用的模型路由（不发起调用）' : `调用失败：${call.message}`,
        };
      }
      /**
       * **撞上限 ⇒ 整份方案作废**：分组的完整性是"每个分支都必须被归进某一组"（见
       * `validateRegroupPlan` 的纪律），半份方案一定不满足它；而它又不会报错，
       * 只会让"没被分配的分支保持原位"。这里直接判失败，别让半套归拢落库。
       */
      if (isOutputLimitReason(call.finishReason)) {
        return {
          status: 'error',
          reason:
            `模型的归拢方案撞到输出上限（终止原因：${call.finishReason ?? '未知'}）—— ` +
            '只拿到一部分分组，按"不完整"处理（半套归拢比不归拢更难理解）。',
        };
      }
      const text = call.text;

      const parsed = parseRegroupPlan(text);
      const verdict = validateRegroupPlan(parsed.groups, branches, graph.projectName);
      if (!verdict.ok) {
        return {
          status: 'error',
          reason: `${verdict.reason}${verdict.rejected.length > 0 ? `（另：${verdict.rejected.slice(0, 3).join('；')}）` : ''}`,
        };
      }

      /**
       * **应用前尽量建一个回滚点**，但**不硬依赖它**（0.3.46）。
       *
       * ## 为什么不是"建不了就不做"
       *
       * 我一开始写的就是硬依赖 —— 结果 e2e 里（临时目录不是 git 仓库）归拢**永远不执行**，
       * 而真机上如果项目没进 git，这个功能就等于没有。可它并**不是**不可逆操作：
       * 只做两类写入 —— **新增组节点** + **把分支搬进组**，
       * 要撤销只需把分支搬回根下、删掉组节点（面板上都能做）。不删任何东西。
       *
       * 所以改成：**能建就建（多一层保险），建不了也照做，但如实记进结果里**
       * —— 让人知道"这次归拢没有回滚点可用"。
       */
      let snapshotNote = '';
      try {
        const snapshot = await this.captureSnapshot({
          nodeId: rootId,
          reason: 'manual',
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        });
        if (!snapshot.created) snapshotNote = `；未建回滚点（${snapshot.reason}）`;
      } catch (error) {
        snapshotNote = `；未建回滚点（${error instanceof Error ? error.message : String(error)}）`;
      }

      let createdGroups = 0;
      let moved = 0;
      const failures: string[] = [];
      /** 已经建出来的组（用于"一个分支都没搬成"时把空组撤掉）。 */
      const createdGroupIds: Array<{ id: string; name: string; moved: number }> = [];
      for (const group of verdict.plan.groups) {
        const created = await this.addNode({
          parentId: rootId,
          name: group.name,
          kind: 'feature',
          ...(group.description !== undefined ? { description: group.description } : {}),
        });
        if (created.status !== 'ok') {
          failures.push(`组「${group.name}」建不出来（${created.status}）`);
          continue;
        }
        const groupId = 'nodeId' in created && typeof created.nodeId === 'string' ? created.nodeId : undefined;
        if (groupId === undefined) {
          failures.push(`组「${group.name}」建出来了但拿不到 id`);
          continue;
        }
        createdGroups += 1;
        const record = { id: groupId, name: group.name, moved: 0 };
        createdGroupIds.push(record);
        for (const branchId of group.branchIds) {
          const movedOne = await this.reparentNode({
            nodeId: branchId,
            parentId: groupId,
            reason: `按功能归拢：把「${graph.nodes[branchId]?.name ?? branchId}」归入「${group.name}」`,
          });
          if (movedOne.status === 'ok') {
            moved += 1;
            record.moved += 1;
          } else {
            failures.push(
              `「${graph.nodes[branchId]?.name ?? branchId}」没搬进「${group.name}」（${movedOne.status}）`,
            );
          }
        }
      }

      /**
       * **空组要撤掉**（一个分支都没搬进去的组）：留在树上就是用户明确要消掉的那种"包装层"。
       * 撤失败也不当成功 —— 如实记进 failures，让人能从诊断里看到树上多了个空节点。
       */
      const emptyGroups = createdGroupIds.filter((group) => group.moved === 0);
      for (const group of emptyGroups) {
        const removed = await this.removeOne({ nodeId: group.id, policy: 'record' });
        if (removed.status !== 'ok') {
          failures.push(`空组「${group.name}」没撤掉（${removed.status}），需要人工处理`);
        }
      }
      if (emptyGroups.length > 0) {
        createdGroups -= emptyGroups.filter((group) => group.moved === 0).length;
      }

      /** 一个分支都没搬成 ⇒ 这次归拢没意义，如实报错（空组上面已经撤过了）。 */
      if (moved === 0) {
        return {
          status: 'error',
          reason: `建了 ${createdGroups} 个组但一个分支都没搬成${failures.length > 0 ? `：${failures.slice(0, 3).join('；')}` : ''}`,
        };
      }

      return {
        status: 'ok',
        createdGroups,
        moved,
        reason:
          `按业务功能重排成 ${createdGroups} 组、搬动 ${moved} 个分支` +
          (failures.length > 0 ? `（${failures.length} 项未成：${failures[0]}）` : '') +
          (parsed.summary !== undefined ? `。模型的说明：${parsed.summary}` : ''),
      };
    } catch (error) {
      return {
        status: 'error',
        reason: `归拢出错：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * **AI 树修复：只提议、不执行**（0.3.21，用户口径："算法不行让 AI 上…直接 AI 生成树和修复维护树"）。
   *
   * ## 为什么规则不够，而这里补的是哪一块
   *
   * `domain/consolidate.ts` 的机械判据只做**可核对**的三件事（move / fold / delete，
   * 且删除要求 refs 逐条被覆盖）。它看不见的正是需要理解业务的那类问题：
   * 同名不同 refs 的语义重复、层级错位、名字/描述过时、该拆的功能点。
   *
   * ## 纪律（本方法刻意只读）
   *
   * - **不改任何东西**：不落库、不建节点、不删枝。它只产出一份**方案**；
   * - **动作集封闭 + id 白名单**：由 `parseRepairPlan` 校验，模型编的 id 一律作废并留痕；
   * - **破坏性动作仍走审批**：方案回到调用方/面板后，执行照旧要过确认通道
   *   （用户明确要求保留"动功能点要审批"）—— 与本方法无关；
   * - **不作 token 预算前置**：用户口径已取消（"不再做 token 预算"）。
   *
   * @param input.stream - 测试注入点（生产不传，走 `ctx.llm`）。
   */
  async aiPlanRepair(input?: {
    sessionId?: string;
    signal?: AbortSignal;
    stream?: LlmStreamLike;
    onProgress?: (info: { outputChars: number }) => void;
  }): Promise<
    | {
        status: 'ok';
        summary: string;
        actions: RepairParseResult['actions'];
        uncertain: RepairParseResult['uncertain'];
        rejected: RepairParseResult['rejected'];
        /** 机械判据已经算出的动作（回给调用方，便于"AI 提案 + 规则提案"一起看）。 */
        mechanical: ConsolidatePlan;
        route: string;
        nodeCount: number;
      }
    | { status: 'denied'; reason: string; hint: string }
    | { status: 'error'; reason: string; message: string }
  > {
    const route = resolveAiRoute({
      ctx: this.ctx,
      configProvider: this.deps.config.aiProvider,
      configModel: this.deps.config.aiModel,
    });
    if (!route.ok) return { status: 'denied', reason: route.reason, hint: route.hint };
    if ((input?.stream ?? llmStreamOf(this.ctx)) === undefined) {
      return {
        status: 'denied',
        reason: 'llm-unavailable',
        hint: '宿主没有可用的 llm 服务（ctx.llm 缺失）：无法发起 AI 修复。',
      };
    }

    const { graph, derived } = await this.derive(input?.sessionId);

    /** 机械判据（同一份输入，供模型"不要重复提议"）。 */
    const mechanicalNodes: ConsolidateNode[] = [];
    const viewById = new Map<string, RepairNodeView>();
    const childCountOf = (id: string): number => (derived.index.childrenOf.get(id) ?? []).length;
    for (const node of Object.values(graph.nodes)) {
      const state = derived.nodes.get(node.id);
      if (state === undefined || state.derivedState === 'removed') continue;
      const refs = (node.refs ?? []).map((r) => r.target);
      mechanicalNodes.push({
        id: node.id,
        name: node.name,
        parentId: node.parentId,
        kind: node.kind,
        ...(node.description !== undefined ? { description: node.description } : {}),
        progress: state.progress,
        refs: [...refs],
      });
      viewById.set(node.id, {
        id: node.id,
        name: node.name,
        parentId: node.parentId,
        kind: node.kind,
        depth: ancestorIds(derived.index, node.id).length,
        progress: state.progress,
        state: state.derivedState,
        ...(node.description !== undefined ? { description: node.description } : {}),
        refs: [...refs],
        childCount: childCountOf(node.id),
      });
    }
    const mechanical = planConsolidation(mechanicalNodes);

    const prompt = buildRepairPrompt({
      projectName: graph.projectName,
      nodes: [...viewById.values()],
      mechanicalActions: mechanical.actions.map((a) => ({
        kind: a.kind,
        nodeId: a.nodeId,
        name: a.name,
        reason: a.reason,
      })),
      notes: mechanical.notes,
    });

    /**
     * **走与建树同一个"调一次模型"出口**（0.3.61）。
     *
     * 原先这里是手写的 for-await：只累 `text-delta`、**从不读 `finish`**。后果：
     * - 用户取消（`finish: aborted`）⇒ 半份输出被当成"AI 审完了"；
     * - provider 报错（`finish: error`）⇒ 原话丢失，只剩一句"没有输出任何内容"；
     * - `finish: max-tokens` 但 JSON 恰好配平 ⇒ **半份动作清单被当成完整方案**。
     *
     * 修复这条路径虽然只"提议、不执行"，但半份方案会让面板展示一份残缺的清单，
     * 用户据此确认之后执行的是不完整的一组动作 —— 那不是"少做一点"，而是**做错**。
     */
    const call = await callModelText({
      ctx: this.ctx,
      route: route.route,
      system: AI_REPAIR_SYSTEM_PROMPT,
      user: prompt,
      ...(input?.signal !== undefined ? { signal: input.signal } : {}),
      ...(input?.stream !== undefined ? { stream: input.stream } : {}),
      ...(input?.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
    });
    if (!call.ok) {
      return { status: 'error', reason: call.reason, message: call.message };
    }
    /**
     * **撞上限就是失败，哪怕 JSON 配平**：一份"只列了前 5 个动作"的方案被当成完整的，
     * 用户会以为 AI 没提其余问题。这里与建树口径一致：撞上限 ⇒ 不完整。
     */
    if (isOutputLimitReason(call.finishReason)) {
      return {
        status: 'error',
        reason: 'truncated',
        message:
          `模型的修复方案撞到输出上限（终止原因：${call.finishReason ?? '未知'}）—— ` +
          '只拿到一部分动作，按"不完整"处理，请重试或先缩小树的规模。',
      };
    }
    const text = call.text;

    const parsed = parseRepairPlan(text, [...viewById.keys()]);
    /**
     * **解析失败不能报 `ok`**（0.3.27 独立审查指出）。
     *
     * `parseRepairPlan` 在"整份输出不是 JSON 对象"时返回 `{actions: [], rejected: [...]}`，
     * 而这里原先一律回 `status: 'ok'` —— 于是**模型输出被 token 上限截断**（大树、长提示词）
     * 这种情况看起来是"AI 审完了、什么都没提"，与"Ai 认为树没问题"**根本无法区分**。
     * 那正是我最该避免的一类错误：**把失败表达成成功**。
     *
     * 判据：一个动作都没解析出来、却留有 rejected ⇒ 这是"输出不可用"，不是"树没问题"。
     */
    const outputUnusable =
      parsed.actions.length === 0 &&
      parsed.uncertain.length === 0 &&
      parsed.rejected.some((r) => r.reason.includes('不是 JSON 对象'));
    if (outputUnusable) {
      return {
        status: 'error',
        reason: 'invalid-output',
        message:
          '模型的输出不是可解析的 JSON 对象（很可能是被输出上限截断）—— ' +
          '**这不代表"树没问题"**，请重试或缩小范围。' +
          `原始输出前 200 字符：${text.slice(0, 200)}`,
      };
    }
    return {
      status: 'ok',
      summary: parsed.summary,
      actions: parsed.actions,
      uncertain: parsed.uncertain,
      rejected: parsed.rejected,
      mechanical,
      route: `${route.route.provider} / ${route.route.model}`,
      nodeCount: viewById.size,
    };
  }

  /**
   * **AI 修树：提议 + 自动执行**（0.3.76，用户口径："AI 审树就相当于修树……而且是不用确认的"）。
   *
   * ## 与 `aiPlanRepair` 的分工
   *
   * - `aiPlanRepair`：只提议（工具 `pm_ai_repair` 仍用它，模型在会话里看得见方案）；
   * - `aiRepairTree`：提议后**直接执行**（面板按钮走这条）。
   *
   * ## 执行顺序与安全
   *
   * 1. **先打回滚点**（对每个根各建一个快照，失败不阻断，只记下来）；
   * 2. 顺序：新增 → 移动 → 改名 → 描述 → 拆分 → 合并 → 删除（删除最后，避免删掉后面还要用的父）；
   * 3. **预算**：单轮最多新增 80、删除 40 —— 防一次模型跑偏把整棵树清空；
   * 4. 删除走 `panelAuthorized`（跳过逐条审批），但仍写审计、写墓碑；
   * 5. 每条动作如实回报 `ok / skipped / failed`，不把失败说成成功。
   */
  async aiRepairTree(
    input: { sessionId?: string; stream?: LlmStreamLike; signal?: AbortSignal; apply?: boolean } = {},
  ): Promise<AiRepairResultOk | { status: 'denied'; reason: string; hint: string } | { status: 'error'; reason: string; message: string }> {
    const plan = await this.aiPlanRepair({
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      ...(input.stream !== undefined ? { stream: input.stream } : {}),
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (plan.status !== 'ok') return plan;
    if (input.apply === false) {
      return { ...plan, applied: [], counts: emptyRepairCounts() };
    }

    const snapshot = await this.snapshotBeforeRepair(input.sessionId);
    const applied: AiRepairApplied[] = [];
    const counts = emptyRepairCounts();
    const budget = { adds: 80, deletes: 40 };
    /** 删除最后：先加/移/改，最后才砍，避免把后面动作还要用的父砍掉。 */
    const order: Record<RepairAction['kind'], number> = {
      add: 0,
      move: 1,
      rename: 2,
      describe: 3,
      split: 4,
      merge: 5,
      delete: 6,
    };
    const actions = [...plan.actions].sort((a, b) => order[a.kind] - order[b.kind]);
    for (const action of actions) {
      let results: AiRepairApplied[];
      try {
        results = await this.executeRepairAction(action, input.sessionId, budget);
      } catch (error) {
        results = [
          {
            kind: action.kind,
            target: action.kind === 'add' ? action.name : (action as { nodeId: string }).nodeId,
            status: 'failed',
            message: error instanceof Error ? error.message : String(error),
          },
        ];
      }
      applied.push(...results);
      for (const result of results) {
        if (result.status === 'ok') {
          const field =
            result.kind === 'add'
              ? 'added'
              : result.kind === 'move'
                ? 'moved'
                : result.kind === 'rename'
                  ? 'renamed'
                  : result.kind === 'describe'
                    ? 'described'
                    : result.kind === 'merge'
                      ? 'merged'
                      : result.kind === 'split'
                        ? 'split'
                        : 'deleted';
          counts[field] += 1;
        } else if (result.status === 'failed') {
          counts.failed += 1;
        } else {
          counts.skipped += 1;
        }
      }
    }
    return { ...plan, applied, counts, ...(snapshot !== undefined ? { snapshot } : {}) };
  }

  /** 修树前对每个根打一个回滚点（0.3.76）。失败不阻断执行，只记在内。 */
  private async snapshotBeforeRepair(sessionId?: string): Promise<string | undefined> {
    try {
      const { graph } = await this.derive(sessionId);
      const roots = graph.rootIds.filter((id) => graph.nodes[id]?.selfState !== 'removed').slice(0, 10);
      let first: string | undefined;
      for (const rootId of roots) {
        const capture = await this.captureSnapshot({
          nodeId: rootId,
          reason: 'manual',
          force: true,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
        if (capture.created && capture.snapshotId !== undefined && first === undefined) {
          first = capture.snapshotId;
        }
      }
      return first;
    } catch (error) {
      debugBus.warn(
        'ai',
        `AI 修树前建回滚点失败（不影响执行，但没法一键回滚）：${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }

  /** 执行单条修复动作，返回逐条结果（split 会产出多条）。 */
  private async executeRepairAction(
    action: RepairAction,
    sessionId: string | undefined,
    budget: { adds: number; deletes: number },
  ): Promise<AiRepairApplied[]> {
    const sid = sessionId !== undefined ? { sessionId } : {};
    const failed = (
      target: string,
      message: string,
    ): AiRepairApplied => ({ kind: action.kind, target, status: 'failed', message });
    const ok = (target: string, extra?: { nodeId?: string; message?: string }): AiRepairApplied => ({
      kind: action.kind,
      target,
      status: 'ok',
      ...(extra?.nodeId !== undefined ? { nodeId: extra.nodeId } : {}),
      ...(extra?.message !== undefined ? { message: extra.message } : {}),
    });

    switch (action.kind) {
      case 'add': {
        if (budget.adds <= 0) {
          return [{ kind: 'add', target: action.name, status: 'skipped', message: '单轮新增预算（80）已用完' }];
        }
        budget.adds -= 1;
        const refs = refsFromPaths(action.refs);
        const result = await this.addNode({
          parentId: action.parentId,
          name: action.name,
          kind: action.nodeKind,
          ...(refs.length > 0 ? { refs } : {}),
          ...(action.description !== undefined ? { description: action.description } : {}),
          autoCreated: true,
          addedMidway: true,
          by: 'user',
          ...sid,
        });
        if (result.status === 'ok' && result.nodeId !== undefined) {
          return [ok(action.name, { nodeId: result.nodeId })];
        }
        return [failed(action.name, 'message' in result ? String(result.message) : result.status)];
      }
      case 'move': {
        if (await this.isRootNode(action.nodeId, sessionId)) {
          return [{ kind: 'move', target: action.nodeId, status: 'skipped', message: '根节点不动（提示词纪律）' }];
        }
        const result = await this.reparentSubtree({
          nodeId: action.nodeId,
          parentId: action.toParentId,
          by: 'user',
          reason: action.reason,
          ...sid,
        });
        if (result.status === 'ok') return [ok(action.nodeId)];
        return [failed(action.nodeId, 'message' in result ? String(result.message) : result.status)];
      }
      case 'rename':
      case 'describe': {
        const patch =
          action.kind === 'rename' ? { name: action.newName } : { description: action.newDescription };
        const result = await this.patchNode({
          nodeId: action.nodeId,
          patch,
          by: 'user',
          reason: action.reason,
          ...sid,
        });
        if (result.status === 'ok') return [ok(action.nodeId)];
        return [failed(action.nodeId, 'message' in result ? String(result.message) : result.status)];
      }
      case 'split': {
        const results: AiRepairApplied[] = [];
        for (const name of action.suggestedChildren.slice(0, 10)) {
          if (budget.adds <= 0) {
            results.push({
              kind: 'split',
              target: name,
              status: 'skipped',
              message: '单轮新增预算（80）已用完',
            });
            continue;
          }
          budget.adds -= 1;
          const result = await this.addNode({
            parentId: action.nodeId,
            name,
            kind: 'task',
            autoCreated: true,
            addedMidway: true,
            by: 'user',
            ...sid,
          });
          results.push(
            result.status === 'ok'
              ? { kind: 'split', target: name, status: 'ok' }
              : {
                  kind: 'split',
                  target: name,
                  status: 'failed',
                  message: 'message' in result ? String(result.message) : result.status,
                },
          );
        }
        return results.length > 0
          ? results
          : [{ kind: 'split', target: action.nodeId, status: 'skipped', message: '没有给出子节点名' }];
      }
      case 'merge': {
        if (await this.isRootNode(action.nodeId, sessionId)) {
          return [{ kind: 'merge', target: action.nodeId, status: 'skipped', message: '根节点不动（提示词纪律）' }];
        }
        const before = await this.derive(sessionId);
        /**
         * **目标在被合并节点之下 ⇒ 拒绝**（0.3.78 审查发现的数据丢失风险）。
         *
         * 否则：先把子节点搬进「目标」（它在 nodeId 的子树里），再删 nodeId ——
         * 等于把目标连同整枝一起删掉。
         */
        if (this.isInSubtree(before.graph, action.intoNodeId, action.nodeId)) {
          return [
            failed(action.nodeId, '合并目标在被合并节点之下（会连整枝一起删），已跳过'),
          ];
        }
        /** 先把子节点搬到目标下，空了再删；搬不动就保留并如实说。 */
        const children = before.derived.index.childrenOf.get(action.nodeId) ?? [];
        for (const child of children) {
          const moved = await this.reparentSubtree({
            nodeId: child,
            parentId: action.intoNodeId,
            by: 'user',
            reason: action.reason,
            ...sid,
          });
          if (moved.status !== 'ok') {
            return [
              failed(
                action.nodeId,
                `合并前搬子节点失败（${'message' in moved ? String(moved.message) : moved.status}）`,
              ),
            ];
          }
        }
        const after = await this.derive(sessionId);
        const remaining = after.derived.index.childrenOf.get(action.nodeId) ?? [];
        if (remaining.length > 0) {
          return [failed(action.nodeId, '子节点没搬空，保留该节点（未删除）')];
        }
        /**
         * **refs 不能丢**（0.3.78 审查发现）：直接删会把源节点的 refs 一起删掉 ⇒ 覆盖缺口。
         * 先把源 refs 并进目标；并失败（身份冲突）就保留源节点，让它继续背覆盖 ——
         * 宁可多一个空壳，也不要无声地丢覆盖。
         */
        const sourceRefs = (before.graph.nodes[action.nodeId]?.refs ?? []).map((ref) => ref.target);
        if (sourceRefs.length > 0) {
          const targetRefs = (before.graph.nodes[action.intoNodeId]?.refs ?? []).map((ref) => ref.target);
          const union = [...new Set([...targetRefs, ...sourceRefs])];
          const mergedRefs = await this.updateRefs({
            nodeId: action.intoNodeId,
            paths: union,
            ...sid,
          });
          if (mergedRefs.status !== 'ok') {
            return [
              failed(
                action.nodeId,
                `子节点已搬走，但 refs 合并失败（${
                  'message' in mergedRefs ? String(mergedRefs.message) : mergedRefs.status
                }），保留原节点`,
              ),
            ];
          }
        }
        const deleted = await this.deleteForRepair(action.nodeId, sessionId, budget);
        if (deleted.status === 'ok') return [ok(action.nodeId, { message: '已合并（子节点已搬走、空壳已删）' })];
        return [failed(action.nodeId, deleted.message ?? '合并后的删除被拒')];
      }
      case 'delete': {
        if (await this.isRootNode(action.nodeId, sessionId)) {
          return [{ kind: 'delete', target: action.nodeId, status: 'skipped', message: '根节点不动（提示词纪律）' }];
        }
        const deleted = await this.deleteForRepair(action.nodeId, sessionId, budget);
        if (deleted.status === 'ok') return [ok(action.nodeId)];
        return [failed(action.nodeId, deleted.message ?? '删除被拒')];
      }
    }
  }

  /** `nodeId` 是否在 `ancestorId` 的子树里（严格：不含 ancestor 自身）。 */
  private isInSubtree(graph: GraphSnapshot, nodeId: string, ancestorId: string): boolean {
    let current = graph.nodes[nodeId];
    const seen = new Set<string>();
    while (current !== undefined && current.parentId !== null && !seen.has(current.id)) {
      if (current.parentId === ancestorId) return true;
      seen.add(current.id);
      current = graph.nodes[current.parentId];
    }
    return false;
  }

  /** 这个节点是不是根（`parentId === null`）—— 修树时根不动（提示词纪律，这里兜一道）。 */
  private async isRootNode(nodeId: string, sessionId?: string): Promise<boolean> {
    const { graph } = await this.derive(sessionId);
    const node = graph.nodes[nodeId];
    return node !== undefined && node.parentId === null;
  }

  /** 删除单个节点（面板 AI 修树路径：跳过逐条审批、仍写审计/墓碑）。 */
  private async deleteForRepair(
    nodeId: string,
    sessionId: string | undefined,
    budget: { deletes: number },
  ): Promise<{ status: 'ok' | 'skipped' | 'failed'; message?: string }> {
    if (budget.deletes <= 0) {
      return { status: 'skipped', message: '单轮删除预算（40）已用完' };
    }
    budget.deletes -= 1;
    const sid = sessionId !== undefined ? { sessionId } : {};
    const first = await this.removeBranch({
      nodeIds: [nodeId],
      policy: 'record',
      panelAuthorized: true,
      ...sid,
    });
    if (first.status === 'ok') return { status: 'ok' };
    if (first.status === 'needs-confirm' && typeof first.confirmToken === 'string') {
      const second = await this.removeBranch({
        nodeIds: [nodeId],
        policy: 'record',
        confirmToken: first.confirmToken,
        panelAuthorized: true,
        ...sid,
      });
      if (second.status === 'ok') return { status: 'ok' };
      return {
        status: 'failed',
        message: 'message' in second && typeof second.message === 'string' ? second.message : second.status,
      };
    }
    return {
      status: 'failed',
      message: 'message' in first && typeof first.message === 'string' ? first.message : first.status,
    };
  }

  /**
   * 当前正在真干活的会话，以及**它们这一轮真的动过的节点**。
   *
   * 超过 5 分钟没有新信号视为失联、不再算忙（`BUSY_SESSION_TTL_MS`）。
   * 返回两个东西一起算，是因为它们必须**同源** —— 客户端拿 `activeNodeIds` 直接点亮，
   * 就不会出现"会话列表说在忙、节点列表却对不上"的自相矛盾。
   */
  private async busySessionAndActiveNodes(): Promise<{
    busySessionIds: string[];
    activeNodeIds: string[];
  }> {
    const now = Date.parse(this.deps.clock.now());
    /**
     * **"最后活动时刻"要取 max(会话信号, 最新的节点写入)**（0.3.28 真机验证时抓到）。
     *
     * ## 缺陷（真机实测的数据）
     *
     * `entry.at` 来自 agent/status 信号，**写节点不会刷新它**。真机上看到的正好是这一对：
     *
     * ```
     * at = 03:00:01.739Z（冻结不动）   ageMs = 23.9s
     * nodeCount = 1                    newestNodeAgeMs = 5.4s   ← 刚写过
     * ```
     *
     * 于是判据只看 `at` 时：一个**持续写节点、但 agent status 时间戳不再更新**的会话，
     * 过了 `BUSY_SESSION_TTL_MS`（5 分钟）就会被判"不忙" ⇒ **转圈整体消失，哪怕它正在写**。
     * 这正好是用户反复说的"灵时不灵"的形态之一。
     *
     * 改成取两者较大值后：**只要还在写节点，就持续算忙** —— 与"哪个节点在转圈"
     * 用的是同一把尺子（同一个 `BUSY_SESSION_TTL_MS`），两套信息不会再自相矛盾。
     */
    const livelinessOf = (entry: { at: string; nodeIds: Map<string, number> }): number => {
      let newest = Date.parse(entry.at);
      for (const touchedAt of entry.nodeIds.values()) {
        if (Number.isFinite(touchedAt) && (!Number.isFinite(newest) || touchedAt > newest)) newest = touchedAt;
      }
      return newest;
    };
    const busy: string[] = [];
    for (const [id, entry] of this.busySessions) {
      const stamp = livelinessOf(entry);
      if (Number.isFinite(stamp) && Number.isFinite(now) && now - stamp <= BUSY_SESSION_TTL_MS) {
        busy.push(id);
      }
    }
    /**
     * **兜底：主动问一次 agent 的实时状态**。
     *
     * 实测问题："当前正在运行会话，流程图上却没有 loading" —— 靠 `agent/status` 事件记账会漏
     * （事件带 scope 过滤、时序也可能错过），而 agent 对象上就有 `status`。
     * 这里把**树上出现过的会话**（节点 `lastSessionId` / 订阅 `actorId`）逐个问一遍：
     * 谁在 running 就补进去。**拉取不依赖事件送达**，所以能兜住事件漏掉的情况。
     */
    const known = new Set<string>(busy);
    try {
      const graph = await this.readGraph();
      for (const node of Object.values(graph.nodes)) {
        if (node.lastSessionId !== undefined) known.add(node.lastSessionId);
        for (const binding of node.bindings ?? []) {
          if (binding.actor === 'session') known.add(binding.actorId);
        }
      }
    } catch {
      // 读不到图就只用事件记账的结果（保守，不抛）
    }
    for (const id of known) {
      if (busy.includes(id)) continue;
      if (this.sessionStatusOf(id) !== 'running') continue;
      busy.push(id);
      /**
       * ⚠️ **兜底问出来的会话必须同时补上记账条目**（0.3.20 审查发现的不一致）。
       *
       * 原先这里只 `busy.push(id)` —— 于是这个会话出现在 `busySessionIds` 里，
       * 而 `busySessions.get(id)` 是 `undefined`，下面收 `nodeIds` 时静默得到空集：
       * **"在忙"与"在动哪个节点"两套信息对不上**，表现就是"会话明明在跑、图上却一个 loading
       * 都没有" —— 与 0.3.16 修的那个真机问题**同一个形状**，只是入口不同
       * （那次是宿主重启清零，这次是"该会话只被兜底发现过、从未走过事件路径"）。
       *
       * 建出条目后，它的节点记账走正常路径（`noteNodeTouched` 的惰性认领会命中它）。
       */
      if (!this.busySessions.has(id)) {
        this.busySessions.set(id, { at: this.deps.clock.now(), nodeIds: new Map<string, number>() });
      }
    }
    // 只报**正在忙的**会话动过的节点（会话停下后它的节点不该再转圈）
    const active = new Set<string>();
    const lastTurn = new Set<string>();
    /**
     * 每个节点的"被动过"时刻也要够新 —— 防的是 M4：兜底段会把"agent status 仍报 running"
     * 的会话算作忙，若那条 status 卡住，几小时前写的一整份节点清单会被**重新报成 active**，
     * 于是"不相关的节点也在 loading"原样回来。这里用与 `BUSY_SESSION_TTL_MS` 同一把尺子。
     */
    for (const id of busy) {
      for (const [nodeId, touchedAt] of this.busySessions.get(id)?.nodeIds ?? []) {
        if (Number.isFinite(now) && now - touchedAt <= BUSY_SESSION_TTL_MS) active.add(nodeId);
      }
      // "上一轮"清单：只对这些**当前正在跑**的会话有意义（它停下了就不该再标）
      for (const nodeId of this.lastTurnNodeIds.get(id) ?? []) {
        if (!active.has(nodeId)) lastTurn.add(nodeId);
      }
    }
    return { busySessionIds: busy, activeNodeIds: [...active], lastTurnNodeIds: [...lastTurn] };
  }

  /** 待确认删除的发起方（取不到会话 id 就如实记 `session:unknown`，不猜）。 */
  private pendingRemovalOrigin(agent: unknown): string {
    if (agent !== null && typeof agent === 'object') {
      const record = agent as { sessionId?: unknown; id?: unknown };
      const id =
        typeof record.sessionId === 'string'
          ? record.sessionId
          : typeof record.id === 'string'
            ? record.id
            : undefined;
      if (id !== undefined && id !== '') return `session:${id}`;
    }
    return 'session:unknown';
  }

  async mergeRoots(): Promise<
    | { status: 'ok'; canonical: { id: string; name: string }; merged: Array<{ id: string; name: string }>; failures: Array<{ id: string; name: string; reason: string }> }
    | { status: 'noop'; message: string }
  > {
    const { graph, derived } = await this.derive();
    const alive = (id: string): boolean =>
      graph.nodes[id] !== undefined && derived.nodes.get(id)?.derivedState !== 'removed';
    const roots = graph.rootIds.filter((id) => alive(id) && graph.nodes[id]!.parentId === null);
    if (roots.length <= 1) {
      return { status: 'noop', message: `顶级节点只有 ${roots.length} 个，无需整理` };
    }
    let canonical = roots[0]!;
    let best = -1;
    for (const id of roots) {
      const leaves = (await this.nodeView(id))?.leafCount ?? 0;
      if (leaves > best) {
        best = leaves;
        canonical = id;
      }
    }
    const merged: Array<{ id: string; name: string }> = [];
    const failures: Array<{ id: string; name: string; reason: string }> = [];
    for (const id of roots) {
      if (id === canonical) continue;
      const name = graph.nodes[id]?.name ?? id;
      const result = await this.reparentSubtree({
        nodeId: id,
        parentId: canonical,
        reason: `整理为单一根：把「${name}」并入「${graph.nodes[canonical]?.name ?? canonical}」（顶级节点应唯一）`,
      });
      if (result.status === 'ok') merged.push({ id, name });
      else {
        failures.push({
          id,
          name,
          reason: 'message' in result && typeof result.message === 'string' ? result.message : result.status,
        });
      }
    }
    debugBus.info('structure', `整理为单一根：并入 ${merged.length} 枝，失败 ${failures.length}`);
    return {
      status: 'ok',
      canonical: { id: canonical, name: graph.nodes[canonical]?.name ?? canonical },
      merged,
      failures,
    };
  }

  /** 调整父子关系（面板路径；模型侧不开放）。走同一套落库与审计。 */
  /**
   * **改父节点**（会话工具 `pm_move` 与面板拖拽共用的对外入口）。
   *
   * 只把 `reparentSubtree` 暴露出来，**不在这里重写判据**：
   * 成环保护、重复枝检查、审计记录都在领域层（`mutateReparent`）里，两处各写一遍迟早打架。
   * 用户口径："拖动能力 AI 有也就是你有就行了" —— 会话侧需要一个**能修树**的工具，
   * 而不是让人一个个手拖（重复分支这种活儿，判断依据在数据里，不在手感里）。
   */
  async reparentNode(input: {
    nodeId: string;
    parentId: string | null;
    reason?: string;
    /** 调用方来源（`callerOf` 会给 `session` / `subagent` / `user`）。 */
    by?: 'user' | 'session' | 'subagent';
    actorId?: string;
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    return this.reparentSubtree({
      nodeId: input.nodeId,
      parentId: input.parentId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      // 领域层只区分"人/会话"两类来源；子代理按会话记（它就是会话派出去的活）
      ...(input.by !== undefined ? { by: input.by === 'user' ? ('user' as const) : ('session' as const) } : {}),
    });
  }

  /**
   * **审查通过的级联清理**（FR-164 的"遗传"）：清掉该节点**及其整枝**的待审标记。
   *
   * 为什么必须级联：用户口径是"父节点审查了，通审整枝"。只清自己会留下
   * "父审过了、子还在待审"的自相矛盾状态 —— 而且取任务时那些子节点还会挡在最前面。
   *
   * 面板右键（`clear-review`）与会话工具（`pm_review pass`）**共用这一份**实现。
   */
  async clearReviewFlags(input: {
    nodeId: string;
    by?: 'user' | 'session';
    /** 发起这次审查通过的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<{
    cleared: number;
    failed: string[];
    subtree: number;
  }> {
    await this.bindForCall(input.sessionId);
    const { graph, derived } = await this.derive(input.sessionId);
    const subtree = subtreeIds(derived.index, input.nodeId);
    let cleared = 0;
    const failed: string[] = [];
    for (const id of subtree) {
      if (graph.nodes[id]?.needsReview !== true) continue;
      const done = await this.patchNode({
        nodeId: id,
        patch: { needsReview: false },
        by: input.by ?? 'user',
        reason:
          id === input.nodeId
            ? '审查通过（FR-164）'
            : '父节点审查通过 ⇒ 整枝视为已审（FR-164 遗传）',
      });
      if (done.status === 'ok') cleared += 1;
      else failed.push(id);
    }
    return { cleared, failed, subtree: subtree.length };
  }

  /**
   * **待审查队列**（FR-164）：供会话工具 `pm_review list` 与界面读取。
   *
   * 按 `nextTask` 的口径排序（待审 > 关注 > 优先级 > 进度），但**不筛掉有子节点的枝** ——
   * 审查常常是针对一整块的（用户可以标一个功能点，让它整枝进入待审视野）。
   */
  async reviewQueue(sessionId?: string): Promise<
    Array<{ id: string; name: string; derivedState: string; progress: number; refs: Array<{ type: string; target: string }> }>
  > {
    const { graph, derived } = await this.derive(sessionId);
    const out: Array<{
      id: string;
      name: string;
      derivedState: string;
      progress: number;
      refs: Array<{ type: string; target: string }>;
    }> = [];
    for (const node of Object.values(graph.nodes)) {
      if (node.needsReview !== true) continue;
      const state = derived.nodes.get(node.id);
      if (state === undefined || state.derivedState === 'removed') continue;
      out.push({
        id: node.id,
        name: node.name,
        derivedState: state.derivedState,
        progress: state.progress,
        refs: (node.refs ?? []).map((ref) => ({ type: ref.type, target: ref.target })),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  private async reparentSubtree(input: {
    nodeId: string;
    parentId: string | null;
    reason?: string;
    by?: 'user' | 'session';
    /** 发起这次写入的会话（据此把项目绑到**该会话**的工作区，见 `bindForCall`）。 */
    sessionId?: string;
  }): Promise<ApplyResult> {
    await this.bindForCall(input.sessionId);
    const endOperation = this.enterOperation();
    try {
      const graph = await this.readGraph();
      const result = mutateReparent(
        graph,
        {
          nodeId: input.nodeId,
          parentId: input.parentId,
          by: input.by ?? 'user',
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        },
        this.mutationContext(),
      );
      return await this.persist(result);
    } finally {
      endOperation();
    }
  }

  /**
   * 面板内发起的节点动作（右键菜单）。
   *
   * **为什么是一个分发口而不是十个路由**：这些动作的确认语义完全一样
   * （面板前的用户点了一下 = 确认，§6.7f 第 2 行），合并成一个入口后
   * "哪些动作需要二次确认"就只有一处判据，不会漏。
   *
   * 模型侧走不到这里（模型只有 `pm_*` 工具，那条路必须过 `ctx.approval` 且 fail-closed）。
   */
  async panelNodeAction(input: {
    action:
      | 'focus'
      | 'unfocus'
      | 'pause'
      | 'resume'
      | 'hold'
      | 'release'
      | 'add-child'
      | 'rename'
      | 'describe'
      | 'set-priority'
      | 'set-parent'
      | 'mark-review'
      | 'clear-review'
      | 'snapshot';
    nodeId: string;
    /** 需要二次确认的动作：`confirm !== true` 时只回影响范围。 */
    confirm?: boolean;
    /** `add-child` / `rename` / `describe` 的文本输入；`set-priority` 传 1–10（空串=清除）；`set-parent` 传目标父节点 id。 */
    text?: string;
    /**
     * **`add-child` 一并写入的引用**（0.3.69，配合"未归属的改动"入口）。
     *
     * 为什么不让面板另开一条只写 refs 的路：`refs` 是节点的**身份键**输入，
     * 写错会让下次建树认错节点；所以它必须走**同一条** `addNode`（校验、审计、身份键重算一处都不少）。
     */
    refs?: Ref[];
    /** `add-child` 的节点种类（默认 task）。 */
    kind?: NodeKind;
    reason?: string;
    by?: 'user' | 'session';
    /** 发起这次面板动作的会话（会话侧 `pm_review` 会传；浏览器面板轮询不传）。 */
    sessionId?: string;
  }): Promise<{
    status: 'ok' | 'needs-confirm' | 'denied';
    action: string;
    /** 需要确认时的说明（面板直接显示）。 */
    preview?: string;
    message?: string;
    code?: string;
    /** 让面板把结果说得更具体（如新节点 id、交接文档名）。 */
    detail?: Record<string, unknown>;
  }> {
    const { graph, derived } = await this.derive(input.sessionId);
    const node = graph.nodes[input.nodeId];
    if (!node) {
      return { status: 'denied', action: input.action, code: 'E_NOT_FOUND', message: '节点不存在' };
    }
    const view = await this.nodeView(input.nodeId);
    const isLeaf = (view?.childCount ?? 0) === 0;
    const by = input.by ?? 'user';

    /** 破坏性动作：先给影响范围，确认后再执行。 */
    const destructive =
      input.action === 'pause' || input.action === 'hold' || input.action === 'snapshot';
    if (destructive && input.confirm !== true) {
      const lines = [
        input.action === 'pause'
          ? `将暂停「${node.name}」及其整枝，并生成《继续交接文档》+ 自动回滚点`
          : input.action === 'hold'
            ? `将拦停「${node.name}」及其整枝（仅父节点），生成《放行交接文档》+ 整枝回滚点`
            : `将为「${node.name}」建立一个手动回滚点（不暂停任务）`,
        `- 节点：${node.name}（${isLeaf ? '叶任务' : `枝，含 ${view?.leafCount ?? 0} 个叶节点`}）`,
        '- 未覆盖项：shell 命令产生的写入、外部进程与其他工具的改动不在回滚范围内',
      ];
      return { status: 'needs-confirm', action: input.action, preview: lines.join('\n') };
    }

    switch (input.action) {
      case 'focus':
      case 'unfocus': {
        const result = await this.setFocus({
          nodeId: input.nodeId,
          focus: input.action === 'focus',
          by,
        });
        return this.panelResult(input.action, result);
      }
      case 'pause': {
        const result = await this.pauseNode({
          nodeId: input.nodeId,
          by,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        return this.panelResult('pause', result, {
          ...(result.handoff !== undefined ? { handoff: result.handoff.fileName } : {}),
          ...(result.snapshot !== undefined ? { snapshot: result.snapshot.snapshotId } : {}),
          ...(result.snapshot === undefined ? { snapshotSkipped: true } : {}),
        });
      }
      case 'hold': {
        const result = await this.holdNode({
          nodeId: input.nodeId,
          by,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
        });
        return this.panelResult('hold', result, {
          ...(result.handoff !== undefined ? { handoff: result.handoff.fileName } : {}),
          ...(result.snapshot !== undefined ? { snapshot: result.snapshot.snapshotId } : {}),
        });
      }
      case 'resume': {
        const result = await this.resumeNode({ nodeId: input.nodeId, by });
        return this.panelResult('resume', result, {
          ...(result.handoff !== undefined ? { handoff: result.handoff.fileName } : {}),
        });
      }
      case 'release': {
        const result = await this.releaseNode({ nodeId: input.nodeId, by });
        return this.panelResult('release', result, {
          ...(result.handoff !== undefined ? { handoff: result.handoff.fileName } : {}),
        });
      }
      case 'add-child': {
        const name = (input.text ?? '').trim();
        if (name === '') {
          return { status: 'denied', action: 'add-child', code: 'E_NAME', message: '节点名称不能为空' };
        }
        const added = await this.addNode({
          parentId: input.nodeId,
          name,
          by,
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.refs !== undefined && input.refs.length > 0 ? { refs: input.refs } : {}),
        });
        return this.panelResult('add-child', added, {
          ...(added.nodeId !== undefined ? { nodeId: added.nodeId } : {}),
        });
      }
      case 'rename': {
        const name = (input.text ?? '').trim();
        if (name === '') {
          return { status: 'denied', action: 'rename', code: 'E_NAME', message: '节点名称不能为空' };
        }
        const renamed = await this.patchNode({ nodeId: input.nodeId, patch: { name }, by });
        return this.panelResult('rename', renamed);
      }
      case 'describe': {
        const description = (input.text ?? '').trim();
        if (description === '') {
          return { status: 'denied', action: 'describe', code: 'E_NAME', message: '描述不能为空' };
        }
        const described = await this.patchNode({
          nodeId: input.nodeId,
          patch: { description },
          by,
        });
        return this.panelResult('describe', described);
      }
      case 'mark-review': {
        /**
         * **标记待审查**（FR-164，右键入口）。
         *
         * 只是一个旗标：告诉"取下一个该做的"这条**排在最前**（用户口径："审查优先级大于关注"）。
         * 不动进度、不改状态 —— 审查是"回头看质量"，不是"往前干活"。
         */
        const marked = await this.patchNode({
          nodeId: input.nodeId,
          patch: { needsReview: true },
          by,
          reason: '面板标记待审查（FR-164）',
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        });
        return this.panelResult('mark-review', marked, { needsReview: true });
      }
      case 'clear-review': {
        /**
         * **审查通过**（FR-164）：标记消失，且**整枝视为已审**（遗传）。
         *
         * 用户口径："审查可遗传，就是父节点审查了，通审整枝。审查标记在审查完成后消失"。
         * 级联实现在 `clearReviewFlags`（与会话工具 `pm_review` **共用同一份**，不写两遍）。
         */
        const outcome = await this.clearReviewFlags({
          nodeId: input.nodeId,
          by,
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
        });
        return {
          status: 'ok',
          action: 'clear-review',
          message:
            outcome.failed.length === 0
              ? `审查通过：清掉 ${outcome.cleared} 个待审标记${outcome.subtree > 1 ? '（含整枝）' : ''}`
              : `审查通过：清掉 ${outcome.cleared} 个，${outcome.failed.length} 个未清掉`,
          detail: { cleared: outcome.cleared, failed: outcome.failed.length, subtree: outcome.subtree },
        };
      }
      case 'set-parent': {        /**
         * **改父节点**（用户诉求："移到…/拖拽改父"）。
         *
         * 内核直接复用 `reparentSubtree` —— 它本来就带**成环保护**（不许挂到自己的子孙下面）
         * 与**重复枝保护**，还自带审计记录（`applyAiTree` 里"按身份复用 + 挂点"走的就是它）。
         * 这里只负责把 `text`（目标节点 id）翻译成参数并做最基本的存在性检查，
         * **不另写一套移动逻辑**（两套判据迟早打架）。
         */
        const targetId = (input.text ?? '').trim();
        if (targetId === '') {
          return {
            status: 'denied',
            action: 'set-parent',
            code: 'E_PARENT',
            message: '要指定目标父节点的 id（拖拽时会自动带上）。',
          };
        }
        if (targetId === input.nodeId) {
          return { status: 'denied', action: 'set-parent', code: 'E_SELF', message: '不能把节点挂到它自己下面。' };
        }
        const target = graph.nodes[targetId];
        if (target === undefined) {
          return { status: 'denied', action: 'set-parent', code: 'E_NOT_FOUND', message: '目标父节点不存在。' };
        }
        const moved = await this.reparentSubtree({
          nodeId: input.nodeId,
          parentId: targetId,
          by,
          reason: '面板拖拽改父节点（用户当场操作）',
        });
        if (moved.status !== 'ok') return this.panelResult('set-parent', moved);
        return this.panelResult('set-parent', moved, {
          parentId: targetId,
          parentName: target.name,
        });
      }
      case 'set-priority': {        /**
         * **优先级由人改**（FR-162 ② 的"人可改"）：1 最高、10 最低；空串 = 清除（回到"未设置"）。
         *
         * 关键在 `prioritySource: 'user'`：AI 建树时有**"人改过的不许覆盖"**的保护
         * （见 `applyAiTree` 里的 `prioritySource === 'user'` 分支），
         * 所以这一笔一旦落下，后面的 AI 建树就不能悄悄把它改回去 —— 只会走审核（或如实记进 notes）。
         * 少了这个来源标记，"人改的优先级"下一轮建树就没了。
         */
        const raw = (input.text ?? '').trim();
        if (raw === '') {
          const cleared = await this.patchNode({ nodeId: input.nodeId, patch: { priority: undefined }, by });
          return this.panelResult('set-priority', cleared, { priority: null });
        }
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > 10) {
          return {
            status: 'denied',
            action: 'set-priority',
            code: 'E_PRIORITY',
            message: '优先级要填 1–10 的整数（1 最高）；留空表示清除。',
          };
        }
        const patched = await this.patchNode({
          nodeId: input.nodeId,
          patch: { priority: value, prioritySource: 'user' },
          by,
        });
        return this.panelResult('set-priority', patched, { priority: value });
      }
      case 'snapshot': {
        const captured = await this.captureSnapshot({
          nodeId: input.nodeId,
          reason: 'manual',
          force: true,
        });
        // CaptureResult 用 `created` 表达"这次是否真的建了点"（内容没变时 created=false）
        if (captured.created && captured.snapshotId !== undefined) {
          return {
            status: 'ok',
            action: 'snapshot',
            message: `已建立回滚点 ${captured.snapshotId}`,
            detail: { snapshot: captured.snapshotId, reason: captured.reason },
          };
        }
        return {
          status: 'ok',
          action: 'snapshot',
          message: `未新建回滚点：${captured.reason}`,
          detail: { created: false, reason: captured.reason },
        };
      }
      default: {
        // 穷尽检查：新增动作时这里会编译报错，避免"加了菜单项却没有实现"
        const exhaustive: never = input.action;
        return { status: 'denied', action: String(exhaustive), message: '未知动作' };
      }
    }
  }

  /** 把 `ApplyResult` 归一化成面板需要的形状（成功/拒绝 + 说明）。 */
  private panelResult(
    action: string,
    result: ApplyResult,
    detail?: Record<string, unknown>,
  ): {
    status: 'ok' | 'denied';
    action: string;
    message?: string;
    code?: string;
    detail?: Record<string, unknown>;
  } {
    if (result.status === 'ok') {
      return {
        status: 'ok',
        action,
        message: '已完成',
        ...(detail !== undefined ? { detail } : {}),
      };
    }
    const message =
      'message' in result && typeof result.message === 'string'
        ? result.message
        : `被拒绝（${'code' in result ? String(result.code) : result.status}）`;
    return {
      status: 'denied',
      action,
      message,
      ...('code' in result ? { code: String(result.code) } : {}),
    };
  }

  /** 写入块归属（供工具做 rev/structRev 校验说明）。 */
  static blockOfPatch(patch: PatchFields): string {
    return blockOf(patch);
  }
}

/**
 * 从 agents 注册表按 id 取 agent（**读法只此一处**）。
 *
 * 单独抽出来是因为它有个容易踩的语义：注册表在、`get` 抛错、`get` 返回 undefined 是**三种**情况，
 * 而调用方只需要知道"拿到没有"。把不可达与查不到合并成一个 `undefined` 之前，
 * 至少要让"注册表本身在不在"能被单独问到（见 `agentsRegistry`）。
 */
function readRegistry(
  registry: { get?: (id: string) => unknown } | undefined,
  id: string,
): unknown {
  try {
    return registry?.get?.(id);
  } catch {
    return undefined;
  }
}

/** 计算两份图的节点差异（用于只写变化的记录）。 */
function diffNodeIds(
  before: GraphSnapshot | undefined,
  after: GraphSnapshot,
): string[] {
  const out: string[] = [];
  for (const [id, node] of Object.entries(after.nodes)) {
    const prev = before?.nodes[id];
    if (!prev || JSON.stringify(prev) !== JSON.stringify(node)) out.push(id);
  }
  return out;
}

/** 收集整枝 id（含自身）。 */
function collectSubtree(index: ReturnType<typeof buildIndex>, rootId: string): string[] {
  const out: string[] = [];
  const stack = [rootId];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    out.push(current);
    for (const childId of index.childrenOf.get(current) ?? []) stack.push(childId);
  }
  return out;
}

/** 整枝（不含自身），用于快照覆盖范围。 */
function collectBranch(index: ReturnType<typeof buildIndex>, rootId: string): string[] {
  return collectSubtree(index, rootId).filter((id) => id !== rootId);
}

/**
 * 两条路径是否指向同一个工作区。
 *
 * 用归一化比较（大小写/斜杠/结尾斜杠/`\\?\` 前缀），否则"同一个工作区"会被认成两个，
 * 于是每个写法都新建一个项目。
 */
function isSameRoot(a: string, b: string): boolean {
  return normalizeRootPath(a) === normalizeRootPath(b);
}

/**
 * 面板显式声明的作用域**保质期**（毫秒）。
 *
 * 为什么要有上限：`panelScopeRoot` 是"用户此刻在看哪个工作区"的记账，而用户可能
 * 关掉面板、去别的会话干活 —— 那时这条记账就该失效，让读路径回到"按会话 cwd"。
 * 面板正常轮询是 1s 一次，两分钟足够宽松（连续 120 次没刷新才判失效），
 * 又不会让一个废弃的作用域长期劫持这个会话的读。
 */
const PANEL_SCOPE_TTL_MS = 120_000;

/**
 * 尽力从环境推断工作区根。
 *
 * DSH 的工作区 cwd 是 **per-call** 值（`exec.agent.session.header.cwd`），
 * 不在 `ctx` 上；因此在没有 agent 上下文时回落到 `DSH_WORKSPACE`/`PWD`，
 * 有 agent 上下文时由工具层显式传入（见 `src/tools/`）。
 */
function readWorkspaceRootFromEnv(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  if (!env) return undefined;
  return env['DSH_WORKSPACE'] ?? env['PWD'] ?? env['INIT_CWD'] ?? undefined;
}