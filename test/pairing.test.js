import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairingManager, createPairingStore, pairingHash, normalizePairingCode, sanitizeDeviceName } from '../src/pairing.js';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
function deterministic() { let i = 0; return (n) => Buffer.alloc(n, ++i); }
test('pairing code is one active typed code with expiry and one-time enrollment', () => {
  let clock = 1000; const m = createPairingManager({ ttlMs: 120000, maxAttempts: 5, now: () => clock, randomBytes: deterministic() });
  assert.equal(m.pending(), null);
  const p = m.start(); assert.match(p.code, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/); assert.equal(p.expiresAt, 121000); assert.equal(m.pending().code, p.code);
  const enrolled = m.enroll(p.code.toLowerCase().replace('-', ' '), '  Surface\t');
  assert.equal(enrolled.device.name, 'Surface'); assert.equal(enrolled.device.enabled, true); assert.match(enrolled.device.tokenSha256, /^[0-9a-f]{64}$/);
  assert.equal(enrolled.token.length, 43); assert.equal(m.pending(), null);
  assert.throws(() => m.enroll(p.code, 'Surface'), /No active pairing/);
});
test('wrong attempts are limited and expire the request', () => {
  let calls = 0; const m = createPairingManager({ maxAttempts: 3, randomBytes: deterministic(), now: () => 0 });
  const p = m.start(); for (let i = 0; i < 2; i += 1) assert.throws(() => m.enroll('000-000', 'bad'), /Invalid pairing code/);
  assert.equal(m.pending().attemptsRemaining, 1); assert.throws(() => m.enroll('000-000', 'bad'), /Invalid pairing code/); assert.equal(m.pending(), null);
  const fresh = m.start(); assert.ok(fresh && m.pending()); assert.throws(() => m.enroll('000-000', 'x'), /Invalid pairing code/);
});
test('expired codes fail and restart replaces prior code', () => {
  let clock = 0; const m = createPairingManager({ ttlMs: 10, now: () => clock, randomBytes: deterministic() });
  const a = m.start(); clock = 9; const b = m.start(); assert.notEqual(a.code, b.code); assert.equal(m.pending().code, b.code); clock = 20; assert.equal(m.pending(), null); assert.throws(() => m.enroll(b.code, 'x'), /No active pairing request/);
});
test('input normalization never invents accepted characters', () => {
  assert.equal(normalizePairingCode('ab-c 23!'), 'ABC23'); assert.equal(normalizePairingCode(null), ''); assert.equal(sanitizeDeviceName('\u0000\u0007'), 'Windows PC');
});


