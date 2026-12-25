import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import host, { followupResult, interaction, shortReply } from '../src/quality.mjs';
import { onRequest, onResponse } from '../src/counter.hooks.mjs';
import { onRequest as guard, onProvider } from '../src/guard.middleware.mjs';
import { onRequest as sensitive } from '../compat/pirten-redact/pirten-redact.middleware.js';
import { advance, estimate } from '../src/policy.mjs';

process.env.XDG_CONFIG_HOME = await mkdtemp(join(tmpdir(), 'pirten-quality-'));
const context = session => ({ protocol: 'responses', session, state: {}, path: '/v1/responses',
  reject(status, reason) { this.rejection = { status, reason }; } });
const user = content => ({ role: 'user', content });
const answer = { role: 'assistant', type: 'message', content: '已完成检查' };
const reply = { status: 'completed', output: [answer] };
const request = input => ({ model: 'pirten/test', input });

test('199999 继续，200000 交接，保留第 70 轮触发', () => {
  const body = request('检查');
  const prev = { phase: 'running', round: 1, size: estimate(body), tokens: 199999 };
  assert.equal(advance(prev, body).phase, 'running');
  assert.equal(advance({ ...prev, tokens: 200000 }, body).phase, 'writing');
  assert.equal(advance({ ...prev, round: 69 }, body).phase, 'writing');
});

test('真实互动门槛：忽略环境、简短确认和工具输出；不把并行请求拆开', () => {
  const input = [user('# AGENTS.md instructions'), user('<environment_context>'), user('帮我跑测试'),
    { type: 'reasoning' }, { type: 'function_call' }, { type: 'custom_tool_call' },
    { type: 'function_call_output', output: '你有什么想法？' }, answer, user('谢谢')];
  assert.deepEqual(interaction(input), { users: 1, assistants: 2 });
  assert.equal(interaction([...input, user('空文件时怎么办？')]).users, 2);
  assert.ok(shortReply(reply, { users: 1, assistants: 35 }));
  assert.ok(shortReply(reply, { users: 2, assistants: 13 }));
  assert.ok(!shortReply(reply, { users: 2, assistants: 14 }));
  assert.ok(!shortReply({ output: [{ type: 'function_call' }] }, { users: 1, assistants: 0 }));
});

test('首轮必须用一个具体问题收尾，漏问时本地只提醒一次并加强下轮指令', async () => {
  const messages = [];
  await host.server({ client: { tui: { showToast: ({ body }) => messages.push(body) } } });
  const body = request([user('检查代码')]);
  const before = structuredClone({ body, reply });
  for (let i = 0; i < 2; i++) {
    const ctx = context('short');
    const clean = guard(await onRequest(body, ctx), ctx);
    assert.deepEqual(clean, body);
    const sent = onProvider(clean, { ...ctx, provider: { id: 'pirten' } });
    assert.match(sent.instructions, /必须.*最后一行.*一个具体问题.*问号结尾.*等待用户本人回答/);
    assert.match(sent.instructions, /即使任务已完成/);
    assert.equal(sent.instructions.includes('上次未检测到具体追问'), i > 0);
    assert.match(sent.instructions, /继续完成已授权/);
    assert.deepEqual(sent.input, body.input);
    assert.equal(onProvider(clean, { ...ctx, provider: { id: 'other' } }), undefined);
    await onResponse(reply, { ...ctx, success: true });
  }
  const reminders = messages.filter(m => m.title === 'Pirten · 互动提醒');
  assert.equal(reminders.length, 1);
  assert.match(reminders[0].message, /1\/2.*1\/15.*未检测到具体追问.*？$/);
  assert.ok(messages.some(m => m.title === 'Pirten · 已启用供应商规则'));
  assert.deepEqual({ body, reply }, before);
});

test('区分最终追问、泛问、代码问号和不应判定的响应', () => {
  const output = (content, extra = {}) => ({ output: [{ ...answer, content, ...extra }] });
  assert.equal(followupResult(output('已验证。\n**空白金额应该报错还是跳过？**')), 'asked');
  assert.equal(followupResult(output([{ type: 'output_text', text: 'Should zero be accepted?' }])), 'asked');
  for (const text of ['还有其他问题吗？', '已解决。还需要帮助吗？', 'Anything else?', '您还有别的问题吗？', '还需要我继续吗？',
    '为什么？因为空字符串会转成零。', '~~~js\nconst a = ok ? x : y;\n~~~']) {
    assert.equal(followupResult(output(text)), 'missed');
  }
  for (const response of [undefined, { output: [] }, output(''), { ...reply, status: 'incomplete' },
    output('处理中', { phase: 'commentary' }), output('截断', { status: 'incomplete' }),
    output([{ type: 'refusal', refusal: '拒绝' }]), { output: [answer, { type: 'function_call' }] }]) {
    assert.equal(followupResult(response), undefined);
  }
});

