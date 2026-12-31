import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRelay } from '../src/server.js';
import { normalizeConfig } from '../src/config.js';

const helperPath = fileURLToPath(new URL('../scripts/pair-device.ps1', import.meta.url));
const managePath = fileURLToPath(new URL('../scripts/manage-devices.ps1', import.meta.url));
const powershell = 'powershell.exe';
const windowsOnly = { skip: process.platform !== 'win32' };

function stripAnsi(value) {
  return value.replace(/\x1b\[[0-9;]*m/g, '');
}

async function waitFor(readOutput, pattern, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = pattern.exec(stripAnsi(readOutput()));
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for ${pattern}`);
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return file;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`Timed out waiting for ${path.basename(file)}`);
}

async function startPairing(decision = 'allow') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-host-'));
  const configPath = path.join(dir, 'config.json');
  const raw = {
    listen: { host: '127.0.0.1', port: 0 },
    hexDiscoveryFile: path.join(dir, 'hex-discovery.json'),
    devices: [],
    pairing: { enabled: true },
    allowedModels: ['parakeet_unified_en']
  };
  fs.writeFileSync(configPath, JSON.stringify(raw));
  const relay = createRelay(normalizeConfig(raw, dir), { configDir: dir, runtimeDir: dir, configPath, approvalTimeoutMs: 6000 });
  const bound = await relay.start();
  let output = '';
  const child = spawn(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-Root', dir, '-LifetimeSeconds', '30', '-TestDecision', decision], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return {
    dir, configPath, relay, bound, child, exited,
    output: () => output,
    async cleanup() {
      if (child.exitCode === null) child.kill();
      await relay.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('host pairing helper approves a Surface and cleans up handshake files', windowsOnly, async () => {
  const ctx = await startPairing();
  try {
    const match = await waitFor(ctx.output, /Pairing code:\s+([A-Z2-9]{3}-[A-Z2-9]{3})/);
    const code = match[1];
    await waitFor(ctx.output, /https:\/\/127\.0\.0\.1:0\/pair/);
    const enrolling = fetch(`http://127.0.0.1:${ctx.bound.port}/pair/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, deviceName: 'Surface' })
    });
    const pending = JSON.parse(fs.readFileSync(await waitForFile(path.join(ctx.dir, 'pairing-pending.json')), 'utf8'));
    assert.equal(pending.deviceName, 'Surface');
    const response = await enrolling;
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(await ctx.exited, 0);
    assert.match(stripAnsi(ctx.output()), /Paired: Surface/);
    for (const name of ['pairing-state.json', 'pairing-pending.json', 'pairing-decision.json', 'pairing-result.json']) {
      assert.equal(fs.existsSync(path.join(ctx.dir, name)), false, `${name} should be cleaned up`);
    }
    const config = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
    assert.equal(config.devices.length, 1);
    assert.equal(config.devices[0].name, 'Surface');
    assert.equal(JSON.stringify(config).includes(body.token), false);
  } finally {
    await ctx.cleanup();
  }
});

test('host pairing helper denial exits nonzero and enrolls nobody', windowsOnly, async () => {
  const ctx = await startPairing('deny');
  try {
    const match = await waitFor(ctx.output, /Pairing code:\s+([A-Z2-9]{3}-[A-Z2-9]{3})/);
    const enrolling = fetch(`http://127.0.0.1:${ctx.bound.port}/pair/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: match[1], deviceName: 'Intruder' })
    });
    const pending = JSON.parse(fs.readFileSync(await waitForFile(path.join(ctx.dir, 'pairing-pending.json')), 'utf8'));
    assert.equal(pending.deviceName, 'Intruder');
    const response = await enrolling;
    assert.equal(response.status, 403);
    assert.equal(await ctx.exited, 1);
    assert.match(stripAnsi(ctx.output()), /Pairing was denied/);
    const config = JSON.parse(fs.readFileSync(ctx.configPath, 'utf8'));
    assert.deepEqual(config.devices, []);
    assert.equal(fs.existsSync(path.join(ctx.dir, 'pairing-state.json')), false);
  } finally {
    await ctx.cleanup();
  }
});

test('paired device list hides hashes and revoke disables only the selected credential', windowsOnly, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-manage-'));
  const configPath = path.join(dir, 'config.json');
  const tokenKeep = 'keep-device-token-value';
  const tokenDrop = 'drop-device-token-value';
  const hash = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
  const raw = {
    listen: { host: '127.0.0.1', port: 0 },
    hexDiscoveryFile: path.join(dir, 'hex-discovery.json'),
    devices: [
      { id: 'device-keep', name: 'Surface', tokenSha256: hash(tokenKeep), enabled: true, pairedAt: '2026-12-29T08:00:00.000Z' },
      { id: 'device-drop', name: 'Old Surface', tokenSha256: hash(tokenDrop), enabled: true, pairedAt: '2026-12-28T08:00:00.000Z' }
    ],
    pairing: { enabled: true },
    allowedModels: ['parakeet_unified_en']
  };
  fs.writeFileSync(configPath, JSON.stringify(raw));
  let relay = createRelay(normalizeConfig(raw, dir), { runtimeDir: dir, configPath });
  try {
    let bound = await relay.start();
    let base = `http://127.0.0.1:${bound.port}`;
    assert.equal((await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${tokenDrop}` } })).status, 200);
    const afterUse = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.match(afterUse.devices.find((device) => device.id === 'device-drop').lastUsedAt, /^\d{4}-\d{2}-\d{2}T/);
    await relay.stop();

    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', managePath, '-Root', dir];
    const listed = spawnSync(powershell, [...args, '-List'], { encoding: 'utf8', timeout: 15000 });
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /1\. Surface \[device-keep\] enabled=true/);
    assert.match(listed.stdout, /2\. Old Surface \[device-drop\] enabled=true/);
    assert.match(listed.stdout, /last-used=\d{4}-\d{2}-\d{2}/);
    assert.equal(listed.stdout.includes(hash(tokenKeep)), false);
    assert.equal(listed.stdout.includes(hash(tokenDrop)), false);

    const revoked = spawnSync(powershell, [...args, '-RevokeId', 'device-drop'], { encoding: 'utf8', timeout: 15000 });
    assert.equal(revoked.status, 0, revoked.stderr);
    assert.match(revoked.stdout, /Revoked device-drop/);
    const updated = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.deepEqual(updated.devices.map((device) => device.id), ['device-keep']);
    assert.deepEqual(updated.pairing, { enabled: true });

    relay = createRelay(normalizeConfig(updated, dir), { runtimeDir: dir, configPath });
    bound = await relay.start();
    base = `http://127.0.0.1:${bound.port}`;
    assert.equal((await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${tokenDrop}` } })).status, 401);
    assert.equal((await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${tokenKeep}` } })).status, 200);
  } finally {
    await relay.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
