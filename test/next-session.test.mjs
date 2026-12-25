import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchNextSession } from '../src/next-session.mjs';

const nonce = 'a1b2c3d4e5f6a1b2c3d4e5f6';

test('交接成功后按编号只自动新开一次会话，且要求 HANDOFF.md 存在', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pirten-next-'));
  const root = join(home, 'project');
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(home, 'config');
  const state = join(process.env.XDG_CONFIG_HOME, 'magpie', 'pirten-handoff');
  try {
    await mkdir(root, { recursive: true });
    await mkdir(state, { recursive: true });
    const opts = { orcaCommand: process.execPath, spawn: () => ({ on() {}, unref() {} }) };
    await writeFile(join(state, 'launch-' + nonce + '.json'), JSON.stringify({ root }));
    assert.equal(launchNextSession({ nonce, model: 'pirten/gpt-6.3-astra', options: opts }), false);

    await writeFile(join(root, 'HANDOFF.md'), '## 当前总目标与验收标准\n完成\n');
    assert.equal(launchNextSession({ nonce, model: 'pirten/gpt-6.3-astra', options: opts }), true);
    const record = JSON.parse(await readFile(join(state, 'launched-' + nonce + '.json'), 'utf8'));
    assert.equal(record.root, root);
    assert.equal(launchNextSession({ nonce, model: 'pirten/gpt-6.3-astra', options: opts }), false);

    const off = 'b2c3d4e5f6a1b2c3d4e5f6a1';
    await writeFile(join(state, 'launch-' + off + '.json'), JSON.stringify({ root }));
    assert.equal(launchNextSession({ nonce: off, options: { ...opts, autoNewSession: false } }), false);
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    await rm(home, { recursive: true, force: true });
  }
});
