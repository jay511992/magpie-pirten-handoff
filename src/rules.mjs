// Pirten 供应商规则：只在真正发往 pirten 的 Responses 请求上生效。
export const RULE_HEADER = '【Pirten 供应商规则】';

export const PIRTEEN_RULES = [
  RULE_HEADER,
  '1. 不要创建、调用或恢复任何子代理/多代理工具（如 spawn_agent、wait、send_input、close_agent 等），所有工作都在当前会话内直接完成。',
  '2. 不要直接接收或发送图片（不要调用 view_image 或附带图片数据）。需要查看图片时，只使用本地图片文件路径；拿不到路径就先向用户询问路径。',
  '3. 尽量多使用可用工具（读取文件、搜索、运行命令、运行测试等）来获取信息并核实结果，不要凭记忆或猜测作答。',
].join('\n');

// Codex/magpie 的多代理工具族；保留普通的终端、文件、搜索等工具。
const AGENT_TOOL = /^(?:multi_agent_v\d+__)?(?:spawn_agent|send_input|wait|wait_agent|close_agent|resume_agent|list_agents|followup_task|send_message|create_agent|cancel_agent|archive_agent)$/i;
const IMAGE_TOOL = /^(?:.*__)?(?:view_image|read_image|open_image)$/i;

function withRules(instructions) {
  if (typeof instructions === 'string' && instructions.includes(RULE_HEADER)) return instructions;
  return [instructions, PIRTEEN_RULES].filter(Boolean).join('\n\n');
}

function toolName(tool) {
  return tool?.name || tool?.function?.name || '';
}

function filterTools(tools, removed) {
  if (!Array.isArray(tools)) return tools;
  const dropped = [];
  const next = tools.filter(tool => {
    const name = toolName(tool);
    const drop = AGENT_TOOL.test(name) || IMAGE_TOOL.test(name);
    if (drop && name) dropped.push(name);
    return !drop;
  });
  if (next.length !== tools.length) {
    for (const name of dropped) if (!removed.includes(name)) removed.push(name);
    return next;
  }
  return tools;
}

function callPath(item) {
  const raw = item?.arguments ?? item?.input;
  if (typeof raw !== 'string') return null;
  try {
    const args = JSON.parse(raw);
    const p = args?.path || args?.file_path || args?.image_path;
    if (typeof p === 'string' && p) return p;
  } catch { /* custom code-mode calls are not JSON */ }
  const m = raw.match(/(?:view_image|read_image|open_image)[\s\S]{0,240}?(?:path|file_path|image_path)\s*:\s*["'`]([^"'`]+)["'`]/);
  return m?.[1] || null;
}

function collectImagePaths(input) {
  const paths = new Map();
  for (const item of Array.isArray(input) ? input : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.type !== 'function_call' && item.type !== 'custom_tool_call') continue;
    const name = toolName(item);
    const isImageCall = IMAGE_TOOL.test(name) || (name === 'exec' && typeof item.input === 'string' && /(?:view_image|read_image|open_image)\s*\(/.test(item.input));
    if (!isImageCall) continue;
    const callId = item.call_id || item.id;
    const p = callPath(item);
    if (callId && p) paths.set(callId, p);
  }
  return paths;
}

function isImageBlock(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (['input_image', 'image_url', 'image', 'output_image'].includes(value.type)) return true;
  return 'image_url' in value && (typeof value.image_url === 'string' || !!value.image_url?.url);
}

function imagePath(block) {
  const url = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url;
  if (typeof url === 'string' && url && !url.startsWith('data:') && !/^https?:\/\//i.test(url)) return url;
  return null;
}

function omittedImage(hint) {
  return {
    type: 'input_text',
    text: hint
      ? '[图片已省略：不直接发送图片；图片路径：' + hint + ']'
      : '[图片已省略：不直接发送图片；如需查看请提供本地图片路径]',
  };
}

function rewriteImages(value, paths, report, hint = null) {
  if (Array.isArray(value)) {
    let changed = false;
    const out = [];
    for (const item of value) {
      if (isImageBlock(item)) {
        changed = true;
        const p = hint || imagePath(item);
        report.imagesReplaced++;
        if (p && !report.imagePaths.includes(p)) report.imagePaths.push(p);
        out.push(omittedImage(p));
      } else {
        const next = rewriteImages(item, paths, report, hint);
        if (next !== item) changed = true;
        out.push(next);
      }
    }
    return changed ? out : value;
  }
  if (!value || typeof value !== 'object') return value;
  const localHint = (typeof value.call_id === 'string' && paths.get(value.call_id)) || hint;
  let result = value;
  for (const key of Object.keys(value)) {
    const next = rewriteImages(value[key], paths, report, localHint);
    if (next === value[key]) continue;
    if (result === value) result = { ...value };
    result[key] = next;
  }
  return result;
}

function filterAdditionalTools(input, removed) {
  if (!Array.isArray(input)) return input;
  let changed = false;
  const out = input.map(item => {
    if (!item || typeof item !== 'object' || !Array.isArray(item.tools)) return item;
    const tools = filterTools(item.tools, removed);
    if (tools === item.tools) return item;
    changed = true;
    return { ...item, tools };
  });
  return changed ? out : input;
}

export function applyPirtenRulesDetailed(body) {
  const report = { changed: false, rulesAdded: false, toolsRemoved: [], imagesReplaced: 0, imagePaths: [] };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { body, report };
  let next = body;

  const instructions = withRules(body.instructions);
  if (instructions !== body.instructions) {
    next = { ...next, instructions };
    report.rulesAdded = true;
  }

  if (Array.isArray(body.tools)) {
    const tools = filterTools(body.tools, report.toolsRemoved);
    if (tools !== body.tools) next = { ...next, tools };
  }

  if (Array.isArray(body.input)) {
    const paths = collectImagePaths(body.input);
    let input = rewriteImages(body.input, paths, report);
    input = filterAdditionalTools(input, report.toolsRemoved);
    if (input !== body.input) next = { ...next, input };
  }

  if (Array.isArray(body.messages)) {
    const paths = collectImagePaths(body.messages);
    const messages = rewriteImages(body.messages, paths, report);
    if (messages !== body.messages) next = { ...next, messages };
  }

  report.changed = next !== body;
  return { body: next, report };
}

export function applyPirtenRules(body) {
  return applyPirtenRulesDetailed(body).body;
}
