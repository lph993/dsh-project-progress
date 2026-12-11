/**
 * **AI 树修复的提示词**（0.3.21；0.3.76 改成"直接修"）。
 *
 * ## 为什么规则不够（这是本文件存在的理由）
 *
 * `domain/consolidate.ts` 的规则式整理只做三件**机械**事：
 * - `move`：节点被"引用重叠/同名"判定为错位；
 * - `fold`：**refs 互为子集**（字符串集合判定）的并列副本合并；
 * - `delete`：被删者的 refs **逐条被覆盖**的空壳。
 *
 * 这些判据的共同点是**可机械核对** —— 好处是不撒谎，坏处是**大量真问题它看不见**：
 * 两个枝讲同一件事但 refs 写法不同、功能点挂错父、名字/描述过时、该拆该并需要理解业务。
 * 所以机械部分继续用规则，**语义部分交给模型**。
 *
 * ## 0.3.76 的关键变化：从"只提议"改成"直接执行"
 *
 * 用户口径（2026-12-11）："AI 审树就相当于修树，就是哪里该添枝叶，哪里枝叶需要移动到哪，
 * 哪里应该砍掉，而且是不用确认的 —— 毕竟树枝叶都多、没有什么合适的展示方式。"
 *
 * 于是：
 * - 动作集新增 `add`（添枝叶）；`delete` / `merge` / `split` 都会被**自动执行**；
 * - 面板不再逐条确认，执行前由宿主**自动打回滚点**（快照），失败的动作如实回告；
 * - 模型的任务是"给出**要执行的修改**"，不是"提出建议"。
 *
 * ## 纪律
 *
 * 1. **只输出 JSON**；动作里的 id 只许来自白名单；
 * 2. **不许编**：拿不准 → `uncertain`；不要为了凑数硬给动作；
 * 3. **root 不动**（不许 delete/move 根节点）；
 * 4. `add` 的 refs 必须是**工作区相对路径**（从树的 refs 里能看到的真实路径），不许编。
 */
import type { NodeKind } from '../shared/types.ts';

/** 渲染给模型的一个节点（只带判断需要的事实，不带实现细节）。 */
export interface RepairNodeView {
  id: string;
  name: string;
  /** 父节点 id（`null` = 顶级）。 */
  parentId: string | null;
  kind: string;
  /** 树深（0 = 顶级），帮模型理解层级。 */
  depth: number;
  progress: number;
  state: string;
  description?: string;
  /** 工作区相对路径（已归一化）。 */
  refs: readonly string[];
  /** 直接子节点数。 */
  childCount: number;
}

export interface RepairPromptInput {
  projectName: string;
  nodes: readonly RepairNodeView[];
  /** 规则式整理已经算出的机械动作（让模型**不要重复提议**同一件事）。 */
  mechanicalActions: readonly { kind: string; nodeId: string; name: string; reason: string }[];
  /** 规则式整理只报告、不处置的观察（例如"部分重叠"）——交给模型判断。 */
  notes: readonly string[];
}

/** 允许的动作集（**封闭**：模型不许发明新的动作类型）。 */
export const REPAIR_ACTION_KINDS = [
  'add', // 新增一个节点（parentId + name + refs）
  'merge', // 把 nodeId 合并进 intoNodeId（语义重复）
  'move', // 把 nodeId 挂到 toParentId 下（层级错位）
  'rename', // 改名字（newName）
  'describe', // 补/改描述（newDescription）
  'split', // 一个节点装了多件事 ⇒ 拆出子节点（每个子节点一个名字）
  'delete', // 空壳/无意义节点（需说明理由）
] as const;

