// Codex CLI 0.179 and its terminal against a loopback-only scripted Responses peer.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { onRequest } from '../src/counter.hooks.mjs';
import * as guard from '../src/guard.middleware.mjs';
import { NOTICE, SECTIONS } from '../src/protocol.mjs';
import { sessionPath, update } from '../src/store.mjs';

const evidence = fileURLToPath(new URL('../evidence/', import.meta.url));
await mkdir(evidence, { recursive: true });
const root = await mkdtemp(join(evidence, 'codex-'));
const cwd = join(root, 'project');
const home = join(root, 'home');
const cli = join(home, '.codex');
process.env.XDG_CONFIG_HOME = join(root, 'config');
await mkdir(cwd);
await mkdir(cli, { recursive: true });
await mkdir(join(root, 'tmp'));
const data = ['目标：验证交接，回读内容一致即通过。', '仅改测试目录中的 HANDOFF.md。', '未运行。', '1. 回读 HANDOFF.md。', '只使用本地测试。'];
const document = SECTIONS.map((s, i) => '## ' + s + '\n' + data[i] + '\n').join('\n');
const actions = [];
let failure;
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/responses') return res.writeHead(404).end();
  try {
    let payload = '';
    for await (const chunk of req) payload += chunk;
    const body = JSON.parse(payload);
    const ctx = { protocol: 'responses', path: req.url, model: body.model, session: req.headers['session-id'],
      provider: { id: 'pirten' }, state: {}, reject: (_, message) => assert.fail(message) };
    const path = sessionPath(body, ctx);
    assert.ok(path, 'No thread/session id from Codex');
    if (!actions.length) await update(path, undefined, () => ({ round: 77, size: 0, tokens: 0, phase: 'running' }));
    const request = guard.onRequest(await onRequest(body, ctx), ctx);
    const sent = guard.onProvider(request, ctx);
    actions.push(ctx.state.handoff?.action);
    let item;
    if (actions.length === 1) {
      assert.equal(actions[0], 'write');
      // Take only the locally generated command, never shell input from the HTTP request.
      const lines = ctx.state.handoff.instructions.split('\n');
      const slot = lines.indexOf('在此放入完整 Markdown 正文');
      assert.ok(slot > 1, 'Missing terminal command');
      const cmd = lines.slice(slot - (process.platform === 'win32' ? 2 : 1), slot + 2).join('\n');
      assert.ok(sent.instructions.includes(cmd));
      const command = cmd.replace('在此放入完整 Markdown 正文', document.trim());
      const extra = sent.input.find(t => t.type === 'additional_tools');
      const fns = (sent.tools || extra?.tools).find(t => t.name === 'functions');
      assert.ok(fns?.tools.some(t => t.name === 'exec' && t.type === 'custom'));
      const args = JSON.stringify({ cmd: command, workdir: cwd, login: false });
      item = { type: 'custom_tool_call', id: 'ctc_write', namespace: 'functions', name: 'exec',
        input: 'const r = await tools.exec_command(' + args + '); text(r.output);', call_id: 'call_write', status: 'completed' };
    } else {
      const result = body.input.find(x => x.type.endsWith('call_output'))?.output;
      assert.equal(actions[1], 'confirm', 'Unexpected terminal result: ' + JSON.stringify(result)?.slice(0, 900));
      assert.equal(JSON.parse(await readFile(path, 'utf8')).phase, 'sealed');
      assert.equal(sent.tool_choice, 'none');
      assert.ok(sent.instructions.endsWith(NOTICE));
      item = { type: 'message', id: 'msg_ok', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: NOTICE, annotations: [] }] };
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, props) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...props }) + '\n\n');
    const response = { object: 'response', id: 'resp_' + actions.length, model: body.model, output: [], status: 'in_progress' };
    event('response.created', { response });
    event('response.output_item.added', { output_index: 0, item });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { ...response, output: [item], status: 'completed' } });
    res.end();
  } catch (err) {
    failure = err;
    res.writeHead(400).end('fixture failure');
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const base = 'http://127.0.0.1:' + server.address().port;
  await writeFile(join(cli, 'config.toml'), [
    'model = "pirten/gpt-6.3-astra"', 'model_provider = "fixture"', 'check_for_update_on_startup = false',
    '[windows]', 'sandbox = "unelevated"',
    '[model_providers.fixture]', 'name = "Local fixture"', 'base_url = "' + base + '/v1"',
    'wire_api = "responses"', 'env_key = "CODEX_SMOKE_KEY"', 'supports_websockets = false',
  ].join('\n'));
  const env = { USERPROFILE: home, HOME: home, CODEX_HOME: cli, CODEX_SMOKE_KEY: 'fixture',
    LOCALAPPDATA: home, APPDATA: home, TMP: join(root, 'tmp'), TEMP: join(root, 'tmp'), XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    HTTPS_PROXY: base, HTTP_PROXY: base, NO_PROXY: '127.0.0.1' };
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'ProgramFiles', 'WINDIR', 'PSModulePath']) env[key] = process.env[key];
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--ephemeral', '--no-subagents', 'write local fixture HANDOFF.md'];
  const win = process.platform === 'win32';
  const run = promisify(execFile)(win ? 'pwsh' : 'codex', win
    ? ['-NoProfile', '-NonInteractive', '-CommandWithArgs', 'codex @args; exit $LASTEXITCODE', ...args] : args,
    { cwd, env, windowsHide: true, timeout: 45000 });
  run.child.stdin.end();
  const { stdout } = await run;
  assert.deepEqual(actions, ['write', 'confirm']);
  assert.equal(await readFile(join(cwd, 'HANDOFF.md'), 'utf8'), document);
  assert.ok(stdout.includes(NOTICE));
  console.log({ root, actions, verified: true });
} catch (err) { throw failure || err; }
finally { server.close(); server.closeAllConnections(); }
