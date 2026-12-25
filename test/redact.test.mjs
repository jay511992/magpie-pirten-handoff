import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequest } from '../compat/pirten-redact/pirten-redact.middleware.js';

const fake = 'X'.repeat(20);
const serial = 'serial=' + fake;
const mask = '[REDACTED]';
const target = { model: 'pirten/test' };
const ctx = { reject: () => assert.fail('Expected text redaction, got a rejection') };

test('仅在 Pirten 出站副本遮住敏感值，保留正文、标点及本地消息', () => {
  const body = { ...target, input: '保留 ' + serial + '，密钥："' + fake + '"。',
    instructions: 'Bearer ' + fake + ' / Bearer ' + fake };
  const sent = onRequest(Object.freeze(body), ctx);
  assert.equal(sent.input, '保留 serial=[REDACTED]，密钥："[REDACTED]"。');
  assert.equal(sent.instructions, 'Bearer [REDACTED] / Bearer [REDACTED]');
  assert.ok(body.input.includes(fake));
  assert.equal(onRequest(sent, ctx), undefined);
  assert.equal(onRequest({ ...body, model: 'pirten-2/test' }, ctx), undefined);
  assert.equal(onRequest(body, { ...ctx, provider: { id: 'other' } }), undefined);
  assert.equal(onRequest({ ...target, input: '2026-12-25-01' }, ctx), undefined);
});

test('Responses 保留图文顺序、工具调用链和原始附件，替换参数和结果文本', () => {
  const image = { type: 'input_image', image_url: 'data:image/png;base64,AAAA' };
  const body = { ...target, stream: true, prompt_cache_key: 'thread1', input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: serial }, image] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ghp_' + fake }] },
    { type: 'function_call', name: 'run', id: 'fc', call_id: 'a', arguments: JSON.stringify({ password: fake, cmd: serial, count: 2 }) },
    { type: 'function_call_output', call_id: 'a', output: serial },
    { type: 'custom_tool_call', call_id: 'b', input: 'api_key=' + fake },
    { type: 'custom_tool_call_output', call_id: 'b', output: [image, { type: 'input_text', text: serial }] },
  ] };
  const original = structuredClone(body);
  const sent = onRequest(body, ctx);
  assert.deepEqual(body, original);
  assert.equal(sent.input[0].content[1], image);
  assert.equal(sent.input[5].output[0], image);
  assert.equal(sent.input[1].content[0].text, mask);
  assert.deepEqual(JSON.parse(sent.input[2].arguments), { password: mask, cmd: 'serial=' + mask, count: 2 });
  assert.deepEqual(sent.input.map(x => [x.type, x.call_id, x.id]), body.input.map(x => [x.type, x.call_id, x.id]));
  assert.equal(sent.stream, true);
  assert.equal(sent.prompt_cache_key, body.prompt_cache_key);
  assert.ok(!JSON.stringify(sent).includes(fake));
});

test('Chat 文本与函数参数可安全替换，保留调用标识', () => {
  const messages = [
    { role: 'system', content: 'sk-' + fake },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'test', arguments: JSON.stringify({ text: serial }) } }] },
    { role: 'tool', tool_call_id: 'call_a', content: 'AAAA-BBBB-CCCC-DDDD' },
  ];
  const sent = onRequest({ ...target, messages }, ctx);
  assert.equal(sent.messages[0].content, mask);
  assert.equal(sent.messages[2].content, mask);
  assert.equal(sent.messages[2].tool_call_id, 'call_a');
  assert.equal(JSON.parse(sent.messages[1].tool_calls[0].function.arguments).text, 'serial=' + mask);
});

test('结构化工具参数保留普通值，按字段遮住密钥', () => {
  const call = { type: 'tool_use', id: 'a', name: 'run', input: { password: fake, file: 'source.txt' } };
  const body = { ...target, messages: [{ role: 'assistant', content: [call] }] };
  const sent = onRequest(body, ctx);
  assert.deepEqual(sent.messages[0].content[0].input, { password: mask, file: 'source.txt' });
  assert.equal(call.input.password, fake);
});

test('标识、附件、非正文或无效 JSON 参数含敏感内容时，整条本地拦截，不回显', () => {
  for (const fields of [
    { prompt_cache_key: 'sk-' + fake },
    { input: [{ type: 'function_call_output', call_id: serial, output: serial }] },
    { input: [{ type: 'function_call', arguments: '{' + serial }] },
    { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.test/?' + serial }] }] },
    { metadata: { custom: serial } },
  ]) {
    const rejected = [];
    const body = { ...target, ...fields };
    const original = structuredClone(body);
    onRequest(body, { reject: (status, message) => rejected.push({ status, message }) });
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].status, 403);
    assert.ok(!rejected[0].message.includes(fake));
    assert.deepEqual(body, original);
  }
});
