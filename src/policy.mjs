import { randomBytes } from 'node:crypto';
import { metadata } from './protocol.mjs';

// 70 / 200K leaves 10 calls (or 40K input) before the 80-call safety ceiling
// for writing HANDOFF.md, so an upstream 503 near the old limit cannot kill the
// session before the handoff document is written.
export const START = 70, STOP = 80, INPUT_LIMIT = 200_000;

// TAAF model_turns: reasoning, assistant text and parallel calls from one
// prediction stay together until a user message or a tool result intervenes.
export function historyTurns(input) {
  let total = 0, inside = false;
  if (!Array.isArray(input)) return 0;
  for (const item of input) {
    const type = typeof item?.type === 'string' ? item.type : '';
    if (item?.role === 'user' || type.endsWith('_output')) inside = false;
    else if (item?.role === 'assistant' || type === 'reasoning' || type.endsWith('_call')) {
      if (!inside) total++;
      inside = true;
    }
  }
  return total;
}

// Estimate a single context, not the sum billed over all requests. The first
// actual input_tokens sample calibrates subsequent estimates for this thread.
export function estimate(body) {
  let images = 0;
  const text = JSON.stringify(body, (key, value) => {
    if (key === 'encrypted_content' || key === 'client_metadata') return undefined;
    if (value?.type === 'input_image') { images++; return null; }
    return value;
  });
  return Math.ceil(Buffer.byteLength(text) / 3) + images * 1600;
}

export function threadId(body, ctx) {
  return [metadata(body).thread_id, body.client_metadata?.thread_id, ctx.session,
    body.prompt_cache_key, body.conversation?.id, body.conversation]
    .find(id => typeof id === 'string' && id.trim());
}

// Upstream refusals that leave a Codex session unusable (billing, quota,
// compaction). Mark the thread so its next request writes HANDOFF.md first.
const FATAL = /(?:Billing service temporarily unavailable|No active subscription|Quota exceeded|usage_limit_exceeded|insufficient_quota|本站不支持上下文压缩)/i;
export function fatalUpstream(reply) {
  return FATAL.test(typeof reply === 'string' ? reply : JSON.stringify(reply ?? ''));
}

export function asText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map(part => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').join('\n');
}

export function wantsResume(body, ctx) {
  // Reading the document and inspecting the referenced files span multiple
  // tool calls. Keep the rule in force until the user's next instruction.
  const last = Array.isArray(body.input) ? body.input.findLast(item => item?.role === 'user') : null;
  const text = asText(last?.content ?? body.input) || ctx.query || '';
  return /^\s*阅读\s+HANDOFF\.md\s+继续执行[。.!！]?\s*$/iu.test(text);
}

function hasReceipt(input, nonce) {
  if (!Array.isArray(input)) return false;
  const expected = 'PIRTEN_HANDOFF_OK:' + nonce;
  return input.some(item => {
    if (!['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'].includes(item?.type)) return false;
    const result = asText(item.output);
    if (!result.includes(expected)) return false;
    // Codex code mode can print either the stdout or an exec_command result.
    return result.split(/\r?\n/).some(line => {
      if (line.trim() === expected) return true;
      if (!line.includes(expected) || !line.trimStart().startsWith('{')) return false;
      try {
        const parsed = JSON.parse(line);
        return parsed.exit_code === 0 && parsed.output?.trim() === expected;
      } catch { return false; }
    });
  });
}

// Persist the reservation before forwarding. A failed request costs a slot;
// a single gateway retry or several parallel tools do not reserve more slots.
export function advance(prev, body) {
  if (prev?.phase === 'sealed' || prev?.phase === 'failed') return prev;
  const round = Math.max((prev?.round || 0) + 1, historyTurns(body.input) + 1);
  if (prev?.phase === 'writing') {
    if (hasReceipt(body.input, prev.nonce)) return { round, phase: 'sealed', nonce: prev.nonce };
    if (round >= prev.deadline) return { round, phase: 'failed' };
    return { ...prev, round };
  }
  if (round > STOP) return { round, phase: 'failed' };
  const size = estimate(body);
  const incremental = !!(body.previous_response_id || body.conversation);
  const tokens = prev?.tokens == null ? size : prev.tokens + (incremental ? size : Math.max(0, size - prev.size));
  if (round >= START || tokens >= INPUT_LIMIT || prev?.forceHandoff) {
    return { round, phase: 'writing', tokens, nonce: randomBytes(12).toString('hex'),
      deadline: Math.min(STOP, round + 2), forceHandoff: prev?.forceHandoff === true };
  }
  return { round, phase: 'running', size, tokens, reminded: prev?.reminded === true,
    completed: prev?.completed, followup: prev?.followup };
}
