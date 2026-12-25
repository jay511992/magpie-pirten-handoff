import { metadata } from './protocol.mjs';

// Only match actual archive headers, not a discussion about history plugins.
const archive = /^\s*(?:\[(?:TAAF_FREEZE_V2|TAAF_INDEX|HISTORY_FREEZE_V1|HISTORY_FREEZE_INDEX)\]|MAGPIE CHAT CONTINUATION \/ v\d+)(?:\s|$)/;
const internalHost = /\b[a-z0-9-]{1,63}\.(?:internal|intranet|corp|lan)\b|(?:\b(?:intranet|corp|internal)\.[a-z0-9-]+\.[a-z0-9.-]+)|(?:\/\/|@|\b(?:git|wiki|dev|api)\.)[a-z0-9.-]*\.local\b/i;
const localIP = /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/;
const confidential = /(?:^|[\s*#/])(?:company confidential|strictly confidential|internal use only|proprietary and confidential|confidential and proprietary)\b|(?:仅限(?:公司|企业)内部使用|(?:公司|企业)(?:内部机密|绝密|机密资料)|(?:本项目|本代码|这是|这是我们)(?:为|是|属于)?(?:公司|企业)(?:内部|私有|专有))/i;
const gitServer = /(?:\bgit@|\b(?:ssh|git):\/\/(?:[\w.-]+@)?|\bhttps?:\/\/(?:[\w.-]+@)?)([\w.-]+)(?=[:/])/ig;
const publicHosts = new Set(['github.com', 'gitlab.com', 'codeberg.org', 'gitee.com', 'bitbucket.org', 'git.sr.ht']);

function privateText(text) {
  if (internalHost.test(text) || localIP.test(text) || confidential.test(text)) return true;
  gitServer.lastIndex = 0;
  let m;
  while ((m = gitServer.exec(text))) {
    const host = m[1].toLowerCase();
    if (!publicHosts.has(host) && (/^(?:git@|ssh:|git:)/i.test(m[0]) || /^(?:git|gitlab|gitea|bitbucket|stash)\./.test(host))) return true;
  }
  return false;
}

function containsPrivate(value) {
  if (typeof value === 'string') return privateText(value);
  return !!value && typeof value === 'object' && Object.values(value).some(containsPrivate);
}

function folded(item) {
  if (['compaction', 'compaction_trigger', 'compaction_summary'].includes(item?.type)) return true;
  if (item?.role !== 'user') return false;
  const content = item.content;
  return archive.test(typeof content === 'string' ? content : content?.[0]?.text || '');
}

// Codex's remote compact task can arrive as a normal /responses summary
// request without request_kind=compaction. Only inspect instructions/prompt
// so ordinary discussion about history plugins is never mistaken for one.
const compactPrompt = /(?:summarize|summary of)\s+(?:the\s+)?(?:conversation|context|chat)\s+(?:so\s+far|for\s+compaction|to\s+compact)|context\s+compaction\s+(?:summary|request)|compaction\s+summary\s+request/i;

export function isCompactRequest(body, ctx) {
  return /\/responses\/compact\/?(?:\?|$)/.test(ctx.path || '') || metadata(body).request_kind === 'compaction' ||
    body.context_management?.some?.(item => item.type === 'compaction') ||
    compactPrompt.test(typeof body.instructions === 'string' ? body.instructions : '') ||
    compactPrompt.test(typeof body.prompt === 'string' ? body.prompt : '') ||
    (Array.isArray(body.input) && body.input.some(item => ['compaction', 'compaction_trigger', 'compaction_summary'].includes(item?.type)));
}

export function preflight(body, ctx) {
  if (isCompactRequest(body, ctx) ||
      [body.input, body.messages].some(value => Array.isArray(value) ? value.some(folded) : typeof value === 'string' && archive.test(value))) {
    return 'folded';
  }
  if (containsPrivate(body)) return 'private';
}
