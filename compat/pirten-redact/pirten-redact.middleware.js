// Apply only to the outbound copy. Never rewrite protocol identifiers or attachments.
const RULES = [
  // Bearer / Authorization headers embedded in text
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED]'],
  // Common API key prefixes (OpenAI / Anthropic / GitHub / AWS / etc.)
  [/\b(?:sk|rk|pk|api|token)-(?:proj-|live-|test-|ant-)?[A-Za-z0-9_-]{16,}\b/gi, '[REDACTED]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/gi, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  // JWT
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]'],
  // key=value / 中文键值 assignments: keep the field name, mask the value
  [/((?:api[_-]?key|secret|token|password|passwd|serial|serial[_-]?number|license[_-]?key|license|授权码|序列号|密钥)["']?\s*[:：=＝]\s*["']?)[A-Za-z0-9._~+/=-]{6,}/gi,
    (_, prefix) => prefix + (/"\s*:\s*$/.test(prefix) ? '"[REDACTED]"' : '[REDACTED]')],
  // Grouped serial / license codes, e.g. XXXXX-XXXXX-XXXXX-XXXXX
  // Require at least one letter so dates like 2026-12-25-01 are untouched.
  [/\b(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){3,}\b/g, '[REDACTED]'],
]

function field(parent, key, mode) {
  if (mode === 'body') {
    if (['input', 'messages', 'contents', 'system', 'systemInstruction', 'instructions', 'prompt'].includes(key)) return 'content'
  } else if (mode === 'content') {
    const type = parent.type || ''
    if (key === 'text' && ['', 'text', 'input_text', 'output_text'].includes(type)) return 'text'
    if (['content', 'parts'].includes(key) && (!type || type === 'message' || type === 'tool_result')) return 'content'
    if (key === 'output' && type.endsWith('_output')) return 'content'
    if (key === 'input' && type === 'custom_tool_call') return 'text'
    if (key === 'arguments' && type.endsWith('_call')) return 'arguments'
    if (key === 'tool_calls' || key === 'function_call' || key === 'functionCall') return 'call'
    if (key === 'input' && type === 'tool_use') return 'payload'
  } else if (mode === 'call') {
    if (key === 'function') return 'call'
    if (key === 'arguments' || key === 'args') return 'arguments'
  } else if (mode === 'arguments' || mode === 'payload') {
    if (['image_url', 'file_url', 'file_data', 'encrypted_content', 'call_id', 'tool_call_id', 'id'].includes(key)) return 'protected'
    if (/^(?:api[_-]?key|secret|token|password|passwd|serial(?:[_-]?number)?|license(?:[_-]?key)?|授权码|序列号|密钥)$/i.test(key)) return 'secret'
    return 'payload'
  }
  return 'protected'
}

function redact(value, mode) {
  if (typeof value === 'string') {
    if (mode === 'secret' && value.length >= 6) return '[REDACTED]'
    let text = value
    for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement)
    if (text !== value) {
      if (mode === 'protected' || mode === 'call') throw new Error('Non-text field')
      // Function arguments are JSON-encoded. Refuse an unsafe edit instead of
      // sending a broken call, which would also corrupt the tool/result pair.
      if (mode === 'arguments') JSON.parse(text)
    }
    return text
  }
  if (value === null || typeof value !== 'object') return value
  // Copy only paths whose text changed; input may be frozen by the host.
  let result = value
  const array = Array.isArray(value)
  for (const key of Object.keys(value)) {
    const child = redact(value[key], array ? mode : field(value, key, mode))
    if (child === value[key]) continue
    if (value === result) result = array ? value.slice() : { ...value }
    result[key] = child
  }
  return result
}

function targetProvider(ctx) {
  const p = ctx?.provider
  if (p && typeof p === 'object') return p.id || p.name
  if (typeof p === 'string') return p
  return ctx?.providerId || null
}

export function onRequest(body, ctx) {
  const only = ctx?.options?.provider || 'pirten'
  const provider = targetProvider(ctx)
  // If ctx.provider is absent, apply only when body.model starts with pirten/.
  if (provider) {
    if (String(provider).toLowerCase() !== String(only).toLowerCase()) return
  } else {
    const model = typeof body?.model === 'string' ? body.model : ''
    if (!model.toLowerCase().startsWith(String(only).toLowerCase() + '/')) return
  }
  try {
    const next = redact(body, 'body')
    if (next !== body) return next
  } catch {
    return ctx.reject(403, 'Pirten 本地拦截：敏感内容无法安全替换，未发送。请检查请求中的附件、标识或工具参数。')
  }
}