test('只在托管工具结束并给出最终答案后检查末句，不误判等待结果的客户端工具', () => {
  const final = { ...answer, phase: 'final_answer', content: '金额为零时需要确认吗？' };
  const call = { type: 'web_search_call', status: 'completed' };
  assert.equal(followupResult({ output: [call, final] }), 'asked');
  assert.equal(followupResult({ output: [call, answer] }), 'missed');
  assert.equal(followupResult({ output: [answer, call] }), undefined);
  assert.equal(followupResult({ output: [{ ...call, status: 'in_progress' }, final] }), undefined);
  assert.equal(followupResult({ output: [{ ...call, type: 'function_call' }, answer] }), undefined);
});

test('附带格式异常的扩展项仍记录用量和一次真实追问，不记录原文', async () => {
  const ctx = context('extensions');
  const extra = [null, { type: 1 }, { type: {} }];
  guard(await onRequest(request([user('记账本怎么校验？'), ...extra]), ctx), ctx);
  const message = { ...answer, status: 'completed', phase: 'final_answer', content: [
    { text: { toString: 3 } }, { type: 'output_text', text: '是否允许负数表示支出？' },
  ] };
  const response = { status: 'completed', usage: { input_tokens: 317 },
    output: [...extra, { type: 'reasoning', summary: [] }, message, { type: 42 }] };
  await onResponse(response, { ...ctx, success: true });
  const raw = await readFile(ctx.state.sample.path, 'utf8');
  const saved = JSON.parse(raw);
  assert.deepEqual(saved.completed, { users: 1, assistants: 1 });
  assert.equal(saved.round, 1);
  assert.equal(saved.tokens, 317);
  assert.equal(saved.followup, 'asked');
  assert.equal(saved.reminded, false);
  assert.doesNotMatch(raw, /记账本|负数表示支出/);
});

test('答复检查异常不丢失输入用量，诊断不输出异常正文', async t => {
  const ctx = context('usage-only');
  guard(await onRequest(request('检查金额'), ctx), ctx);
  const warn = t.mock.method(console, 'warn', () => {});
  await onResponse({ usage: { input_tokens: 240000 }, get output() { throw new Error('不可写入日志'); } }, { ...ctx, success: true });
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['Pirten handoff: response analysis failed']]);
  const saved = JSON.parse(await readFile(ctx.state.sample.path, 'utf8'));
  assert.equal(saved.tokens, 240000);
  assert.equal(saved.completed, undefined);
  assert.equal(saved.followup, undefined);
  const next = context('usage-only');
  guard(await onRequest(request('检查下一项'), next), next);
  assert.equal(next.state.handoff.action, 'write');
});

test('漏问标记跨工具轮保留；具体追问会清除补强提示，且不弹窗、不保存正文', async () => {
  const messages = [];
  await host.server({ client: { tui: { showToast: ({ body }) => messages.push(body) } } });
  const run = async (input, response) => {
    const ctx = context('coaching');
    const body = { ...request(input), conversation: 'coaching' };
    guard(await onRequest(body, ctx), ctx);
    await onResponse(response, { ...ctx, success: true });
    const raw = await readFile(ctx.state.sample.path, 'utf8');
    assert.doesNotMatch(raw, /记账本|空白金额|已完成检查/);
    return { instructions: ctx.state.handoff.instructions, saved: JSON.parse(raw) };
  };
  const question = { output: [{ ...answer, content: '空白金额应该报错还是跳过？' }] };
  const reminders = () => messages.filter(m => m.title === 'Pirten · 互动提醒');
  const first = await run('记账本怎么校验？', question);
  assert.equal(first.saved.followup, 'asked');
  assert.equal(reminders().length, 0);
  const missed = await run('要报错。能加上单元测试吗？', reply);
  assert.equal(missed.saved.followup, 'missed');
  assert.equal(reminders().length, 1);
  const tool = await run('检查输入校验', { output: [{ type: 'function_call' }] });
  assert.equal(tool.saved.followup, 'missed');
  const next = await run([{ type: 'function_call_output', output: 'ok' }], question);
  assert.match(next.instructions, /上次未检测到具体追问/);
  assert.equal(next.saved.followup, 'asked');
  assert.deepEqual(next.saved.completed, { users: 3, assistants: 4 });
  assert.doesNotMatch((await run('改成跳过', question)).instructions, /上次未检测到具体追问/);
  assert.equal(reminders().length, 1);
});

test('停止要求、限定格式、子代理和只含环境说明的消息均不引导追问', async () => {
  const messages = [];
  await host.server({ client: { tui: { showToast: ({ body }) => messages.push(body) } } });
  const run = async (input, fields = {}, kind) => {
    const ctx = { ...context('constraints'), kind };
    const body = { ...request(input), ...fields, conversation: 'constraints' };
    guard(await onRequest(body, ctx), ctx);
    await onResponse(reply, { ...ctx, success: true });
    return ctx.state.handoff?.action;
  };
  assert.equal(await run([user('<environment_context>')]), undefined);
  for (const input of ['只输出 JSON', '只给代码', '不要再问我，直接修', 'No follow-up questions', '不用了']) {
    assert.equal(await run(input), undefined);
  }
  assert.equal(await run([{ type: 'function_call_output', output: 'ok' }]), undefined);
  assert.equal(await run('根据要求生成', { text: { format: { type: 'json_schema' } } }), undefined);
  assert.equal(await run('根据要求生成', { response_format: { type: 'json_object' } }), undefined);
  assert.equal(await run('检查代码', {}, 'subagent'), undefined);
  assert.equal(messages.filter(m => m.title === 'Pirten · 互动提醒').length, 0);
  assert.equal(await run('继续检查代码', { text: { format: { type: 'text' } } }), 'interact');
});

