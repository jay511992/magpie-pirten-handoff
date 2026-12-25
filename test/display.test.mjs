import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachClient, resetDisplayForTests } from '../src/display.mjs';
import { onRequest } from '../src/counter.hooks.mjs';
import { applyPirtenRulesDetailed } from '../src/rules.mjs';

process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'pirten-display-'));
const context = session => ({ protocol: 'responses', path: '/v1/responses', session, state: {}, options: { enabled: true },
  reject(status, reason) { this.rejection = { status, reason }; }, report() {} });

test('规则改写明细包含移除的工具、图片数量与路径', () => {
  const { body, report } = applyPirtenRulesDetailed({
    model: 'pirten/gpt-6.3-astra',
    instructions: '保留',
    tools: [{ type: 'function', name: 'exec' }, { type: 'function', name: 'spawn_agent' }, { type: 'function', name: 'view_image' }],
    input: [
      { role: 'user', content: '改功能' },
      { type: 'function_call', name: 'view_image', arguments: '{"path":"E:/a.png"}', call_id: 'c1' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAA' }] },
    ],
  });
  assert.equal(report.rulesAdded, true);
  assert.deepEqual(report.toolsRemoved, ['spawn_agent', 'view_image']);
  assert.equal(report.imagesReplaced, 1);
  assert.deepEqual(report.imagePaths, ['E:/a.png']);
  assert.equal(JSON.stringify(body).includes('data:image'), false);
});

test('pirten 请求改写会写 Magpie 日志并各弹一次规则/图片提示', async () => {
  const logs = [];
  const toasts = [];
  resetDisplayForTests();
  attachClient({
    app: { log: ({ body }) => logs.push(body) },
    tui: { showToast: ({ body }) => toasts.push(body) },
  });
  const body = {
    model: 'pirten/gpt-6.3-astra', instructions: '保留',
    tools: [{ type: 'function', name: 'exec' }, { type: 'function', name: 'spawn_agent' }],
    input: [
      { role: 'user', content: '改功能' },
      { type: 'function_call', name: 'view_image', arguments: '{"path":"E:/b.png"}', call_id: 'c2' },
      { type: 'function_call_output', call_id: 'c2', output: [{ type: 'input_image', image_url: 'data:image/png;base64,BBB' }] },
    ],
  };
  await onRequest(body, context('d1'));
  await onRequest(body, context('d1'));
  const audit = logs.filter(l => l.service === 'pirten-handoff' && l.level === 'info');
  assert.ok(audit.length >= 2);
  assert.match(audit[0].message, /移除工具\[spawn_agent\]/);
  assert.match(audit[0].message, /图片转为路径文本 1 张\[E:\/b\.png\]/);
  assert.equal(toasts.filter(t => t.title === 'Pirten · 已启用供应商规则').length, 1);
  assert.equal(toasts.filter(t => t.title === 'Pirten · 图片已转为路径').length, 1);
  assert.match(toasts.find(t => t.title === 'Pirten · 图片已转为路径').message, /E:\/b\.png/);
});

test('本地拦截会写警告日志并提示一次', async () => {
  const logs = [];
  const toasts = [];
  resetDisplayForTests();
  attachClient({
    app: { log: ({ body }) => logs.push(body) },
    tui: { showToast: ({ body }) => toasts.push(body) },
  });
  const body = { model: 'pirten/gpt-6.3-astra', input: [{ role: 'user', content: '访问 192.168.1.2 内网' }] };
  await onRequest(body, context('d2'));
  assert.ok(logs.some(l => l.level === 'warn' && /本地拦截/.test(l.message)));
  assert.equal(toasts.filter(t => t.title === 'Pirten · 本地拦截').length, 1);
});

test('显示接口异常不影响请求', async () => {
  resetDisplayForTests();
  attachClient({
    app: { log() { throw new Error('boom'); } },
    tui: { showToast() { throw new Error('boom'); } },
  });
  const body = { model: 'pirten/gpt-6.3-astra', input: [{ role: 'user', content: '访问 192.168.1.2 内网' }] };
  await assert.doesNotReject(() => onRequest(body, context('d3')));
});
