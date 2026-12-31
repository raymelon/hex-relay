import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUpstream, delay, getFreePort, httpRequest, randomToken, sha256Hex, waitFor, writeDiscovery } from '../test-support/helpers.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN = path.join(PROJECT_ROOT, 'src', 'main.js');

async function startChild(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-stdin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const upstream = await createUpstream();
  t.after(() => upstream.close());
  const port = await getFreePort();
  const token = randomToken();
  const discovery = path.join(dir, 'discovery.json');
  writeDiscovery(discovery, { port: upstream.port, token: randomToken() });
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: { host: '127.0.0.1', port },
    hexDiscoveryFile: discovery,
    devices: [{ id: 'stdin-test', tokenSha256: sha256Hex(token), enabled: true }]
  }));
  const child = spawn(process.execPath, [MAIN, '--config', configPath, '--shutdown-on-stdin'], {
    cwd: PROJECT_ROOT,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  const ready = await waitFor(() => /hex-relay listening on http:\/\/127\.0\.0\.1:\d+/.test(stdout), 4000);
  assert.equal(ready, true, `child not ready: ${stderr}`);
  const health = await httpRequest(port, { path: '/v1/health' });
  assert.equal(health.status, 200);
  const portAfterExitClosed = async () => {
    await assert.rejects(() => httpRequest(port, { path: '/v1/health', timeout: 300 }));
  };
  return { child, exited, portAfterExitClosed };
}

test('--shutdown-on-stdin exits gracefully on shutdown line', async (t) => {
  const { child, exited, portAfterExitClosed } = await startChild(t);
  child.stdin.write('shutdown\n');
  const result = await Promise.race([exited, delay(3000).then(() => { throw new Error('timed out waiting for exit'); })]);
  assert.equal(result.code, 0);
  await portAfterExitClosed();
});

test('--shutdown-on-stdin exits gracefully on stdin EOF', async (t) => {
  const { child, exited, portAfterExitClosed } = await startChild(t);
  child.stdin.end();
  const result = await Promise.race([exited, delay(3000).then(() => { throw new Error('timed out waiting for exit'); })]);
  assert.equal(result.code, 0);
  await portAfterExitClosed();
});

test('--shutdown-on-stdin is idempotent across repeated lines and EOF', async (t) => {
  const { child, exited } = await startChild(t);
  child.stdin.write('shutdown\nshutdown\n');
  child.stdin.end();
  const result = await Promise.race([exited, delay(3000).then(() => { throw new Error('timed out waiting for exit'); })]);
  assert.equal(result.code, 0);
});

test('normal CLI without --shutdown-on-stdin ignores stdin EOF', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-stdin-off-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await getFreePort();
  const token = randomToken();
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    listen: { host: '127.0.0.1', port },
    hexDiscoveryFile: path.join(dir, 'missing-discovery.json'),
    devices: [{ id: 'stdin-off', tokenSha256: sha256Hex(token), enabled: true }]
  }));
  const child = spawn(process.execPath, [MAIN, '--config', configPath], { cwd: PROJECT_ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  assert.equal(await waitFor(() => /hex-relay listening on http:\/\/127\.0\.0\.1:\d+/.test(stdout), 4000), true);
  child.stdin.end();
  await delay(300);
  assert.equal(child.exitCode, null);
  const health = await httpRequest(port, { path: '/v1/health' });
  assert.equal(health.status, 200);
  child.kill();
  await exited;
});

