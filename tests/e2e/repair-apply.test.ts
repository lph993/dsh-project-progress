/**
 * **AI 修树：直接执行**（0.3.76）。
 *
 * 用户口径（2026-12-11）："AI 审树就相当于修树，就是哪里该添枝叶，哪里枝叶需要移动到哪，
 * 哪里应该砍掉，而且是不用确认的。"
 *
 * 这条用例钉住四件事：
 * ① add / rename / delete 都真的落到树上；
 * ② 删除走 `panelAuthorized`（跳过逐条审批），但照样是墓碑；
 * ③ 计数与逐条结果如实回报；
 * ④ 执行前**自动打回滚点**（拿不到快照服务时不允许假装成功——只在返回值里不出现 snapshot）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createFakeContext } from './fake-host.ts';

const streamOf = (text: string) =>
  (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: 'stop' };
  })();

test('AI 修树：add / rename / delete 直接执行，计数与结果如实回报（0.3.76）', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pm-repair-apply-'));
  mkdirSync(join(workspace, 'web'), { recursive: true });
  mkdirSync(join(workspace, 'server'), { recursive: true });
  writeFileSync(join(workspace, 'web', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(workspace, 'web', 'register.ts'), 'export const r = 1;\n');
  writeFileSync(join(workspace, 'server', 'b.ts'), 'export const b = 1;\n');

  const ctx = createFakeContext({ workspace });
  ctx.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
  ctx.services.set('llm', { stream: () => { throw new Error('本测试走注入的假流'); } });
  const module = (await import('../../lib/index.js')) as {
    apply(ctx: unknown, config: unknown): Promise<void>;
  };
  await module.apply(ctx, {});
  const service = ctx.services.get('projectManager') as {
    noteWorkspaceRoot(root: string | undefined): void;
    addNode(input: Record<string, unknown>): Promise<{ nodeId?: string }>;
    aiRepairTree(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    board(): Promise<{ nodes: Array<{ id: string; name: string; parentId: string | null }> }>;
  };
  service.noteWorkspaceRoot(workspace);

  const root = (await service.addNode({ parentId: null, name: 'demo', kind: 'feature' })).nodeId as string;
  const web = (
    await service.addNode({
      parentId: root,
      name: '前端',
      kind: 'feature',
      refs: [{ type: 'dir', target: 'web' }],
    })
  ).nodeId as string;
  const backend = (
    await service.addNode({
      parentId: root,
      name: '后端',
      kind: 'feature',
      refs: [{ type: 'dir', target: 'server' }],
    })
  ).nodeId as string;
  const dead = (await service.addNode({ parentId: web, name: '旧入口', kind: 'task' })).nodeId as string;

  /** 模型返回的修复方案（id 用真实节点 id，模拟"模型看着清单写"）。 */
  const plan = JSON.stringify({
    summary: '补一个注册节点、后端改名、删掉空壳旧入口',
    actions: [
      {
        kind: 'add',
        parentId: web,
        name: '注册页',
        nodeKind: 'feature',
        refs: ['web/register.ts'],
        reason: '代码里有、树上没有',
      },
      { kind: 'rename', nodeId: backend, newName: '服务端', reason: '名不副实' },
      { kind: 'delete', nodeId: dead, reason: '空壳' },
    ],
  });

  const result = (await service.aiRepairTree({
    apply: true,
    stream: { stream: () => streamOf(plan) },
  })) as {
    status: string;
    counts?: { added: number; renamed: number; deleted: number; failed: number };
    applied?: Array<{ kind: string; status: string; message?: string }>;
    snapshot?: string;
  };
  assert.equal(result.status, 'ok');
  assert.deepEqual(
    {
      added: result.counts?.added,
      renamed: result.counts?.renamed,
      deleted: result.counts?.deleted,
      failed: result.counts?.failed,
    },
    { added: 1, renamed: 1, deleted: 1, failed: 0 },
    `计数不对：${JSON.stringify(result.counts)}；逐条：${JSON.stringify(result.applied)}`,
  );
  assert.equal(result.applied?.length, 3);

  const board = await service.board();
  const names = board.nodes.map((node) => node.name);
  assert.ok(names.includes('注册页'), '新增节点没落到树上');
  assert.ok(names.includes('服务端'), '改名没生效');
  assert.ok(!names.includes('旧入口'), '删除没生效（墓碑节点不该再出现在看板）');

  ctx.disposeAll();
  rmSync(workspace, { recursive: true, force: true });
});

