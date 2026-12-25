import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeDocument } from './document.mjs';

try {
  const id = process.argv[2];
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('交接编号无效。');
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  const root = process.cwd();
  await writeDocument(root, text);
  // Record the authoritative project root for the gateway's automatic new
  // session. Never let a marker failure invalidate a successful HANDOFF.md.
  try {
    const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    const dir = join(base, 'magpie', 'pirten-handoff');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(dir, 'launch-' + id + '.json'),
      JSON.stringify({ root, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
  } catch {}
  console.log('PIRTEN_HANDOFF_OK:' + id);
} catch (err) {
  console.error('交接未确认：' + (err.code || err.message));
  process.exitCode = 1;
}
