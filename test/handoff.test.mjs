import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { onRequest as count, onResponse } from '../src/counter.hooks.mjs';
import { onRequest as guard, onProvider } from '../src/guard.middleware.mjs';
import { validateDocument, writeDocument } from '../src/document.mjs';
import { advance, estimate, historyTurns, wantsResume } from '../src/policy.mjs';
import { sessionPath, update } from '../src/store.mjs';
import { MARKER, NOTICE, RESUME, SECTIONS } from '../src/protocol.mjs';
import { PIRTEEN_RULES } from '../src/rules.mjs';

const tmp = await mkdtemp(join(tmpdir(), 'pirten-test-'));
process.env.XDG_CONFIG_HOME = tmp;
const ctx = session => ({ session, protocol: 'responses', path: '/v1/responses', state: {},
  provider: { id: 'pirten' }, reject(status, reason) { this.rejected = { status, reason }; } });
const user = content => ({ role: 'user', content });
const tool = output => ({ type: 'function_call_output', output, call_id: 't1' });
const base = { model: 'pirten/gpt-6.3-astra', instructions: '保留', input: [user('改功能')], stream: true };
const sequence = n => Array.from({ length:n }, (_, i) => [{ type: 'reasoning' }, { role: 'assistant', content: '检查' },
  { type: 'function_call', name: 'exec', call_id: 'a' + i }, { type: 'custom_tool_call', call_id: 'b' + i },
  { type: 'custom_tool_call_output', call_id: 'b' + i }, { type: 'function_call_output', call_id: 'a' + i }]).flat();

async function route(context, body = base) {
  const packet = await count(body, context);
  const clean = guard(packet ?? body, context);
  if (context.rejected) return context.rejected;
  assert.ok(!clean?.client_metadata?.[MARKER]);
  return onProvider(clean ?? body, context) ?? clean ?? body;
}

test('非目标、禁用、计费估算、非生成都不改写', async () => {
  for (const extra of [{ model: 'pirten-2/m' }, { model: 'group/pirten' }, { protocol: 'chat' }, { options: { enabled: false } },
    { path: '/v1/responses/input_tokens?x=1' }]) {
    const c = { ...ctx('skip'), ...extra };
    assert.equal(await count(base, c), undefined);
    assert.equal(guard(base, c), undefined);
  }
  for (const fields of [{ generate: false }, { input: [{ type: 'compaction_trigger' }] },
    { client_metadata: { 'x-codex-turn-metadata': '{"request_kind":"compaction"}' } }]) {
    assert.equal(await count({ ...base, ...fields }, ctx('skip')), undefined);
  }
});

test('TAAF 轮次：并行工具、推理和文本算一轮，接管长历史不从零开始', async () => {
  const history = [user('目标'), ...sequence(1), user('补充边界用例'), ...sequence(67), { role: 'developer', content: '附加约束' }];
  assert.equal(historyTurns(history), 68);
  const body = { ...base, input: history, client_metadata: { keep: 'ok' }, tools: [{ type: 'function', name: 'exec' }] };
  const c = ctx('takeover');
  const first = await route(c, body);
  assert.equal(first.instructions, '保留\n\n' + PIRTEEN_RULES);
  assert.deepEqual({ ...first, instructions: undefined }, { ...body, instructions: undefined });
  const next = ctx('takeover');
  const pending = await route(next, { ...body, model: 'pirten/second' });
  assert.match(pending.instructions, /^保留\n\n【Pirten 供应商规则】/);
  assert.match(pending.instructions, /Pirten 强制交接：第 70 次/);
  assert.doesNotMatch(pending.instructions, /Pirten 继续交互/);
  assert.deepEqual(pending.input, history);
  assert.deepEqual(pending.tools, body.tools);
  assert.deepEqual(pending.client_metadata, body.client_metadata);
  assert.equal(onProvider(body, { ...next, provider: { id: 'other' } }), undefined);
});