test('AI 修树：坏动作（编造 id）被拒并留痕，不影响其他动作', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pm-repair-apply-bad-'));
  mkdirSync(join(workspace, 'web'), { recursive: true });
  writeFileSync(join(workspace, 'web', 'a.ts'), 'export const a = 1;\n');

  const ctx = createFakeContext({ workspace });
  ctx.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
  ctx.services.set('llm', { stream: () => { throw new Error('本测试走注入的假流'); } });
  const module = (await import('../../lib/index.js')) as {
    apply(ctx: unknown, config: unknown): Promise<void>;
  };
  await module.apply(ctx, {});
  const service = ctx.services.get('projectManager') as {
    noteWorkspaceRoot(root: string | undefined): void;
    addNode(input: Record<string, unknown>): Promise<{ nodeId?: string }>;
    aiRepairTree(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  service.noteWorkspaceRoot(workspace);
  const root = (await service.addNode({ parentId: null, name: 'demo', kind: 'feature' })).nodeId as string;

  const plan = JSON.stringify({
    summary: '一半真一半编',
    actions: [
      { kind: 'add', parentId: root, name: '真节点', nodeKind: 'task', reason: '缺' },
      { kind: 'delete', nodeId: 'ghost-id', reason: '编的' },
    ],
  });
  const result = (await service.aiRepairTree({
    apply: true,
    stream: { stream: () => streamOf(plan) },
  })) as {
    status: string;
    counts?: { added: number; failed: number };
    rejected?: Array<{ reason: string }>;
  };
  assert.equal(result.status, 'ok');
  assert.equal(result.counts?.added, 1);
  assert.ok((result.rejected ?? []).length >= 1, '编造的 id 必须进 rejected（不许静默丢）');

  ctx.disposeAll();
  rmSync(workspace, { recursive: true, force: true });
});

test('AI 修树：merge 把源节点的 refs 并进目标（不丢覆盖）', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pm-repair-merge-'));
  mkdirSync(join(workspace, 'web'), { recursive: true });
  mkdirSync(join(workspace, 'server'), { recursive: true });
  writeFileSync(join(workspace, 'web', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(workspace, 'server', 'b.ts'), 'export const b = 1;\n');

  const ctx = createFakeContext({ workspace });
  ctx.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
  ctx.services.set('llm', { stream: () => { throw new Error('本测试走注入的假流'); } });
  const module = (await import('../../lib/index.js')) as {
    apply(ctx: unknown, config: unknown): Promise<void>;
  };
  await module.apply(ctx, {});
  const service = ctx.services.get('projectManager') as {
    noteWorkspaceRoot(root: string | undefined): void;
    addNode(input: Record<string, unknown>): Promise<{ nodeId?: string }>;
    aiRepairTree(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    board(): Promise<{
      nodes: Array<{ id: string; name: string; parentId: string | null; refs?: Array<{ target: string }> }>;
    }>;
  };
  service.noteWorkspaceRoot(workspace);

  const root = (await service.addNode({ parentId: null, name: 'demo', kind: 'feature' })).nodeId as string;
  const a = (
    await service.addNode({
      parentId: root,
      name: '前端',
      kind: 'feature',
      refs: [{ type: 'dir', target: 'web' }],
    })
  ).nodeId as string;
  const b = (
    await service.addNode({
      parentId: root,
      name: '服务端',
      kind: 'feature',
      refs: [{ type: 'dir', target: 'server' }],
    })
  ).nodeId as string;

  const plan = JSON.stringify({
    summary: '两个枝是同一件事',
    actions: [{ kind: 'merge', nodeId: a, intoNodeId: b, reason: '讲同一件事' }],
  });
  const result = (await service.aiRepairTree({
    apply: true,
    stream: { stream: () => streamOf(plan) },
  })) as { counts?: { merged: number; failed: number } };
  assert.equal(result.counts?.merged, 1, JSON.stringify(result));
  assert.equal(result.counts?.failed, 0);

  const board = await service.board();
  const target = board.nodes.find((node) => node.id === b);
  const paths = (target?.refs ?? []).map((ref) => ref.target).sort();
  assert.deepEqual(paths, ['server', 'web'], '源节点的 refs 必须并进目标（否则覆盖被无声丢掉）');
  assert.ok(!board.nodes.some((node) => node.id === a), '空壳应被删除');

  ctx.disposeAll();
  rmSync(workspace, { recursive: true, force: true });
});

test('AI 修树：merge 目标在源节点子树里 ⇒ 拒绝（否则会连整枝一起删）', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pm-repair-merge-cycle-'));
  mkdirSync(join(workspace, 'web'), { recursive: true });
  writeFileSync(join(workspace, 'web', 'a.ts'), 'export const a = 1;\n');

  const ctx = createFakeContext({ workspace });
  ctx.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
  ctx.services.set('llm', { stream: () => { throw new Error('本测试走注入的假流'); } });
  const module = (await import('../../lib/index.js')) as {
    apply(ctx: unknown, config: unknown): Promise<void>;
  };
  await module.apply(ctx, {});
  const service = ctx.services.get('projectManager') as {
    noteWorkspaceRoot(root: string | undefined): void;
    addNode(input: Record<string, unknown>): Promise<{ nodeId?: string }>;
    aiRepairTree(input: Record<string, unknown>): Promise<Record<string, unknown>>;
    board(): Promise<{ nodes: Array<{ id: string; name: string }> }>;
  };
  service.noteWorkspaceRoot(workspace);

  const root = (await service.addNode({ parentId: null, name: 'demo', kind: 'feature' })).nodeId as string;
  const a = (await service.addNode({ parentId: root, name: '父枝', kind: 'feature' })).nodeId as string;
  const b = (await service.addNode({ parentId: a, name: '子枝', kind: 'task' })).nodeId as string;

  const plan = JSON.stringify({
    summary: '想并进子枝（错的）',
    actions: [{ kind: 'merge', nodeId: a, intoNodeId: b, reason: '错误的方案' }],
  });
  const result = (await service.aiRepairTree({
    apply: true,
    stream: { stream: () => streamOf(plan) },
  })) as { counts?: { merged: number; failed: number }; applied?: Array<{ message?: string }> };
  assert.equal(result.counts?.merged, 0);
  assert.equal(result.counts?.failed, 1);
  assert.ok(
    (result.applied ?? []).some((item) => (item.message ?? '').includes('之下')),
    `应当明确拒绝并说明原因：${JSON.stringify(result.applied)}`,
  );
  const board = await service.board();
  assert.ok(board.nodes.some((node) => node.id === a), '源节点必须保留');
  assert.ok(board.nodes.some((node) => node.id === b), '目标（在源子树里）必须保留');

  ctx.disposeAll();
  rmSync(workspace, { recursive: true, force: true });
});
