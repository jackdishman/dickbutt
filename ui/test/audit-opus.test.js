
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, Runs, childEnvironment, hostAuthority } from '../server.mjs';

const TOKEN = 'b'.repeat(32);

async function withConsole(options, body) {
  const server = createServer({ token: TOKEN, ...options });
  await new Promise(resolve => server.listen(0, options.host ?? '127.0.0.1', resolve));
  try { return await body(server.address().port); } finally { server.close(); }
}

function rawGet(port, target) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
}

test('GET // is answered with 400 and the console keeps serving', async () => {
  await withConsole({}, async port => {
    const bad = await rawGet(port, '//');
    assert.match(bad, /^HTTP\/1\.1 400/);
    const ok = await rawGet(port, '/api/session');
    assert.match(ok, /^HTTP\/1\.1 200/);
  });
});

test('run eviction removes only finished runs and refuses when every slot is active', () => {
  const runs = new Runs(2);
  const first = runs.create({ id: 'a', label: 'a', kind: 'write' }, ['x']);
  let killed = false;
  first.child = { kill: () => { killed = true; } };
  const second = runs.create({ id: 'b', label: 'b', kind: 'read' }, ['x']);
  assert.throws(() => runs.create({ id: 'c', label: 'c', kind: 'read' }, ['x']), /all console run slots are active/);
  assert.equal(killed, false, 'an active run is never signalled by eviction');
  assert.equal(runs.summary().length, 2);
  assert.ok(runs.get(first.id) && runs.get(second.id));
  runs.finish(second, 0, null);
  const third = runs.create({ id: 'c', label: 'c', kind: 'read' }, ['x']);
  assert.equal(runs.get(second.id), undefined);
  assert.ok(runs.get(first.id) && runs.get(third.id));
  assert.equal(killed, false);
});

test('console children get only allowlisted environment and their own role key', () => {
  const env = { PATH: '/bin', HOME: '/home/x', RPC_URL: 'http://rpc', KEEPER_PRIVATE_KEY: 'k', DEPLOYER_PRIVATE_KEY: 'd',
    PROPOSER_PRIVATE_KEY: 'p', OWNER_PRIVATE_KEY: 'o', OPS_PRIVATE_KEY: 's', UNRELATED_SECRET: 'u' };
  const read = childEnvironment({ id: 'keeper-dry', kind: 'read' }, env);
  for (const key of ['KEEPER_PRIVATE_KEY', 'DEPLOYER_PRIVATE_KEY', 'PROPOSER_PRIVATE_KEY', 'OWNER_PRIVATE_KEY', 'OPS_PRIVATE_KEY', 'UNRELATED_SECRET']) assert.equal(read[key], undefined, key);
  assert.equal(read.RPC_URL, 'http://rpc');
  assert.equal(read.DOTENV_CONFIG_PATH, '/dev/null');
  const propose = childEnvironment({ id: 'keeper-propose', kind: 'write' }, env);
  assert.equal(propose.PROPOSER_PRIVATE_KEY, 'p');
  assert.equal(propose.KEEPER_PRIVATE_KEY, undefined);
  assert.equal(propose.DEPLOYER_PRIVATE_KEY, undefined);
  const pay = childEnvironment({ id: 'keeper-execute', kind: 'write' }, env);
  assert.equal(pay.KEEPER_PRIVATE_KEY, 'k');
  assert.equal(pay.PROPOSER_PRIVATE_KEY, undefined);
});

test('IPv6 loopback host headers and origins are accepted', async t => {
  assert.equal(hostAuthority('::1'), '[::1]');
  const fixedPort = 43000 + Math.floor(Math.random() * 2000);
  const server = createServer({ token: TOKEN, host: '::1', port: fixedPort });
  try { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(fixedPort, '::1', resolve); }); }
  catch (error) { if (['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EADDRINUSE'].includes(error.code)) { t.skip('no IPv6 loopback'); return; } throw error; }
  try {
    const port = server.address().port;
    const response = await fetch(`http://[::1]:${port}/api/state`, { headers: { 'x-console-token': TOKEN } });
    assert.equal(response.status, 200);
    const session = await fetch(`http://[::1]:${port}/api/session`, { headers: { origin: `http://[::1]:${port}` } });
    assert.equal(session.status, 200);
  } finally { server.close(); }
});

test('SIGTERM lets a signing CLI release its signer lock', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opus-signal-'));
  const script = path.join(dir, 'hold.mjs');
  const address = '0x00000000000000000000000000000000000000ab';
  fs.writeFileSync(script, `import { acquireExecutionLock } from ${JSON.stringify(path.resolve('keeper/engine.js'))};\nacquireExecutionLock('31337', '${address}');\nconsole.log('locked');\nsetInterval(() => {}, 1000);\n`);
  const lock = path.join(os.tmpdir(), `dickbutt-keeper-31337-${address}.lock`);
  fs.rmSync(lock, { recursive: true, force: true });
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => { child.stdout.on('data', d => { if (String(d).includes('locked')) resolve(); }); child.on('exit', code => reject(Error(`exited ${code}`))); });
  assert.ok(fs.existsSync(lock));
  child.kill('SIGTERM');
  await new Promise(resolve => child.on('exit', resolve));
  assert.equal(fs.existsSync(lock), false, 'lock removed on SIGTERM');
  fs.rmSync(dir, { recursive: true, force: true });
});