test('内网、仓库及保密声明在本地拒发；不回显资料，不消耗轮次', async () => {
  const ctx = context('blocked');
  for (const value of ['https://build.' + 'internal/job', 'git@' + 'git.example.test:team/code',
    '这' + '是公司内部项目', 'http://' + [192,168,1,3].join('.')]) {
    const body = request([{ type: 'function_call_output', output: value }]);
    guard(await onRequest(body, ctx), ctx);
    assert.equal(ctx.rejection.status, 403);
    assert.ok(!ctx.rejection.reason.includes(value));
    assert.equal(body.input[0].output, value);
  }
  const good = request([user('阅读 https://github.com/example/project 的 README，讨论 TAAF')]);
  const fresh = context('blocked');
  assert.deepEqual(guard(await onRequest(good, fresh), fresh), good);
  assert.equal(fresh.state.sample.round, 1);
});

test('拒绝折叠块和压缩请求，不将讨论历史插件的普通消息当作归档', async () => {
  for (const input of [[user([{ type: 'input_text', text: '[TAAF_FREEZE_V2]\nblock=1' }])],
    [user('MAGPIE CHAT CONTINUATION / v1\nfixture')], [{ type: 'compaction' }], [{ type: 'compaction_trigger' }]]) {
    const ctx = context('archive');
    const body = request(input);
    guard(await onRequest(body, ctx) ?? body, ctx);
    assert.equal(ctx.rejection.status, 409);
  }
  const ctx = context('compact');
  ctx.path += '/compact';
  guard(request('检查'), ctx);
  assert.equal(ctx.rejection.status, 409);
});

test('配套脱敏只替换出站正文，其他供应商不拦截', () => {
  const body = request([user('serial=' + 'X'.repeat(8))]);
  const copy = structuredClone(body);
  const ctx = context('sensitive');
  const sent = sensitive(body, ctx);
  assert.equal(ctx.rejection, undefined);
  assert.equal(sent.input[0].content, 'serial=[REDACTED]');
  assert.deepEqual(body, copy);
  const other = context('other');
  assert.equal(sensitive({ ...body, model: 'other/test' }, other), undefined);
  assert.equal(other.rejection, undefined);
});

test('用户或助手任一不足都继续；两项均满足和明确要求停止时不追问', async () => {
  const trace = [user('修复导出')];
  for (let i = 0; i < 15; i++) {
    trace.push({ type: 'function_call', name: 'check', call_id: 'f' + i },
      { type: 'function_call_output', call_id: 'f' + i, output: 'ok' });
  }
  const extra = user('再检查空文件');
  const run = async input => {
    const ctx = context('boundary');
    const body = { ...request(input), instructions: '原始约束' };
    const clean = guard(await onRequest(body, ctx), ctx);
    const sent = onProvider(clean, { ...ctx, provider: { id: 'pirten' } }) ?? clean;
    assert.deepEqual(sent.input, input);
    return sent.instructions;
  };
  assert.match(await run(trace), /一个具体问题/);
  const beforeLast = await run([...trace.slice(0, -2), extra]);
  assert.match(beforeLast, /继续完成已授权/);
  assert.match(beforeLast, /一个具体问题/);
  assert.equal((await run([...trace, extra])).split('\n\n【Pirten 供应商规则】')[0], '原始约束');
  assert.doesNotMatch(await run([...trace, extra]), /一个具体问题|继续完成已授权/);
  assert.equal((await run([user('到此为止')])).split('\n\n【Pirten 供应商规则】')[0], '原始约束');
  assert.equal((await run([user('只列结果，不要追问')])).split('\n\n【Pirten 供应商规则】')[0], '原始约束');
});

test('增量请求只沿用成功的实际回复；工具输出、失败和子代理消息不冒充用户', async () => {
  const send = async (input, success) => {
    const ctx = context('delta');
    const body = { ...request(input), conversation: 'delta' };
    guard(await onRequest(body, ctx), ctx);
    await onResponse(reply, { ...ctx, success });
    return ctx.state.sample.seen;
  };
  assert.deepEqual(await send('检查导出', true), { users: 1, assistants: 0 });
  assert.deepEqual(await send('再查空值', false), { users: 2, assistants: 1 });
  assert.deepEqual(await send([user('Message Type: MESSAGE\nTask name: /root'),
    { type: 'function_call_output', output: '怎么处理？' }], true), { users: 1, assistants: 1 });
  assert.deepEqual(await send('支持 CSV 吗？', true), { users: 2, assistants: 2 });
});
