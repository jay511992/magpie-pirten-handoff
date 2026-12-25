import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { update } from '../src/store.mjs';

const windows = { skip: process.platform !== 'win32' };
const initial = { phase: 'running', round: 1, size: 30, tokens: 42 };
const original = JSON.stringify(initial) + '\n';

async function withReader(t, cancel) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'pirten-store-'));
  const path = join(dir, 'state.json');
  await fs.writeFile(path, original);
  // Allow load() to read the old counter but deny Windows FILE_SHARE_DELETE.
  const command = "$ErrorActionPreference = 'Stop'; " +
    "$file = [IO.File]::Open('state.json', 'Open', 'Read', 'ReadWrite'); " +
    "try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $file.Dispose() }";
  const reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
    { cwd: dir, windowsHide: true, timeout: 15000, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(reader, 'close');
  t.after(async () => {
    reader.stdin.end();
    await closed;
    await fs.rm(dir, { recursive: true, force: true });
  });
  const [ready] = await Promise.race([once(reader.stdout, 'data'), closed]);
  assert.equal(ready?.toString().trim(), 'ready');

  // Observe the first real sharing error instead of racing commit() with a timer.
  const rename = fs.rename;
  let denied;
  const observer = t.mock.method(fs, 'rename', async (from, to) => {
    try { return await rename(from, to); }
    catch (err) {
      if (to === path && !denied) {
        denied = err.code;
        if (cancel) cancel.abort();
        else reader.stdin.end();
      }
      throw err;
    }
  });
  syncBuiltinESMExports();
  t.after(() => { observer.mock.restore(); syncBuiltinESMExports(); });
  async function check() {
    assert.ok(['EPERM', 'EBUSY', 'EACCES'].includes(denied), '应先遇到真实的 Windows 文件占用');
    assert.deepEqual(await fs.readdir(dir), ['state.json']);
    return fs.readFile(path, 'utf8');
  }
  return { path, check };
}

test('Windows 读者解除占用后重试提交，变更只执行一次', windows, async t => {
  const { path, check } = await withReader(t);
  let calls = 0;
  const updated = await update(path, undefined, prev => {
    calls++;
    return { ...prev, round: prev.round + 1 };
  });
  assert.equal(calls, 1);
  assert.deepEqual(updated, { ...initial, round: 2 });
  assert.deepEqual(JSON.parse(await check()), updated);
});

test('Windows 占用期间取消提交，旧状态逐字节不变且不残留锁', windows, async t => {
  const controller = new AbortController();
  const { path, check } = await withReader(t, controller);
  await assert.rejects(update(path, controller.signal, prev => ({ ...prev, tokens: 1234 })), { name: 'AbortError' });
  assert.equal(await check(), original);
});
