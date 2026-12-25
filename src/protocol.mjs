// Shared by Magpie's Bun hook and its per-request JS middleware (no Node imports).
export const MARKER = 'x-magpie-pirten-handoff';
export const RESUME = '阅读 HANDOFF.md 继续执行';
export const NOTICE = '当前会话已接近 80 轮安全交接点，我已把完整进度、文件清单与下一步指令写入 `HANDOFF.md`。请新开一个会话，首句直接发送：`阅读 HANDOFF.md 继续执行`，即可无缝续接。';

export const SECTIONS = [
  '当前总目标与验收标准',
  '已完成改动清单',
  '已运行验证与真实结果',
  '未完成事项与下一步第一条指令',
  '关键约束与已排雷结论',
];

export function metadata(body) {
  const info = body.client_metadata?.['x-codex-turn-metadata'];
  if (typeof info !== 'string') return info || {};
  try { return JSON.parse(info) || {}; } catch { return {}; }
}

export function targetsPirten(body, ctx) {
  const name = ctx.model || body?.model;
  return !!body && ctx.options?.enabled !== false && typeof name === 'string' && /^pirten\/.+/.test(name);
}

export function matches(body, ctx) {
  if (!targetsPirten(body, ctx) || ctx.protocol !== 'responses') return false;
  if (ctx.path && !/\/responses\/?$/.test(ctx.path.split('?')[0])) return false;
  return body.generate !== false && metadata(body).request_kind !== 'compaction' &&
    !(Array.isArray(body.input) && body.input.some(item => item?.type === 'compaction_trigger'));
}
