import { MARKER, matches } from './protocol.mjs';
import { advance, fatalUpstream, STOP, threadId, wantsResume } from './policy.mjs';
import { sessionPath, update } from './store.mjs';
import { completionCounts, continuation, followupResult, notify, observed, shortReply } from './quality.mjs';
import { isCompactRequest, preflight } from './preflight.mjs';
import { confirmInstructions, resumeInstructions, writingInstructions } from './instructions.mjs';
import { launchNextSession } from './next-session.mjs';
import { log, toast, toastOnce } from './display.mjs';
import { applyPirtenRulesDetailed } from './rules.mjs';

function planFor(state, changed, body, ctx) {
  switch (state.phase) {
    case 'writing': return { action: 'write', instructions: writingInstructions(state) };
    case 'sealed': return changed && state.round <= STOP
      ? { action: 'confirm', instructions: confirmInstructions }
      : { action: 'stop', nonce: state.nonce };
    case 'failed': return { action: 'failed' };
    case 'running': {
      const guidance = continuation(body.input, ctx.state.sample.seen, {
        kind: ctx.kind, format: body.text?.format?.type ?? body.response_format?.type, previous: state.followup,
      });
      ctx.state.sample.guided = !!guidance;
      if (wantsResume(body, ctx)) return { action: 'resume', instructions: [resumeInstructions, guidance].filter(Boolean).join('\n') };
      return guidance ? { action: 'interact', instructions: guidance } : { action: 'pass' };
    }
  }
}

function reportRules(report, sid) {
  const parts = [];
  if (report.rulesAdded) parts.push('追加供应商规则(禁子代理/图片改路径/多用工具)');
  if (report.toolsRemoved.length) parts.push('移除工具[' + report.toolsRemoved.join(',') + ']');
  if (report.imagesReplaced) parts.push('图片转为路径文本 ' + report.imagesReplaced + ' 张' + (report.imagePaths.length ? '[' + report.imagePaths.join(', ') + ']' : ''));
  log('info', '发送前改写：' + parts.join('；'));
  const toolNote = report.toolsRemoved.length ? '；移除 ' + report.toolsRemoved.length + ' 个工具（' + report.toolsRemoved.slice(0, 6).join('、') + (report.toolsRemoved.length > 6 ? ' 等' : '') + '）' : '';
  toastOnce('rules:' + sid, 'Pirten · 已启用供应商规则', '已追加三条规则：禁子代理、图片不直发、多用工具' + toolNote + '。');
  if (report.imagesReplaced) {
    const pathNote = report.imagePaths.length ? '：' + report.imagePaths.slice(0, 3).join('、') : '（未找到本地路径，已提示模型向用户询问）';
    toastOnce('images:' + sid, 'Pirten · 图片已转为路径', '已把 ' + report.imagesReplaced + ' 张图片替换为路径文本' + pathNote + '。');
  }
}