export const AI_REPAIR_SYSTEM_PROMPT = [
  '你是项目进度树的**维护者**。给你一棵树和机械判据的结果，',
  '你的任务是找出**机械判据看不见的问题**，并给出**可执行**的修改动作',
  '（面板路径会直接执行；工具路径会把方案返回给人看）。',
  '',
  '## 你要找的（按价值排序）',
  '1. **该添的**：明显缺失的功能/任务节点（有真实代码或文档依据）⇒ `add`，',
  '   把 `refs` 指向它负责的**具体路径**（目录或文件），不要指整个工程；',
  '2. **该并的**：两个节点在讲同一件事（哪怕 refs 写法不同、名字不完全一样）⇒ `merge`；',
  '3. **该挪的**：功能点挂错了父（明显属于另一枝）⇒ `move`；',
  '4. **该砍的**：空壳（无 refs、无描述、进度 0、名字无信息量）或与已合并节点重复 ⇒ `delete`；',
  '5. **该拆的**：一个节点塞了多件互不相关的事 ⇒ `split`（给出子节点名）；',
  '6. **名不副实 / 描述过时** ⇒ `rename` / `describe`。',
  '',
  '## 硬性纪律（违反即整份输出作废）',
  '- **只输出一个 JSON 对象**，不要解释、不要 markdown 代码块围栏；',
  '- 动作里的 id **必须**来自我给你的清单，**一个字符都不许自己造**；',
  '- `kind` 只能取这几值之一：' + REPAIR_ACTION_KINDS.join(' / ') + '；',
  '- **根节点不许 delete / move**；',
  '- **不要重复**"机械判据已算出的动作"里的同一件事；',
  '- `add` 的 `refs` 必须是工作区相对路径（可参考树里已有节点的 refs 写法），不许写不存在的路径；',
  '- **拿不准的不要硬给动作**：放进 `uncertain`（写清为什么拿不准）。宁可不提，也不要制造动作。',
  '',
  '## 输出格式',
  '{',
  '  "summary": "一句话总述你对这棵树健康状况的判断",',
  '  "actions": [',
  '    { "kind": "add", "parentId": "...", "name": "...", "nodeKind": "feature|task", "refs": ["src/..."], "description": "...", "reason": "为什么缺它" },',
  '    { "kind": "merge", "nodeId": "...", "intoNodeId": "...", "reason": "为什么是同一件事" },',
  '    { "kind": "move", "nodeId": "...", "toParentId": "...", "reason": "为什么该挂那里" },',
  '    { "kind": "rename", "nodeId": "...", "newName": "...", "reason": "..." },',
  '    { "kind": "describe", "nodeId": "...", "newDescription": "...", "reason": "..." },',
  '    { "kind": "split", "nodeId": "...", "suggestedChildren": ["...", "..."], "reason": "..." },',
  '    { "kind": "delete", "nodeId": "...", "reason": "为什么它是空壳" }',
  '  ],',
  '  "uncertain": [ { "nodeIds": ["..."], "question": "你为什么拿不准" } ]',
  '}',
].join('\n');

/** `add` 动作允许的节点类型（模型可能写 `nodeKind`，缺省按 task 处理）。 */
export function nodeKindOf(value: unknown): NodeKind {
  return value === 'feature' ? 'feature' : 'task';
}

/** 把树渲染成提示词正文（**确定性顺序**：按 depth、再按名称，保证同输入同提示词 ⇒ 可缓存）。 */
export function buildRepairPrompt(input: RepairPromptInput): string {
  const lines: string[] = [];
  lines.push(`项目：${input.projectName}`);
  lines.push(`节点总数：${input.nodes.length}`);
  lines.push('');
  lines.push('## 树（缩进表示层级；`#id` 是动作里必须原样引用的 id）');
  const sorted = [...input.nodes].sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
  for (const node of sorted) {
    const indent = '  '.repeat(node.depth);
    const bits = [
      `${indent}- ${node.name}`,
      `[#${node.id}]`,
      `(${node.kind}, ${node.state}, 进度 ${Math.round(node.progress * 100)}%, 子 ${node.childCount})`,
    ];
    lines.push(bits.join(' '));
    if (node.description !== undefined && node.description !== '') {
      lines.push(`${indent}    简述：${node.description}`);
    }
    if (node.refs.length > 0) {
      lines.push(`${indent}    refs：${node.refs.join('、')}`);
    }
  }
  lines.push('');
  lines.push('## 机械判据已算出的动作（**不要重复提议这些**）');
  if (input.mechanicalActions.length === 0) lines.push('（无）');
  for (const action of input.mechanicalActions) {
    lines.push(`- ${action.kind}：${action.name} [#${action.nodeId}] —— ${action.reason}`);
  }
  lines.push('');
  lines.push('## 机械判据只报告、未处置的观察（交给你判断）');
  if (input.notes.length === 0) lines.push('（无）');
  for (const note of input.notes) lines.push(`- ${note}`);
  lines.push('');
  lines.push('现在按系统提示的格式输出那个 JSON 对象。');
  return lines.join('\n');
}
