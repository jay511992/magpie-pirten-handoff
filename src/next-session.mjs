// Launch a fresh Orca Codex chat in the same project root after HANDOFF.md is
// confirmed. Only used by the async gateway hook for pirten sessions; the
// decision is deduplicated by the handoff nonce so an old session cannot spawn
// more than one replacement.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RESUME } from './protocol.mjs';

const stateDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'magpie', 'pirten-handoff');
const defaultOrca = 'C:\\Users\\p\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe';

export function launchNextSession({ nonce, model, options = {} }) {
  if (options.autoNewSession === false || !/^[a-f0-9]{24}$/.test(nonce || '')) return false;
  const dir = stateDir();
  const marker = join(dir, 'launch-' + nonce + '.json');
  if (!existsSync(marker)) return false;
  let info;
  try { info = JSON.parse(readFileSync(marker, 'utf8')); } catch { return false; }
  const root = typeof info?.root === 'string' ? info.root : '';
  if (!root || !existsSync(join(root, 'HANDOFF.md'))) return false;
  const done = join(dir, 'launched-' + nonce + '.json');
  try {
    writeFileSync(done, JSON.stringify({ at: new Date().toISOString(), root, model }) + '\n',
      { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
  const orca = options.orcaCommand || process.env.ORCA_CLI_COMMAND || defaultOrca;
  const args = ['agent', 'launch', '--agent', 'codex', '--worktree', 'path:' + root,
    '--prompt', RESUME, '--surface', 'chat', '--json'];
  if (typeof model === 'string' && /^pirten\/.+/.test(model)) args.push('--model', model);
  const child = (options.spawn || spawn)(orca, args, { cwd: root, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', err => console.warn('Pirten handoff: auto new session failed: ' + (err.code || 'other')));
  child.unref();
  return true;
}
