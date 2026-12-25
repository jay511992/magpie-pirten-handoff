import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { threadId } from './policy.mjs';

export function sessionPath(body, ctx) {
  const thread = threadId(body, ctx);
  if (!thread) return null;
  // Opaque filename: don't store keys, raw thread IDs, prompts or file contents.
  const name = createHash('sha256').update(JSON.stringify([ctx.key?.id || '', thread])).digest('hex');
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'magpie', 'pirten-handoff', name + '.json');
}

function valid(s) {
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (!s || !count(s.round) || !s.round) return false;
  if (s.phase === 'running') return count(s.size) && count(s.tokens) &&
    (s.followup === undefined || ['asked', 'missed', 'off'].includes(s.followup)) &&
    (s.completed === undefined || (count(s.completed?.users) && count(s.completed?.assistants)));
  if (s.phase === 'writing') return count(s.tokens) && count(s.deadline) && /^[a-f0-9]{24}$/.test(s.nonce);
  return s.phase === 'failed' || s.phase === 'sealed';
}

async function load(path) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (!valid(data)) throw new Error('Invalid Pirten counter');
    return data;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

// On Windows a reader can briefly deny replacement of the state file. Keep
// the lock and the same staged bytes: never replay change() or a reservation.
async function commit(lock, path, signal) {
  for (let pause = 10; ; pause *= 2) {
    signal?.throwIfAborted();
    try { return await rename(lock, path); }
    catch (err) {
      if (process.platform !== 'win32' || pause > 160 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      await sleep(pause, undefined, { signal });
    }
  }
}

// Hook reloads may overlap; serialize only reservations for the same thread.
export async function update(path, signal, change) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = path + '.lock';
  const end = Date.now() + 2000;
  let fp;
  while (!fp) {
    signal?.throwIfAborted();
    try { fp = await open(lock, 'wx', 0o600); }
    catch (err) {
      if (Date.now() >= end || err.code !== 'EEXIST') throw err;
      await sleep(12, undefined, { signal });
    }
  }
  let committed = false;
  try {
    let next;
    try {
      const prev = await load(path);
      next = change(prev);
      if (next === prev) return prev;
      signal?.throwIfAborted();
      await fp.writeFile(JSON.stringify(next) + '\n');
    } finally {
      // The lock doubles as the staging file. Close before renaming on Windows.
      await fp.close();
    }
    await commit(lock, path, signal);
    committed = true;
    return next;
  } finally {
    if (!committed) await unlink(lock);
  }
}