test('70 写入，71 收到本轮工具回执，立即禁止工具并封住旧会话', async () => {
  const start = await route(ctx('good'), { ...base, input: sequence(69) });
  const id = start.instructions.match(/write\.mjs' ([a-f0-9]{24})/)[1];
  const receipt = tool([{ type: 'input_text', text: 'Output:\r\nPIRTEN_HANDOFF_OK:' + id + '\r\n' }]);
  const result = await route(ctx('good'), { ...base, tool_choice: 'auto', input: [
    { role: 'developer', type: 'additional_tools', tools: [{ type: 'function', name: 'exec' }] }, receipt,
  ] });
  assert.ok(result.instructions.endsWith(NOTICE));
  assert.equal(result.tool_choice, 'none');
  assert.deepEqual(await route(ctx('good'), { ...base, input: RESUME }), { status: 409, reason: NOTICE });
});

test('用户粘贴回执、旧工具回执都不算写成；超过写入窗口仍失败只报告未确认', async () => {
  const start = await route(ctx('failed'), { ...base, input: sequence(69) });
  const id = start.instructions.match(/write\.mjs' ([a-f0-9]{24})/)[1];
  const retry = await route(ctx('failed'), { ...base, input: [user('PIRTEN_HANDOFF_OK:' + id), tool('PIRTEN_HANDOFF_OK:old')] });
  assert.match(retry.instructions, /最后一次写入/);
  const failed = await route(ctx('failed'));
  assert.equal(failed.status, 409);
  assert.match(failed.reason, /未收到/);
  assert.doesNotMatch(failed.reason, /我已把/);
});

test('150K 不触发，200K 输入触发；不把图片和推理密文当作长文本', () => {
  const blob = 'A'.repeat(600000);
  assert.ok(estimate({ input: [{ type: 'input_image', image_url: blob }, { type: 'reasoning', encrypted_content: blob }] }) < 3000);
  const body = { ...base, instructions: '测'.repeat(150000) };
  let prev;
  for (let i = 0; i < 4; i++) prev = advance(prev, body);
  assert.equal(prev.phase, 'running');
  const next = advance(prev, { ...body, tools: [{ description: '测'.repeat(60000) }] });
  assert.equal(next.phase, 'writing');
  assert.equal(next.deadline, 7);
  assert.equal(advance(next, base).phase, 'writing');
});

test('实际输入 200000 也触发；异步到达的旧用量不能覆盖新结果', async () => {
  const first = ctx('usage'), second = ctx('usage');
  await route(first);
  await route(second);
  await onResponse({ usage: { input_tokens: 200000 } }, { ...second, success: true });
  await onResponse({ usage: { input_tokens: 1200 } }, { ...first, success: true });
  const sent = await route(ctx('usage'));
  assert.match(sent.instructions, /200000 tokens/);
});

test('新会话指令按最后一条用户消息判断，不把提到口令或工具内容当成接手', async () => {
  const body = { ...base, input: [user([{ type: 'input_text', text: RESUME + '。' }])] };
  const resume = await route(ctx('fresh'), body);
  assert.match(resume.instructions, /完整读取.*关键文件/);
  assert.match(resume.instructions, /第四节第一条指令/);
  assert.ok(!wantsResume({ input: [user('首句：' + RESUME)] }, {}));
  assert.ok(!wantsResume({ input: [user('普通任务'), tool(RESUME)] }, {}));
  assert.ok(wantsResume({ input: [...body.input, tool('已读 HANDOFF.md')] }, {}));
  assert.ok(!wantsResume({ input: [...body.input, tool('已读 HANDOFF.md'), user('新任务')] }, {}));
  const next = await route(ctx('fresh'), base);
  assert.doesNotMatch(next.instructions, /完整读取/);
  assert.match(next.instructions, /Pirten 继续交互/);
  assert.deepEqual(next.input, base.input);
});

test('多请求并发不丢计数；同线程切模型、换窗口仍连续，不同调用者隔离', async () => {
  const c = ctx('sensitive-id');
  const body = { ...base, client_metadata: { 'x-codex-turn-metadata': '{"thread_id":"client-thread"}' } };
  const path = sessionPath(body, c);
  assert.equal(path, sessionPath({ ...body, model: 'pirten/other', prompt_cache_key: 'new' }, ctx('new-window')));
  assert.notEqual(path, sessionPath(body, { ...c, key: { id: 'another-key-id' } }));
  await Promise.all(Array.from({ length: 10 }, () => update(path, undefined, prev => advance(prev, body))));
  const saved = await readFile(path, 'utf8');
  assert.equal(JSON.parse(saved).round, 10);
  assert.doesNotMatch(path + saved, /client-thread|sensitive-id|改功能/);
});

test('无会话标识、计数 hook 缺失、状态损坏均不静默放行', async () => {
  assert.equal((await route(ctx(''))).status, 409);
  const noHook = ctx('bad');
  guard(base, noHook);
  assert.equal(noHook.rejected.status, 409);
  await route(ctx('bad'));
  await writeFile(sessionPath(base, noHook), '{broken');
  assert.equal((await route(ctx('bad'))).status, 409);
});

test('接管时历史已超过 80 轮，不能再向上游发送', async () => {
  const result = await route(ctx('too-late'), { ...base, input: sequence(80) });
  assert.equal(result.status, 409);
  assert.match(result.reason, /未收到/);
});

test('Codex code mode：识别真实输出数组和成功的 JSON 包装，不接受拒绝或非零退出', () => {
  const state = advance(undefined, { input: sequence(77) });
  const make = output => ({ input: [{ type: 'custom_tool_call_output', output: [
    { type: 'input_text', text: 'Script completed\nOutput:\n' }, { type: 'input_text', text: output },
  ] }] });
  const output = 'PIRTEN_HANDOFF_OK:' + state.nonce + '\r\n';
  assert.equal(advance(state, make(output)).phase, 'sealed');
  assert.equal(advance(state, make(JSON.stringify({ output, exit_code: 0 }))).phase, 'sealed');
  assert.equal(advance(state, make(JSON.stringify({ output, exit_code: 1 }))).phase, 'writing');
  assert.equal(advance(state, make('Rejected("approval request failed")')).phase, 'writing');
});

const doc = SECTIONS.map((name, i) => '## ' + name + '\n' + ['修复计算，测试全过', 'src/calc.js: sum() 修复负数', 'node --test 通过', '1. 验证零值', '不要重改界面'][i]).join('\n\n');
test('交接文档只有五个非空标题，下一步 1～3 条；不合格时原文件不动', async () => {
  await writeDocument(tmp, doc);
  const path = join(tmp, 'HANDOFF.md');
  assert.equal(await readFile(path, 'utf8'), doc + '\n');
  await assert.rejects(writeDocument(tmp, doc.replace('node --test 通过', '')), /已运行验证/);
  assert.throws(() => validateDocument(doc.replace('1. ', '')), /第四节/);
  assert.throws(() => validateDocument(doc.replace('1. 验证零值', '1. A\n2. B\n3. C\n4. D')), /第四节/);
  assert.throws(() => validateDocument(doc + '\n## 其他\n不应出现'), /五个/);
  assert.equal(await readFile(path, 'utf8'), doc + '\n');
  await writeDocument(tmp, doc.replace('零值', '负数'));
  assert.match(await readFile(path, 'utf8'), /验证负数/);
  assert.deepEqual((await readdir(tmp)).filter(f => f.startsWith('.HANDOFF.')), []);
});

test('远程压缩摘要请求在本地 409 拦截，不发送到 pirten', async () => {
  const c = ctx('compact');
  const result = await route(c, { ...base, instructions: 'Summarize the conversation so far for compaction' });
  assert.equal(result.status, 409);
  assert.match(result.reason, /历史折叠、归档和压缩/);
});

test('配置 compactModel 后压缩摘要改写到备用供应商，归档块仍拦截', async () => {
  const c = { ...ctx('reroute'), options: { compactModel: 'qingxiang/gpt-6.1-sol' } };
  const routed = await route(c, { ...base, instructions: 'Summarize the conversation so far for compaction' });
  assert.equal(routed.model, 'qingxiang/gpt-6.1-sol');
  assert.equal(routed.client_metadata?.[MARKER], undefined);
  const blocked = await route({ ...ctx('reroute'), options: { compactModel: 'qingxiang/gpt-6.1-sol' } },
    { ...base, input: [user('[TAAF_FREEZE_V2] 归档内容')] });
  assert.equal(blocked.status, 409);
});

test('上游计费/额度致命错误预设交接，非致命取消不触发', async () => {
  const c = ctx('fatal');
  await route(c);
  await onResponse({ error: { message: 'pirten-需要质量: Billing service temporarily unavailable' } },
    { ...c, success: false });
  const forced = await route(ctx('fatal'));
  assert.match(forced.instructions, /上次请求被上游拒绝/);
  assert.equal(forced.instructions.includes('Pirten 继续交互'), false);

  const c2 = ctx('cancel');
  await route(c2);
  await onResponse({ error: { message: 'the agent canceled the request' } }, { ...c2, success: false });
  assert.doesNotMatch((await route(ctx('cancel'))).instructions ?? '', /Pirten 强制交接/);
});
