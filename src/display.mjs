// 本地可见输出：写入 Magpie 日志并弹出 Toast。显示失败绝不能影响请求。
// Magpie 分别打包 server / hook / middleware，模块级变量不共享；
// client 和去重集合挂在同一 Bun host 的 globalThis 上。
const STATE = Symbol.for('magpie.pirten-handoff.display');

function state() {
  if (!globalThis[STATE]) globalThis[STATE] = { client: undefined, shown: new Set() };
  return globalThis[STATE];
}

export function attachClient(value) {
  state().client = value;
}

function clean(text, max) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function log(level, message) {
  try {
    const result = state().client?.app?.log?.({ body: { service: 'pirten-handoff', level, message: clean(message, 600) } });
    result?.catch?.(() => {});
  } catch { /* ignore */ }
}

export function toast(title, message, variant = 'info') {
  try {
    const result = state().client?.tui?.showToast?.({ body: { title, message: clean(message, 300), variant } });
    result?.catch?.(() => {});
  } catch { /* ignore */ }
}

export function toastOnce(key, title, message, variant = 'info') {
  if (!key) return toast(title, message, variant);
  const shown = state().shown;
  if (shown.has(key)) return;
  shown.add(key);
  if (shown.size > 500) shown.clear();
  toast(title, message, variant);
}

export function resetDisplayForTests() {
  delete globalThis[STATE];
}
