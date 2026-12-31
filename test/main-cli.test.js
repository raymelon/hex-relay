import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { delay, httpRequest, randomToken, sha256Hex, waitFor } from '../test-support/helpers.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_RELATIVE = path.join('src', 'main.js');
const USAGE = 'Usage: node src/main.js --config <path>';
const BASE_ENV = process['env'];

function writeCliConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const deviceToken = randomToken();
  const configPath = path.join(dir, 'relay.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      listen: { host: '127.0.0.1', port: 0 },
      hexDiscoveryFile: path.join(dir, 'unused-discovery.json'),
      devices: [{ id: 'cli-device', tokenSha256: sha256Hex(deviceToken), enabled: true }]
    })
  );
  return configPath;
}

async function startCli(t, argv, overrides = {}) {
  const child = spawn(process.execPath, argv, {
    cwd: PROJECT_ROOT,
    env: Object.assign({}, BASE_ENV, overrides),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const stop = async () => {
    if (child.exitCode === null) child.kill();
    const stopped = await Promise.race([
      exited.then(() => true),
      delay(2000).then(() => false)
    ]);
    if (!stopped && child.exitCode === null) child.kill('SIGKILL');
    if (!stopped) await Promise.race([exited, delay(1000)]);
  };
  t.after(stop);

  const listening = /hex-relay listening on http:\/\/127\.0\.0\.1:(\d+)/;
  const ready = await waitFor(() => listening.test(stdout), 3000);
  if (!ready) {
    await stop();
    assert.fail(`relay did not report listening; stderr=${stderr}`);
  }
  return { child, port: Number(listening.exec(stdout)[1]), stdout, stderr, exited, stop };
}

test('importing src/main.js has no CLI or listen side effects', () => {
  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "await import('./src/main.js')"],
    { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 5000 }
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
});

test('CLI usage errors reject missing, empty, or unknown --config arguments even when env config is set', () => {
  const childEnv = Object.assign({}, BASE_ENV, {
    HEX_RELAY_CONFIG: path.join(PROJECT_ROOT, 'ignored-config.json')
  });
  const cases = [
    ['src/main.js', '--config'],
    ['src/main.js', '--config', '--bogus'],
    ['src/main.js', '--config='],
    ['src/main.js', '--unsupported']
  ];
  for (const args of cases) {
    const result = spawnSync(process.execPath, args, {
      cwd: PROJECT_ROOT,
      env: childEnv,
      encoding: 'utf8',
      timeout: 5000
    });
    assert.equal(result.error, undefined, args.join(' '));
    assert.equal(result.status, 1, args.join(' '));
    assert.ok(result.stderr.includes(USAGE), args.join(' '));
    assert.equal(result.stdout, '');
  }
});

test('CLI starts from --config <path>, serves local health, and can be terminated', async (t) => {
  const configPath = writeCliConfig(t);
  const cli = await startCli(t, [MAIN_RELATIVE, '--config', configPath]);

  const health = await httpRequest(cli.port, { path: '/v1/health' });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), {
    ok: true,
    service: 'hex-relay',
    version: '0.1.0'
  });

  await cli.stop();
  assert.notEqual(cli.child.exitCode === null && cli.child.signalCode === null, true);
});

test('CLI starts from HEX_RELAY_CONFIG when --config is absent', async (t) => {
  const configPath = writeCliConfig(t);
  const cli = await startCli(t, [MAIN_RELATIVE], { HEX_RELAY_CONFIG: configPath });

  const health = await httpRequest(cli.port, { path: '/v1/health' });
  assert.equal(health.status, 200);

  await cli.stop();
  assert.notEqual(cli.child.exitCode === null && cli.child.signalCode === null, true);
});
