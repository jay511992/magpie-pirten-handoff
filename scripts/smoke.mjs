// Local Magpie gateway, isolated settings, loopback-only fixture provider.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { MARKER, NOTICE, RESUME, SECTIONS } from '../src/protocol.mjs';
import { sessionPath } from '../src/store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = resolve(process.argv[2] || root);
const binary = process.env.MAGPIE_BINARY || (process.platform === 'win32' ? 'magpie.exe' : 'magpie');
await mkdir(join(root, 'evidence'), { recursive: true });
const work = await mkdtemp(join(root, 'evidence', 'host-'));
const home = join(work, 'home'), config = join(work, 'config', 'magpie');
await mkdir(config, { recursive: true });
await mkdir(home);
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const sendJSON = (file, data) => writeFile(join(config, file), JSON.stringify(data));
const received = [];
const upstream = createServer(async (req, res) => {
  if (req.method !== 'POST') return res.end('{"object":"list","data":[]}');
  let s = '';
  req.setEncoding('utf8');
  for await (const part of req) s += part;
  const body = JSON.parse(s);
  received.push(body);
  const n = received.length;
  const answer = ['ask-stream', 'ask-json'].includes(body.prompt_cache_key) ? '已处理。\n**空白金额要报错还是跳过？**' :
    body.prompt_cache_key === 'miss-stream' ? '~~~js\nconst n = ok ? 1 : 0;\n~~~' : 'ok';
  const reply = { id: 'resp_' + n, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: body.model,
    output: [{ type: 'message', id: 'msg_' + n, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] }],
    usage: { input_tokens: body.prompt_cache_key === 'usage' ? 240000 : 500, output_tokens: 1, total_tokens: body.prompt_cache_key === 'usage' ? 240001 : 501 } };
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    event('response.created', { response: { ...reply, status: 'in_progress', usage: null, output: [] } });
    event('response.output_text.delta', { output_index: 0, content_index: 0, item_id: 'msg_' + n, delta: answer });
    event('response.completed', { response: reply });
    res.end();
  } else {
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(reply));
  }
});

