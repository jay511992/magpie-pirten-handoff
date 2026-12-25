import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SECTIONS } from './protocol.mjs';

export function validateDocument(input) {
  const text = input.replace(/^\uFEFF/, '').trim().replace(/\r\n/g, '\n') + '\n';
  const sections = text.split(/^##[ \t]+/m);
  if (text.includes('\uFFFD') || sections.length !== SECTIONS.length + 1) throw new Error('请用 UTF-8 写齐五个二级标题。');
  SECTIONS.forEach((heading, i) => {
    const [name, ...rows] = sections[i + 1].split('\n');
    if (name.trim().replace(/^\d+[、.)）]\s*/, '') !== heading || !rows.join('\n').trim()) throw new Error('标题或内容有误：' + heading);
    if (i === 3) {
      const steps = rows.filter(line => /^\d+[、.)）]\s*\S/.test(line.trim()));
      if (!steps.length || steps.length > 3 || steps.some((step, j) => parseInt(step, 10) !== j + 1)) {
        throw new Error('第四节请用 1. 开始的编号列出 1～3 步。');
      }
    }
  });
  return text;
}

// Executed by the local Codex shell, never the gateway. Only replace the one
// file in the selected working directory; never follow an existing symlink.
export async function writeDocument(root, input) {
  const text = validateDocument(input);
  const target = join(root, 'HANDOFF.md');
  try {
    if (!(await lstat(target)).isFile()) throw new Error('HANDOFF.md 不是普通文件。');
  } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const tmp = join(root, '.HANDOFF.' + randomUUID() + '.tmp');
  await writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
  try {
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp);
    throw err;
  }
  if (await readFile(target, 'utf8') !== text) throw new Error('HANDOFF.md 回读不一致。');
}