test('host approval fires, persists only hash, and returns token exactly once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-pairing-'));
  try {
    const configPath = path.join(dir, 'config.json'); const devices = [];
    fs.writeFileSync(configPath, JSON.stringify({ devices }));
    const store = createPairingStore({ runtimeDir: dir, configPath, now: () => 1000, sleep: async () => { const p = JSON.parse(fs.readFileSync(store.files.pending, 'utf8')); fs.writeFileSync(store.files.decision, JSON.stringify({ requestId: p.requestId, allow: true })); } });
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('ABC-234'), expiresAt: 5000 }));
    const result = await store.enroll('abc 234', 'Surface', devices);
    assert.match(result.token, /^[A-Za-z0-9_-]{43}$/); assert.equal(devices.length, 1); assert.equal(result.device.name, 'Surface'); assert.notEqual(result.device.tokenSha256, result.token);
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8')); assert.equal(persisted.devices[0].tokenSha256, result.device.tokenSha256); assert.equal(JSON.stringify(persisted).includes(result.token), false);
    assert.equal(fs.existsSync(store.files.state), false);
    assert.equal(JSON.parse(fs.readFileSync(store.files.result, 'utf8')).ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('re-pairing the same client updates its existing device instead of adding a duplicate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-pairing-'));
  try {
    const configPath = path.join(dir, 'config.json'); const devices = [];
    fs.writeFileSync(configPath, JSON.stringify({ devices }));
    const store = createPairingStore({ runtimeDir: dir, configPath, now: () => 1000, sleep: async () => { const p = JSON.parse(fs.readFileSync(store.files.pending, 'utf8')); fs.writeFileSync(store.files.decision, JSON.stringify({ requestId: p.requestId, allow: true })); } });
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('ABC-234'), expiresAt: 5000 }));
    const first = await store.enroll('ABC-234', 'Windows PC', devices, 'pc-same-machine-1234');
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('DEF-567'), expiresAt: 5000 }));
    const second = await store.enroll('DEF-567', 'Windows PC renamed', devices, 'pc-same-machine-1234');
    assert.equal(second.device.id, first.device.id);
    assert.notEqual(second.token, first.token);
    assert.notEqual(second.device.tokenSha256, first.device.tokenSha256);
    assert.equal(devices.length, 1);
    assert.equal(devices[0].name, 'Windows PC renamed');
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(persisted.devices.length, 1);
    assert.equal(persisted.devices[0].tokenSha256, second.device.tokenSha256);
    assert.match(persisted.devices[0].clientKeyHash, /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(persisted).includes('pc-same-machine-1234'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('denied approval issues no device or credential', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-pairing-'));
  try {
    const configPath = path.join(dir, 'config.json'); const devices = []; fs.writeFileSync(configPath, JSON.stringify({ devices }));
    const store = createPairingStore({ runtimeDir: dir, configPath, now: () => 1000, sleep: async () => { const p = JSON.parse(fs.readFileSync(store.files.pending, 'utf8')); fs.writeFileSync(store.files.decision, JSON.stringify({ requestId: p.requestId, allow: false })); } });
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('ABC234'), expiresAt: 5000 }));
    await assert.rejects(() => store.enroll('ABC-234', 'Surface', devices), /denied/); assert.equal(devices.length, 0); assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).devices, []); assert.equal(JSON.parse(fs.readFileSync(store.files.result, 'utf8')).denied, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('store rejects absent, expired and wrong codes without consuming approval', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-pairing-'));
  try {
    const configPath = path.join(dir, 'config.json'); const devices = []; fs.writeFileSync(configPath, JSON.stringify({ devices }));
    const store = createPairingStore({ runtimeDir: dir, configPath, now: () => 1000 }); await assert.rejects(() => store.enroll('ABC-234', 'Surface', devices), /No active/);
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('ABC234'), expiresAt: 1000 })); await assert.rejects(() => store.enroll('ABC-234', 'Surface', devices), /expired/);
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('ABC234'), expiresAt: 5000 })); await assert.rejects(() => store.enroll('222-222', 'Surface', devices), /Invalid/); assert.equal(devices.length, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('pairing page embeds the current public certificate for a local-only download', async () => {
  const { renderPairingPage } = await import('../src/pairing-page.js');
  const pem = Buffer.from('-----BEGIN CERTIFICATE-----\nFAKE-TEST-CERT\n-----END CERTIFICATE-----\n');
  const html = renderPairingPage(pem);
  assert.match(html, /<section id="trust">/);
  assert.match(html, /Step 1 — Trust the host certificate on this device/);
  assert.match(html, /Do not leave the default “Automatically select the certificate store”/);
  assert.match(html, /Trusted Root Certification Authorities/);
  assert.match(html, /Step 2 — Copy the API key into Orca/);
  assert.ok(html.indexOf('id="trust"') < html.indexOf('id="keybox"'), 'certificate trust must appear before API key');
  assert.match(html, /if\(trust\)trust\.style\.display='block'/);
  assert.match(html, /if\(keybox\)keybox\.style\.display='block'/);
  assert.match(html, /hexRelayClientId/);
  assert.match(html, /clientId:getClientId\(\)/);
  assert.doesNotMatch(html, /Surface/);
  assert.match(html, /value="Windows PC"/);
  const match = /id="cert" href="data:application\/x-x509-ca-cert;base64,([^"]+)"/.exec(html);
  assert.ok(match, 'certificate download must be an inline data URI');
  assert.deepEqual(Buffer.from(match[1], 'base64'), pem);
  assert.equal(html.includes('/pair/cert'), false);
  assert.equal(html.includes('__CERT_B64__'), false);
});