export async function onRequest(body, ctx) {
  if (!matches(body, ctx)) return;
  const path = sessionPath(body, ctx);
  const sid = path || threadId(body, ctx) || ctx.session || 'pirten-unknown';
  let plan, state, before, blocked;
  try {
    blocked = preflight(body, ctx);
    if (blocked) {
      plan = { action: blocked };
    } else if (!path) {
      plan = { action: 'unbound' };
    } else {
      let changed;
      state = await update(path, ctx.signal, prev => {
        before = prev;
        const next = advance(prev, body);
        changed = prev !== next;
        return next;
      });
      if (state.phase === 'running') ctx.state.sample = { path, round: state.round, seen: observed(body, state.completed) };
      plan = planFor(state, changed, body, ctx);
    }
  } catch (err) {
    ctx.report?.('invalid');
    const detail = ['EPERM', 'EBUSY', 'EACCES', 'EEXIST', 'ENOENT', 'ENOSPC', 'ABORT_ERR'].includes(err?.code)
      ? err.code : String(err?.message || err).slice(0, 160);
    console.warn('Pirten handoff: counter failed: ' + detail);
    log('warn', '交接计数失败：' + detail);
    toastOnce('error:' + sid, 'Pirten · 插件异常', 'Pirten 交接计数不可用，已本地拦截：' + detail, 'error');
    plan = { action: 'error' };
  }
  if (plan.action === 'private') {
    log('warn', '本地拦截：检测到疑似内网地址、私有仓库或保密标记');
    toastOnce('private:' + sid, 'Pirten · 本地拦截', '检测到疑似内网地址、私有仓库或企业保密标记，本次请求未发送给 Pirten。', 'warning');
  } else if (plan.action === 'folded') {
    const alt = ctx.options?.compactModel;
    if (isCompactRequest(body, ctx) && typeof alt === 'string' && /^[a-z0-9._-]+\/.+/.test(alt)) {
      log('info', '压缩摘要请求改写到备用模型 ' + alt + '（不发给 pirten）');
      toastOnce('compact:' + sid, 'Pirten · 压缩改写', '检测到压缩摘要请求，已改发给 ' + alt + '，不发给 Pirten。');
    } else {
      log('warn', '本地拦截：拒绝压缩/归档请求');
      toastOnce('folded:' + sid, 'Pirten · 本地拦截', '检测到历史折叠/压缩/归档，已本地拦截；长任务请通过 HANDOFF.md 开新会话。', 'warning');
    }
  } else if (plan.action === 'unbound') {
    log('warn', '本地拒绝：会话缺少稳定标识');
    toastOnce('unbound:' + sid, 'Pirten · 需要会话标识', '当前请求缺少稳定 thread_id/session-id，交接计数不可用，已本地拦截。', 'warning');
  } else if (['pass', 'interact', 'write', 'resume', 'confirm'].includes(plan.action)) {
    const { report } = applyPirtenRulesDetailed(body);
    if (report.changed) reportRules(report, sid);
  }
  if (state) {
    if (state.phase === 'writing' && before?.phase !== 'writing') {
      const why = state.forceHandoff ? '上次请求被上游拒绝（计费/额度/压缩），强制先交接'
        : '达到交接阈值（第 ' + state.round + ' 次请求，约 ' + state.tokens + ' tokens）';
      log('info', '触发交接：' + why + '，要求写入 HANDOFF.md');
      toast('Pirten · 开始交接', why + '；本轮要求把进度写入项目根目录 HANDOFF.md。');
    }
    if (state.phase === 'failed' && before?.phase !== 'failed') {
      log('warn', '交接失败：未收到 HANDOFF.md 写入成功回执');
      toast('Pirten · 交接失败', '未收到 HANDOFF.md 写入回执，旧会话已停止；请人工核对或补写交接文档。', 'warning');
    }
    if (plan.action === 'resume') {
      log('info', '接手新会话：已识别「阅读 HANDOFF.md 继续执行」，将先读交接文档');
      toastOnce('resume:' + path, 'Pirten · 接手会话', '已转接 HANDOFF.md：要求先完整读取交接文档和关键文件，再从第四节第一步继续。');
    }
  }
  if (plan.action === 'stop') {
    let launched = false;
    try { launched = launchNextSession({ nonce: plan.nonce, model: body.model, options: ctx.options }); }
    catch {
      console.warn('Pirten handoff: auto new session error');
      log('warn', '自动新开会话失败：调用 Orca 时报错');
    }
    log(launched ? 'info' : 'warn', launched ? '已自动新开 Codex 会话（沿用原 pirten 模型，首句：阅读 HANDOFF.md 继续执行）'
      : '未自动新开会话（未找到项目根目录、HANDOFF.md 或已关闭 autoNewSession）');
    toast(launched ? 'Pirten · 已自动新开会话' : 'Pirten · 未自动新开会话',
      launched ? '旧会话已封存，已在同一项目根目录用原 pirten 模型启动新会话。'
        : '旧会话已封存；请手动新开会话并首句发送：阅读 HANDOFF.md 继续执行。',
      launched ? 'info' : 'warning');
  }
  // Bun cannot reject; this private envelope is removed by onRequest in the
  // synchronous middleware before routing. Never pass a session path upstream.
  return { ...body, client_metadata: { ...body.client_metadata,
    [MARKER]: JSON.stringify({ ...plan, addedMetadata: body.client_metadata == null }) } };
}

export async function onResponse(reply, ctx) {
  const sample = ctx.state?.sample;
  if (!sample) return;
  const tokens = reply?.usage?.input_tokens;
  if (ctx.success === false) {
    if (fatalUpstream(reply)) {
      try {
        let marked = false;
        await update(sample.path, ctx.signal, current => {
          if (current?.phase !== 'running' || current.round !== sample.round) return current;
          marked = true;
          return { ...current, forceHandoff: true };
        });
        if (marked) {
          log('warn', '上游致命错误（计费/额度/压缩）：已标记下一轮强制交接');
          toast('Pirten · 上游致命错误', '检测到计费/额度/压缩类错误，已标记：下一轮强制写 HANDOFF.md 后交接。', 'warning');
        }
      } catch {
        console.warn('Pirten handoff: force handoff save failed');
        log('warn', '强制交接标记保存失败');
      }
    }
    return;
  }
  const measured = Number.isSafeInteger(tokens) && tokens > 0;
  // A provider extension must not discard an otherwise valid usage sample.
  let completed, result, missed = false;
  try {
    completed = completionCounts(reply, sample.seen);
    result = sample.guided ? followupResult(reply) : 'off';
    missed = result === 'missed' && shortReply(reply, sample.seen);
  } catch {
    console.warn('Pirten handoff: response analysis failed');
  }
  if (!measured && !completed) return;
  // Magpie reports completions asynchronously. Never roll back a newer call.
  let remind = false;
  const save = current => {
    if (current?.phase !== 'running' || current.round !== sample.round) return current;
    remind = missed && !current.reminded;
    // Keep an outstanding miss through tool calls, but clear an old opt-out
    // when a new user request allows questions again. Store no answer text.
    const followup = result ?? (current.followup === 'off' ? undefined : current.followup);
    return { ...current, tokens: measured ? tokens : current.tokens,
      completed: completed ?? current.completed, followup, reminded: current.reminded || remind };
  };
  try { await update(sample.path, ctx.signal, save); }
  catch (err) {
    // Log only fixed diagnostics. OS errors can include full paths.
    const code = ['EPERM', 'EBUSY', 'EACCES', 'EEXIST', 'ENOENT', 'ENOSPC', 'ABORT_ERR'].includes(err?.code) ? err.code : 'other';
    console.warn('Pirten handoff: response save failed: ' + code);
    throw err;
  }
  if (remind) await notify(sample.seen);
}
