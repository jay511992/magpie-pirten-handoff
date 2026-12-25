import assert from 'node:assert/strict';
import test from 'node:test';
import { applyPirtenRules, PIRTEEN_RULES, RULE_HEADER } from '../src/rules.mjs';
import { onProvider } from '../src/guard.middleware.mjs';

const base = { model: 'pirten/gpt-6.3-astra', instructions: '原有约束', input: [{ role: 'user', content: '改功能' }] };

test('pirten 请求追加三条供应商规则且不重复', () => {
  const once = applyPirtenRules(base);
  assert.ok(once.instructions.startsWith('原有约束\n\n' + RULE_HEADER));
  assert.match(once.instructions, /不要创建、调用或恢复任何子代理/);
  assert.match(once.instructions, /不要直接接收或发送图片/);
  assert.match(once.instructions, /尽量多使用可用工具/);
  const twice = applyPirtenRules(once);
  assert.equal(twice.instructions.split(RULE_HEADER).length, 2);
  assert.equal(twice.instructions, once.instructions);
  assert.equal(PIRTEEN_RULES.includes('Pirten 强制交接'), false);
});

test('移除多代理工具，保留普通工具', () => {
  const body = {
    ...base,
    tools: [
      { type: 'function', name: 'exec' },
      { type: 'function', name: 'spawn_agent' },
      { type: 'function', name: 'wait' },
      { type: 'function', name: 'close_agent' },
      { type: 'function', name: 'multi_agent_v1__send_input' },
      { type: 'function', name: 'view_image' },
    ],
    input: [{
      role: 'developer', type: 'additional_tools',
      tools: [{ type: 'function', name: 'exec' }, { type: 'function', name: 'spawn_agent' }],
    }],
  };
  const next = applyPirtenRules(body);
  assert.deepEqual(next.tools.map(t => t.name), ['exec']);
  assert.deepEqual(next.input[0].tools.map(t => t.name), ['exec']);
  assert.deepEqual(body.tools.map(t => t.name), ['exec', 'spawn_agent', 'wait', 'close_agent', 'multi_agent_v1__send_input', 'view_image']);
});

test('图片块替换为路径文本，不发送图片数据', () => {
  const body = {
    ...base,
    input: [
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
      { type: 'function_call', name: 'view_image', arguments: '{"path":"E:/shots/dialog.png"}', call_id: 'call_img' },
      { type: 'function_call_output', call_id: 'call_img', output: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB' }] },
      { type: 'custom_tool_call', name: 'exec', input: 'await tools.view_image({path:"E:/shots/code.png"})', call_id: 'call_code' },
      { type: 'custom_tool_call_output', call_id: 'call_code', output: [{ type: 'input_image', image_url: 'data:image/png;base64,CCCC' }] },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,DDDD' } }] },
    ],
  };
  const next = applyPirtenRules(body);
  const serialized = JSON.stringify(next);
  assert.equal(serialized.includes('data:image'), false);
  assert.equal(serialized.includes('input_image'), false);
  assert.match(next.input[0].content[0].text, /请提供本地图片路径/);
  assert.match(next.input[2].output[0].text, /E:\/shots\/dialog\.png/);
  assert.match(next.input[4].output[0].text, /E:\/shots\/code\.png/);
  assert.match(next.input[5].content[0].text, /请提供本地图片路径/);
  assert.equal(body.input[2].output[0].type, 'input_image');
});

test('onProvider 只对 pirten 的 Responses 请求应用规则', () => {
  const ctx = { protocol: 'responses', state: {}, provider: { id: 'pirten' } };
  const sent = onProvider(base, ctx);
  assert.ok(sent.instructions.includes(RULE_HEADER));
  assert.equal(onProvider(base, { ...ctx, provider: { id: 'xingchi' } }), undefined);
  assert.equal(onProvider(base, { ...ctx, protocol: 'chat' }), undefined);
  assert.equal(onProvider(base, { ...ctx, provider: undefined }), undefined);
});