test('store locks out a code after the attempt limit and reports missing state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-pairing-'));
  try {
    const configPath = path.join(dir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({ devices: [] }));
    const store = createPairingStore({ runtimeDir: dir, configPath, now: () => 1000, maxAttempts: 3 });
    fs.writeFileSync(store.files.state, JSON.stringify({ codeHash: pairingHash('ABC234'), expiresAt: 5000 }));
    for (let i = 0; i < 3; i += 1) await assert.rejects(() => store.enroll('222-222', 'Surface', []), /Invalid or expired/);
    assert.equal(fs.existsSync(store.files.state), false);
    await assert.rejects(() => store.enroll('ABC-234', 'Surface', []), /No active pairing/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP pairing page, host approval, 401 before pairing, and bearer works after pairing', async () => {
  const { createRelay } = await import('../src/server.js');
  const { normalizeConfig } = await import('../src/config.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-pair-http-'));
  try {
    const configPath = path.join(dir, 'config.json');
    const raw = { listen: { host: '127.0.0.1', port: 0 }, hexDiscoveryFile: path.join(dir, 'hex-discovery.json'), devices: [], pairing: { enabled: true }, allowedModels: ['parakeet_unified_en'] };
    fs.writeFileSync(configPath, JSON.stringify(raw));
    const relay = createRelay(normalizeConfig(raw, dir), { configDir: dir, runtimeDir: dir, configPath, approvalTimeoutMs: 5000 });
    let bound;
    try {
      bound = await relay.start();
      const base = `http://127.0.0.1:${bound.port}`;
      const page = await fetch(base + '/pair');
      assert.equal(page.status, 200);
      const pageHtml = await page.text();
      assert.match(pageHtml, /Pair this device/);
      assert.doesNotMatch(pageHtml, /Surface/);
      assert.doesNotMatch(pageHtml, /id="trust"/);
      assert.doesNotMatch(pageHtml, /\/pair\/cert/);
      assert.match(pageHtml, /if\(trust\)trust\.style\.display='none'/);
      assert.match(pageHtml, /code\.addEventListener\('input'/);
      assert.match(pageHtml, /d\.slice\(0,3\)\+'-'\+d\.slice\(3\)/);
      assert.equal((await fetch(base + '/v1/models')).status, 401);

      fs.writeFileSync(path.join(dir, 'pairing-state.json'), JSON.stringify({ codeHash: pairingHash('ABC-234'), expiresAt: Date.now() + 60000 }));
      const badType = await fetch(base + '/pair/enroll', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ code: 'abc234', deviceName: 'Surface' }) });
      assert.equal(badType.status, 415);

      const enrollBody = JSON.stringify({ code: 'abc234', deviceName: 'Surface' });
      const enrolling = fetch(base + '/pair/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: enrollBody });
      for (let i = 0; i < 80 && !fs.existsSync(path.join(dir, 'pairing-pending.json')); i += 1) await new Promise((r) => setTimeout(r, 25));
      const pending = JSON.parse(fs.readFileSync(path.join(dir, 'pairing-pending.json'), 'utf8'));
      assert.equal(pending.deviceName, 'Surface');
      fs.writeFileSync(path.join(dir, 'pairing-decision.json'), JSON.stringify({ requestId: pending.requestId, allow: true }));
      const response = await enrolling;
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);

      const models = await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${body.token}` } });
      assert.equal(models.status, 200);
      const disk = fs.readFileSync(configPath, 'utf8');
      assert.equal(disk.includes(body.token), false);
      assert.equal(disk.includes(body.device.id), true);
      const saved = JSON.parse(disk);
      assert.match(saved.devices[0].pairedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.match(saved.devices[0].lastUsedAt, /^\d{4}-\d{2}-\d{2}T/);
      assert.equal(saved.devices[0].name, 'Surface');
      for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        if (fs.statSync(full).isFile()) assert.equal(fs.readFileSync(full, 'utf8').includes(body.token), false, `raw token leaked into ${name}`);
      }
      const replay = await fetch(base + '/pair/enroll', { method: 'POST', headers: { 'content-type': 'application/json' }, body: enrollBody });
      assert.equal(replay.status, 404);
    } finally {
      await relay.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
