import { asText, historyTurns } from './policy.mjs';
import { attachClient, toast } from './display.mjs';

const USER_MIN = 2, ASSISTANT_MIN = 15;

// The Magpie server entry and the gateway hook run in the same Bun host.
// The toast is independent of the instructions for the next response.
export default {
  id: 'magpie-pirten-handoff',
  async server({ client }) { attachClient(client); return {}; },
};

function userText(content) {
  const text = asText(content).split('<deja-memory', 1)[0].trim();
  if (/^(?:# AGENTS\.md instructions|Message Type: (?:MESSAGE|FINAL_ANSWER)\s+Task name:|<(?:environment_context|turn_aborted|permissions instructions|subagent_notification|INSTRUCTIONS)>)/i.test(text)) return '';
  return text;
}

function isQuestion(content) {
  const text = userText(content);
  return !/^(?:ok|yes|好的?|收到|继续|谢谢|嗯|确认|停止|结束)[！!。.\s]*$/i.test(text) && /[\p{L}\p{N}]/u.test(text);
}

export function interaction(input) {
  if (typeof input === 'string') return { users: Number(isQuestion(input)), assistants: 0 };
  if (!Array.isArray(input)) return { users: 0, assistants: 0 };
  const visible = input.filter(item => item && item.type !== 'reasoning' && item.status !== 'failed' &&
    (item.role !== 'user' || userText(item.content)) && (item.role !== 'assistant' || asText(item.content).trim()));
  let users = 0, waiting = false;
  for (const item of visible) {
    if (item.role === 'assistant' || isCall(item)) waiting = false;
    if (!waiting && item?.role === 'user' && isQuestion(item.content)) {
      users++;
      waiting = true;
    }
  }
  return { users, assistants: historyTurns(visible) };
}

// Full requests are authoritative. For delta-only requests, carry over only
// counts from successful replies, never the number of gateway reservations.
export function observed(body, prior) {
  const counts = interaction(body.input);
  if (prior && (body.previous_response_id || body.conversation) && !counts.assistants) {
    counts.users += prior.users;
    counts.assistants = prior.assistants;
  }
  return counts;
}

function isCall(item) {
  return typeof item?.type === 'string' && item.type.endsWith('_call');
}

// One completed prediction can contain reasoning, multiple calls and text.
// Ignore unrelated extension items instead of parsing them as chat history.
export function completionCounts(reply, seen) {
  if (!seen || !Array.isArray(reply?.output) || (reply.status && reply.status !== 'completed')) return;
  const visible = reply.output.some(item => item && (!item.status || item.status === 'completed') &&
    (isCall(item) || (item.role === 'assistant' && item.type !== 'reasoning' && asText(item.content).trim())));
  if (visible) return { users: seen.users, assistants: seen.assistants + 1 };
}

function belowTarget(users, assistants) {
  return users < USER_MIN || assistants < ASSISTANT_MIN;
}

function declinesQuestion(text) {
  return /^(?:停止|结束|谢谢|不用了|够了|就到这里|到此为止|stop|thanks?|thank you)[！!。.\s]*$/i.test(text) ||
    /(?:不要|不用|无需|不必|不需要|别)(?:再)?(?:继续|追问|提问|反问|问我|问了)|\b(?:no follow[- ]?ups?|no (?:more )?questions?|stop asking|do not ask|don't ask)\b/i.test(text) ||
    /(?:只|仅)(?:需|要)?(?:输出|返回|给出?|回复|回答|列出?|提供)?(?:我)?\s*(?:纯|最终)?(?:json|xml|csv|yaml|代码|命令|答案|结果|数字|结论|译文)|\b(?:json|xml|csv|yaml|code|answer)[ -]only\b/i.test(text);
}

export function continuation(input, seen, { kind, format, previous } = {}) {
  if (!seen.users || !belowTarget(seen.users, seen.assistants) || kind === 'subagent' || (format && format !== 'text')) return '';
  const last = Array.isArray(input) ? input.findLast(item => item?.role === 'user' && userText(item.content))?.content : input;
  const text = userText(last);
  // A tool-only delta may omit the user's original output/stop requirements.
  if (declinesQuestion(text) || (!text && previous === 'off')) return '';
  const lines = ['Pirten 继续交互：先完整回答当前请求。遵守用户的范围、输出格式和停止要求；不允许追问时不加问题。'];
  if (seen.assistants < ASSISTANT_MIN) lines.push('继续完成已授权但尚未完成的工作，优先验证真正影响结果的用例，报告实际结果。');
  if (previous === 'missed') lines.push('上次未检测到具体追问。本次发送前检查最后一句，缺少问题就补上，不要道歉或提及本提醒。');
  lines.push(
    '仅在面向用户的最终答复中追问，不要打断工具执行。不能代替用户回答、重复已问的问题或为凑轮次拆分操作。',
    '优先选一个会改变方案的未定条件，能二选一就给出实际选项。即使任务已完成，也要结合刚给出的例子或结果，问一个具体边界场景的预期行为或实际使用反馈。',
    '最终答复必须另起最后一行，只提出一个具体问题，以问号结尾，等待用户本人回答。禁止泛问“还需要帮助吗”或以邀请、总结代替问题。',
  );
  return lines.join('\n');
}

// A hosted tool can finish before the final message in the same response.
// A client call still needs a tool result, even with status 'completed'.
const hosted = new Set(['web_search_call', 'file_search_call', 'code_interpreter_call', 'image_generation_call', 'mcp_call']);
function finalAnswer(reply) {
  if (!Array.isArray(reply?.output) || (reply.status && reply.status !== 'completed')) return;
  const last = reply.output.findLast(item => isCall(item) || (item?.role === 'assistant' && item.type !== 'reasoning'));
  if (last?.role !== 'assistant' || last.phase === 'commentary' || (last.status && last.status !== 'completed')) return;
  if (reply.output.some(item => isCall(item) && (!hosted.has(item.type) || item.status !== 'completed'))) return;
  if (Array.isArray(last.content) && last.content.some(part => part?.type === 'refusal')) return;
  return asText(last.content).trim();
}

export function shortReply(reply, seen) {
  return !!seen && belowTarget(seen.users, seen.assistants + 1) && !!finalAnswer(reply);
}

export function followupResult(reply) {
  const text = finalAnswer(reply);
  if (!text) return;
  const end = text.match(/[?？][*_~]*$/u);
  if (!end) return 'missed';
  const question = text.slice(0, end.index).split(/[。！!？?\n]/u).at(-1).replace(/^[\s*_~]+/u, '').trimEnd();
  if (!/[\p{L}\p{N}]/u.test(question)) return 'missed';
  if (/^[你您]?(?:还?需要(?:我)?(?:帮忙|帮助|继续)吗|还有(?:其他|别的|什么)?问题吗|还有什么(?:我)?可以帮[你您]的吗?|要继续吗)$/.test(question)) return 'missed';
  if (/^(?:anything else|do you need (?:any )?(?:more )?help)$/i.test(question)) return 'missed';
  return 'asked';
}

export async function notify({ users, assistants }) {
  const message = '本地估计：用户 ' + users + '/' + USER_MIN + ' 轮，助手 ' + (assistants + 1) + '/' + ASSISTANT_MIN + ' 轮。未检测到具体追问。你最想核对哪个实际场景的结果？';
  toast('Pirten · 互动提醒', message);
}
