import { MARKER, NOTICE, matches, targetsPirten } from './protocol.mjs';
import { isCompactRequest, preflight } from './preflight.mjs';
import { applyPirtenRulesDetailed } from './rules.mjs';

export function onRequest(body, ctx) {
  const raw = body?.client_metadata?.[MARKER];
  const active = matches(body, ctx);
  if (!active && !targetsPirten(body, ctx) && raw === undefined) return;
  let plan;
  try { plan = JSON.parse(raw); } catch { /* Unavailable hook: stop below. */ }
  if (body.client_metadata) {
    delete body.client_metadata[MARKER];
    if (plan?.addedMetadata && !Object.keys(body.client_metadata).length) delete body.client_metadata;
  }
  if (!targetsPirten(body, ctx)) return body;
  const blocked = active ? plan?.action : preflight(body, ctx);
  if (blocked === 'private') return ctx.reject(403, 'Pirten 本地拦截：检测到疑似内网地址、私有仓库或企业保密标记。请仅使用个人开源或练习项目，企业资料请使用获准的环境。');
  if (blocked === 'folded') {
    const alt = ctx.options?.compactModel;
    if (isCompactRequest(body, ctx) && typeof alt === 'string' && /^[a-z0-9._-]+\/.+/.test(alt)) {
      return { ...body, model: alt };
    }
    return ctx.reject(409, 'Pirten 本地拦截：请关闭历史折叠、归档和压缩，保留原始对话；长任务请通过 HANDOFF.md 新开会话。');
  }
  if (!active) return;
  switch (plan?.action) {
    case 'pass': return body;
    case 'interact': case 'write': case 'resume': case 'confirm':
      ctx.state.handoff = plan;
      return body;
    case 'stop': return ctx.reject(409, NOTICE);
    case 'failed': return ctx.reject(409, '未收到本次 HANDOFF.md 写入成功回执，旧会话已停止。请先人工核对或补写项目根目录的五节交接文档，再开新会话。');
    case 'unbound': return ctx.reject(409, 'Pirten 交接需要稳定的会话标识。请使用带 thread_id、session-id 或 prompt_cache_key 的 Codex 会话。');
    default: return ctx.reject(409, 'Pirten 交接计数不可用，请检查插件是否完整加载及 pirten-handoff 目录读写权限和锁文件。');
  }
}

// Only the actual Pirten attempt receives instructions. Fallback providers
// must not see the local writer command. Leave the native input graph intact.
export function onProvider(body, ctx) {
  if (ctx.provider?.id !== 'pirten' || ctx.protocol !== 'responses') return;
  const plan = ctx.state?.handoff;
  const { body: ruled } = applyPirtenRulesDetailed(body);
  if (!plan) return ruled === body ? undefined : ruled;
  const instructions = [ruled.instructions, plan.instructions].filter(Boolean).join('\n\n');
  // Codex can declare tools in input[].additional_tools instead of body.tools.
  if (plan.action === 'confirm') return { ...ruled, instructions, tool_choice: 'none' };
  return { ...ruled, instructions };
}
