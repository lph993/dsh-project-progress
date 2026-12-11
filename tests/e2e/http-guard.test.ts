/**
 * **跨站请求防护**（0.3.79 审查发现）。
 *
 * 这些路由监听在 `127.0.0.1` 且没有鉴权：任何网页都能向它发请求。
 * 状态变更路由（`POST /pm/ai/repair` 会直接改树、`POST /pm/ai/build` 会花模型钱、
 * `POST /pm/settings`、`POST /pm/node/action`…）如果接受跨站"简单请求"，就是 CSRF。
 *
 * 判据：带 `Origin` 的请求必须同源，且状态变更必须 `content-type: application/json`
 * （浏览器跨站无法在不触发预检的情况下发出）。无 `Origin`（curl/测试）照常放行。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createFakeContext } from './fake-host.ts';

test('CSRF 防护：跨站 POST 被拒，同源 JSON POST 放行', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pm-csrf-'));
  const ctx = createFakeContext({ workspace });
  ctx.services.set('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) });
  ctx.services.set('llm', { stream: () => { throw new Error('不该调到模型'); } });
  const module = (await import('../../lib/index.js')) as {
    apply(ctx: unknown, config: unknown): Promise<void>;
  };
  await module.apply(ctx, {});
  const route = ctx.registeredRoutes.find((entry) => entry.path === '/pm');
  assert.ok(route, '未注册 /pm 前缀路由');

  const call = async (
    headers: Record<string, string> | undefined,
    body = '{}',
    url = '/pm/ai/cancel',
    method = 'POST',
  ): Promise<{ status: number; text: string }> => {
    let status = 0;
    let text = '';
    const res = {
      writeHead(code: number) {
        status = code;
      },
      end(chunk?: string) {
        text = chunk ?? '';
      },
    };
    const req = {
      url,
      method,
      ...(headers !== undefined ? { headers } : {}),
      on: (event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'data') listener(body);
        if (event === 'end') listener();
      },
    };
    await route.handler(req, res);
    return { status, text };
  };

  // ① 跨站（Origin 不同）→ 403，哪怕 content-type 是 JSON
  const cross = await call({
    origin: 'https://evil.example',
    host: '127.0.0.1:1234',
    'content-type': 'application/json',
  });
  assert.equal(cross.status, 403, `跨站 POST 必须被拒：${cross.text}`);

  // ② 同源但 text/plain（浏览器"简单请求"形态）→ 403
  const simple = await call({
    origin: 'http://127.0.0.1:1234',
    host: '127.0.0.1:1234',
    'content-type': 'text/plain',
  });
  assert.equal(simple.status, 403, '同源也要 JSON content-type（挡 no-cors 简单请求）');

  // ③ 同源 + JSON → 放行
  const same = await call({
    origin: 'http://127.0.0.1:1234',
    host: '127.0.0.1:1234',
    'content-type': 'application/json',
  });
  assert.equal(same.status, 200, `同源 JSON 必须放行：${same.text}`);

  // ④ 无 Origin（curl / 测试）→ 放行
  const anon = await call(undefined);
  assert.equal(anon.status, 200, '无 Origin 的本地调用照常放行');

  // ⑤ 跨站 GET（<img> / no-cors）也要拒：board 会改"面板在看哪个工作区"的意图
  const crossGet = await call(
    { host: '127.0.0.1:1234', 'sec-fetch-site': 'cross-site' },
    undefined,
    '/pm/board?root=E%3A%2Fthirty',
    'GET',
  );
  assert.equal(crossGet.status, 403, '跨站 GET 必须被拒（不许投毒面板作用域）');

  // ⑥ 同源 GET 正常
  const sameGet = await call(
    { host: '127.0.0.1:1234', 'sec-fetch-site': 'same-origin' },
    undefined,
    '/pm/health',
    'GET',
  );
  assert.equal(sameGet.status, 200, '同源 GET 必须放行');

  ctx.disposeAll();
  rmSync(workspace, { recursive: true, force: true });
});
