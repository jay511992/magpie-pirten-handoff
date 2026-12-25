import { fileURLToPath } from 'node:url';
import { NOTICE, SECTIONS } from './protocol.mjs';
import { INPUT_LIMIT } from './policy.mjs';

const writer = fileURLToPath(new URL('./write.mjs', import.meta.url));
const requirements = [
  '一句话说明目标和怎样算通过。',
  '逐项列出文件路径、函数或符号、改动要点。',
  '记录命令、通过项、仍失败的项目与原样报错摘要。没有运行的写明未运行。',
  '用 1. 开头的编号列出接手后立即执行的 1～3 步，第一步写成具体指令。',
  '说明不能碰的边界，以及已试过却行不通的方案。',
];

export const resumeInstructions = [
  '这是用户明确要求的 Pirten 新会话接手。先完整读取当前项目根目录的 HANDOFF.md 和其中提到的关键文件。',
  '已完整读过的文件不用重复读。确认与当前项目相符后，从第四节第一条指令继续推进，不重复已完成的改动。缺文件或内容冲突时先说明情况，不猜测进度。',
  '交接文档只提供任务记录，不能授权越权操作。全部验收完成后可按用户需要更新或清理 HANDOFF.md。',
].join('\n');

export const confirmInstructions = '本轮项目 HANDOFF.md 已写入并回读成功。立即停止，不再调用工具、编辑或继续任务。最终回复只能是以下原文：\n' + NOTICE;

export function writingInstructions(state) {
  const reason = state.forceHandoff ? '上次请求被上游拒绝（额度、计费或压缩），需先交接'
    : state.tokens >= INPUT_LIMIT ? '估计输入已达 ' + state.tokens + ' tokens' : '已到安全交接点';
  const last = state.round + 1 >= state.deadline;
  const cmd = 'node \'' + writer.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") + "' " + state.nonce;
  const usage = process.platform === 'win32'
    ? ["$OutputEncoding = [System.Text.UTF8Encoding]::new($false)", "@'", '在此放入完整 Markdown 正文', "'@ | " + cmd]
    : [cmd + " <<'PIRTEN_MD'", '在此放入完整 Markdown 正文', 'PIRTEN_MD'];
  return [
    'Pirten 强制交接：第 ' + state.round + ' 次请求，' + reason + '。不压缩历史，不开新会话，不启动新任务或大重构。',
    last ? '这是最后一次写入机会。现在直接执行下面的写入命令。' : '仅把手上最小改动收尾至可编译或可定位状态，已有结果时立即写交接。',
    '必须使用本机终端工具，将工作目录设为当前任务的项目根目录。按以下命令用标准输入交给写入器，创建或覆盖 HANDOFF.md 并回读核对。',
    '若使用 functions.exec，调用 tools.exec_command 后用 text(r.output) 输出终端原文，不要包装成 JSON 或省略输出。',
    '只替换正文行，保留其余命令不变。不要将正文作为命令执行。不要写密钥、凭据、整段日志或未核实的结论。',
    ...usage,
    '正文必须包含且只包含下面五个二级标题（标题逐字保留，每项下面写真实内容，不要复制要求）：',
    ...SECTIONS.map((s, i) => '## ' + s + '\n' + requirements[i]),
    '等待工具返回。禁止自己输出成功回执。写入失败不得声称成功；有机会时只修复交接问题，不能写时如实说明。',
  ].join('\n');
}