let gateway, log = '';
try {
  const upstreamPort = await listen(upstream);
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(work, 'config'), XDG_CACHE_HOME: join(work, 'cache'), XDG_DATA_HOME: join(work, 'data'),
    MAGPIE_PLUGIN_MARKET: 'off', MAGPIE_NO_ACCOUNTS: '1', MAGPIE_ADDR: '127.0.0.1:' + port };
  await sendJSON('settings.json', { proxy: 'direct', stats: false });
  await sendJSON('providers.json', { noAutoGroups: true, providers: ['pirten', 'other'].map(id => ({ id,
    name: id === 'pirten' ? 'pirten-需要质量' : id, key: 'test-only', responses: 'http://127.0.0.1:' + upstreamPort + '/v1',
    baseAPI: 'responses', models: ['model', 'second'] })) });
  const plugins = [process.env.PIRTEN_SMOKE_REDACT, plugin].filter(Boolean).map(spec => ({ spec }));
  await sendJSON('plugins.json', { plugins });
  gateway = spawn(binary, ['serve'], { env, cwd: work, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [gateway.stdout, gateway.stderr]) stream.on('data', part => { log += part; });
  gateway.on('error', e => { log += e.message; });
  for (let i = 0; ; i++) {
    assert.ok(i < 60 && gateway.exitCode === null, 'Magpie 未就绪');
    try { if ((await fetch(base, { signal: AbortSignal.timeout(500) })).ok) break; } catch {}
    await delay(200);
  }
  const request = async (id, input, extra = {}, status = 200) => {
    const n = received.length;
    const response = await fetch(base + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json',
      'session-id': id, 'thread-id': id, 'user-agent': 'codex_cli_rs/0.179.0', originator: 'codex_cli_rs' },
      body: JSON.stringify({ model: 'pirten/model', input, prompt_cache_key: id, stream: false, instructions: 'Project rules.',
        tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } }], ...extra }),
      signal: AbortSignal.timeout(20000) });
    const text = await response.text();
    assert.equal(response.status, status, text.slice(0, 300));
    assert.equal(received.length, n + (status === 200 ? 1 : 0));
    if (status !== 200) return text;
    if (extra.stream) assert.match(text, /response\.completed/);
    const body = received.at(-1);
    assert.ok(!JSON.stringify(body).includes(MARKER));
    return body;
  };
  const task = [{ role: 'user', content: '修复测试' }];
  for (const [session, expected] of [['ask-stream', 'asked'], ['miss-stream', 'missed'], ['ask-json', 'asked']]) {
    const sent = await request(session, task, { stream: session.endsWith('-stream') });
    assert.match(sent.instructions, /最后一行.*一个具体问题.*问号结尾/);
    const file = join(config, 'pirten-handoff', basename(sessionPath({}, { session })));
    let saved;
    for (let i = 0; i < 80; i++) {
      saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.completed) break;
      await delay(25);
    }
    assert.equal(saved.tokens, 500);
    assert.deepEqual(saved.completed, { users: 1, assistants: 1 });
    assert.equal(saved.followup, expected);
    assert.equal(saved.reminded, expected === 'missed');
    const next = await request(session, task);
    assert.equal(next.instructions.includes('上次未检测到具体追问'), expected === 'missed');
  }
  for (let round = 1; round <= 77; round++) {
    const sent = await request('main', task, { model: round < 50 ? 'pirten/model' : 'pirten/second' });
    assert.match(sent.instructions, /^Project rules\.\n\nPirten 继续交互/);
    assert.match(sent.instructions, /等待用户本人回答/);
  }
  const writing = await request('main', task, { stream: true });
  assert.doesNotMatch(writing.instructions, /Pirten 继续交互/);
  for (const name of SECTIONS) assert.ok(writing.instructions.includes('## ' + name), writing.instructions);
  assert.equal(writing.prompt_cache_key, 'main');
  const retry = await request('main', task);
  assert.match(retry.instructions, /最后一次写入/);
  const id = retry.instructions.match(/write\.mjs' ([a-f0-9]{24})/)[1];
  const run = spawnSync(process.execPath, [join(plugin, 'src', 'write.mjs'), id], { cwd: work, encoding: 'utf8', windowsHide: true,
    input: SECTIONS.map((name, i) => '## ' + name + '\n' + (i === 3 ? '1. 运行 node --test' : '测试内容')).join('\n\n') });
  assert.equal(run.status, 0, run.stderr);
  assert.match(await readFile(join(work, 'HANDOFF.md'), 'utf8'), /运行 node --test/);
  const confirmed = await request('main', [...task, { type: 'function_call', name: 'exec_command', arguments: '{}', call_id: 'write' },
    { type: 'function_call_output', call_id: 'write', output: run.stdout }], { stream: true });
  assert.ok(confirmed.instructions.endsWith(NOTICE));
  assert.equal(confirmed.tool_choice, 'none');
  assert.match(await request('main', task, {}, 409), /HANDOFF.md/);
  assert.equal((await request('main', task, { model: 'other/model' })).instructions, 'Project rules.');
  assert.match((await request('fresh', RESUME)).instructions, /完整读取/);
  assert.match((await request('old', '文'.repeat(180000))).instructions, /Pirten 继续交互/);
  const turns = [...task];
  for (let i = 0; i < 15; i++) {
    const file = 'case-' + i + '.test.mjs';
    turns.push({ type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'node --test ' + file }), call_id: 'call_' + i },
      { type: 'function_call_output', call_id: 'call_' + i, output: file + ' passed' });
  }
  const followUp = { role: 'user', content: '请再验证空值' };
  assert.match((await request('dialog', [...turns.slice(0, -2), followUp], { stream: true })).instructions, /继续完成已授权/);
  assert.match((await request('dialog-user', turns)).instructions, /一个具体问题/);
  assert.equal((await request('dialog', [...turns, followUp])).instructions, 'Project rules.');
  assert.equal((await request('dialog-stop', '不要追问')).instructions, 'Project rules.');
  assert.equal((await request('format', '只给代码')).instructions, 'Project rules.');
  assert.match((await request('size', '文'.repeat(240000))).instructions, /估计输入/);
  assert.match(await request('corp', 'https://git.' + 'internal/repo', {}, 403), /内网/);
  assert.match(await request('fold', '[TAAF_FREEZE_V2]\nfixture', {}, 409), /折叠/);
  if (process.env.PIRTEN_SMOKE_REDACT) {
    const original = 'serial=' + 'X'.repeat(8);
    const redacted = await request('sensitive', [{ role: 'user', content: original }], { stream: true });
    assert.match(JSON.stringify(redacted.input), /serial=\[REDACTED\]/);
    assert.ok(!JSON.stringify(redacted).includes(original));
    assert.match(redacted.instructions, /Pirten 继续交互/);
    assert.ok(JSON.stringify((await request('other', original, { model: 'other/model' })).input).includes(original));
    assert.match(await request('protected', task, { metadata: { custom: original } }, 403), /敏感/);
  }
  await request('usage', task);
  await request('standalone', task);
  assert.match((await request('usage', task)).instructions, /240000/);
  assert.match(log, /Pirten · 互动提醒.*未检测到具体追问/);
  console.log('Magpie + 127.0.0.1 通过：2/15 追问、流式漏问提醒与下轮补强、停止追问、78～80 交接、81 停止、隔离、接手、240K 触发、内网与折叠拦截。');
  if (process.env.PIRTEN_SMOKE_REDACT) console.log('配套插件：正文脱敏、非正文拦截和供应商隔离通过。');
} finally {
  if (gateway?.pid && gateway.exitCode === null) {
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(gateway.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    else gateway.kill();
  }
  upstream.closeAllConnections();
  upstream.close();
  await writeFile(join(work, 'gateway.log'), log);
  console.log('本地验证目录：' + work);
}
