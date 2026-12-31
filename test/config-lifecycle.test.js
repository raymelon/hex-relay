import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { loadConfig, normalizeConfig } from '../src/config.js';
import { createRelay } from '../src/server.js';
import {
  createUpstream,
  getFreePort,
  httpRequest,
  randomToken,
  sha256Hex,
  writeDiscovery
} from '../test-support/helpers.js';

function makeRawConfig(token = 'unit-token') {
  return {
    listen: { host: '127.0.0.1', port: 0 },
    hexDiscoveryFile: 'hex-discovery.json',
    devices: [
      {
        id: 'surface',
        tokenSha256: sha256Hex(token),
        enabled: true
      }
    ]
  };
}

test('config rejects non-loopback listens without TLS and accepts loopback or TLS-protected non-loopback', () => {
  for (const host of ['0.0.0.0', '::', '192.168.1.20', 'relay.example.test']) {
    const raw = makeRawConfig();
    raw.listen.host = host;
    assert.throws(() => normalizeConfig(raw, process.cwd()), /tls/i, host);
  }

  for (const host of ['127.0.0.1', '::1', 'localhost', 'LOCALHOST']) {
    const raw = makeRawConfig();
    raw.listen.host = host;
    const config = normalizeConfig(raw, process.cwd());
    assert.equal(config.listen.host, host);
    assert.equal(config.tls, null);
  }

  const withTls = makeRawConfig();
  withTls.listen.host = '192.168.1.20';
  withTls.tls = { certFile: 'cert.pem', keyFile: 'key.pem' };
  const config = normalizeConfig(withTls, process.cwd());
  assert.equal(config.listen.host, '192.168.1.20');
  assert.equal(config.tls.certFile, path.resolve(process.cwd(), 'cert.pem'));
  assert.equal(config.tls.keyFile, path.resolve(process.cwd(), 'key.pem'));
});

test('config defaults, path resolution, and example config loading', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'conf');
  fs.mkdirSync(nested);

  const raw = makeRawConfig();
  raw.hexDiscoveryFile = '../hex-discovery.json';
  raw.tls = { certFile: 'certs/cert.pem', keyFile: 'certs/key.pem' };
  const configFile = path.join(nested, 'relay.json');
  fs.writeFileSync(configFile, JSON.stringify(raw));

  const loaded = loadConfig(configFile);
  assert.equal(loaded.hexDiscoveryFile, path.resolve(dir, 'hex-discovery.json'));
  assert.equal(loaded.tls.certFile, path.resolve(nested, 'certs/cert.pem'));
  assert.equal(loaded.tls.keyFile, path.resolve(nested, 'certs/key.pem'));
  assert.deepEqual(loaded.allowedModels, ['parakeet_unified_en']);
  assert.deepEqual(loaded.limits, { uploadTimeoutMs: 30000, audioChunkTimeoutMs: 5000 });

  const example = JSON.parse(
    fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8')
  );
  example.listen = { host: '127.0.0.1', port: 0 };
  example.hexDiscoveryFile = 'discovery.json';
  example.devices = [
    {
      id: 'example-device',
      tokenSha256: sha256Hex('example-device-token'),
      enabled: true
    }
  ];
  const adjustedFile = path.join(dir, 'example-adjusted.json');
  fs.writeFileSync(adjustedFile, JSON.stringify(example));
  const exampleConfig = loadConfig(adjustedFile);
  assert.equal(exampleConfig.listen.host, '127.0.0.1');
  assert.equal(exampleConfig.hexDiscoveryFile, path.resolve(dir, 'discovery.json'));
  assert.equal(exampleConfig.devices.length, 1);
  assert.equal(exampleConfig.devices[0].enabled, true);
  assert.equal(exampleConfig.tls.certFile, path.resolve(dir, example.tls.certFile));
});

test('invalid configs fail fast', () => {
  const badConfigs = [];

  const add = (mutator) => {
    const raw = makeRawConfig();
    mutator(raw);
    badConfigs.push(raw);
  };

  add((raw) => { raw.listen = null; });
  add((raw) => { raw.listen.host = ''; });
  add((raw) => { raw.listen.port = -1; });
  add((raw) => { raw.listen.port = 70000; });
  add((raw) => { raw.listen.port = 1.5; });
  add((raw) => { raw.hexDiscoveryFile = ''; });
  add((raw) => { raw.devices = []; });
  add((raw) => { raw.devices[0].tokenSha256 = 'ABC'; });
  add((raw) => { raw.devices[0].tokenSha256 = 'A'.repeat(64); });
  add((raw) => { raw.devices[0].enabled = false; });
  add((raw) => { delete raw.devices[0].enabled; });
  add((raw) => { raw.devices.push({ ...raw.devices[0] }); });
  add((raw) => { raw.allowedModels = []; });
  add((raw) => { raw.allowedModels = ['']; });
  add((raw) => { raw.allowedModels = 'parakeet_unified_en'; });
  add((raw) => { raw.limits = { uploadTimeoutMs: 0, audioChunkTimeoutMs: 10 }; });
  add((raw) => { raw.limits = { uploadTimeoutMs: 10, audioChunkTimeoutMs: -1 }; });
  add((raw) => { raw.tls = { certFile: '', keyFile: 'key.pem' }; });
  add((raw) => { raw.tls = { certFile: 'cert.pem' }; });
  add((raw) => { raw.listen.host = '0.0.0.0'; });

  for (const raw of badConfigs) {
    assert.throws(() => normalizeConfig(raw, process.cwd()), /Invalid hex-relay config/);
  }
});

test('lifecycle: createRelay does not listen on creation, has required server timeouts, stops cleanly, and can restart on the same port', async (t) => {
  const upstream = await createUpstream();
  t.after(() => upstream.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-life-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await getFreePort();
  const deviceToken = randomToken();
  const discoveryFile = path.join(dir, 'discovery.json');
  writeDiscovery(discoveryFile, { port: upstream.port, token: randomToken() });

  const rawConfig = {
    listen: { host: '127.0.0.1', port },
    hexDiscoveryFile: discoveryFile,
    devices: [
      { id: 'restart-device', tokenSha256: sha256Hex(deviceToken), enabled: true }
    ]
  };

  const relay1 = createRelay(rawConfig, { configDir: dir });
  assert.equal(relay1.server, null);
  assert.equal(relay1.address(), null);
  assert.equal(relay1.port, null);

  const bound1 = await relay1.start();
  assert.equal(bound1.port, port);
  assert.equal(relay1.server.requestTimeout, 0);
  assert.equal(relay1.server.headersTimeout, 2000);
  await assert.rejects(() => relay1.start(), /already started/);

  const health1 = await httpRequest(port, { path: '/v1/health' });
  assert.equal(health1.status, 200);
  const capabilities1 = await httpRequest(port, {
    path: '/v1/capabilities',
    headers: { authorization: `Bearer ${deviceToken}` }
  });
  assert.equal(capabilities1.status, 200);
  assert.equal(upstream.requests.length, 1);

  await relay1.stop();
  await relay1.stop();

  const relay2 = createRelay(rawConfig, { configDir: dir });
  const bound2 = await relay2.start();
  assert.equal(bound2.port, port);
  const health2 = await httpRequest(port, { path: '/v1/health' });
  assert.equal(health2.status, 200);
  const capabilities2 = await httpRequest(port, {
    path: '/v1/capabilities',
    headers: { authorization: `Bearer ${deviceToken}` }
  });
  assert.equal(capabilities2.status, 200);
  assert.equal(upstream.requests.length, 2);
  await relay2.stop();
});

function httpsGet(port, requestPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'GET',
        headers,
        rejectUnauthorized: false,
        agent: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, text: body.toString('utf8') });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('optional TLS smoke test uses https when openssl is available', async (t) => {
  const probe = spawnSync('openssl', ['version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error || probe.status !== 0) {
    t.skip('openssl is not available');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-tls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const opensslConfig = path.join(dir, 'openssl.cnf');
  fs.writeFileSync(
    opensslConfig,
    [
      '[req]',
      'distinguished_name = dn',
      'x509_extensions = v3_req',
      'prompt = no',
      '',
      '[dn]',
      'CN = localhost',
      '',
      '[v3_req]',
      'subjectAltName = @alt_names',
      '',
      '[alt_names]',
      'DNS.1 = localhost',
      'IP.1 = 127.0.0.1',
      ''
    ].join('\n')
  );
  const gen = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyFile,
      '-out',
      certFile,
      '-days',
      '1',
      '-config',
      opensslConfig
    ],
    { encoding: 'utf8', timeout: 20000 }
  );
  if (gen.error || gen.status !== 0 || !fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    t.skip('openssl could not generate a test certificate');
    return;
  }

  const upstream = await createUpstream();
  t.after(() => upstream.close());
  const deviceToken = randomToken();
  const discoveryFile = path.join(dir, 'discovery.json');
  writeDiscovery(discoveryFile, { port: upstream.port, token: randomToken() });
  const relay = createRelay(
    {
      listen: { host: '127.0.0.1', port: 0 },
      tls: { certFile, keyFile },
      hexDiscoveryFile: discoveryFile,
      devices: [{ id: 'tls-device', tokenSha256: sha256Hex(deviceToken), enabled: true }]
    },
    { configDir: dir }
  );
  const bound = await relay.start();
  t.after(() => relay.stop());

  const health = await httpsGet(bound.port, '/v1/health');
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), {
    ok: true,
    service: 'hex-relay',
    version: '0.1.0'
  });

  const capabilities = await httpsGet(bound.port, '/v1/capabilities', {
    authorization: `Bearer ${deviceToken}`
  });
  assert.equal(capabilities.status, 200);
  assert.equal(upstream.requests.length, 1);
});


test('default allowedModels is copied per normalized config', () => {
  const first = normalizeConfig(makeRawConfig(), process.cwd());
  const second = normalizeConfig(makeRawConfig(), process.cwd());

  assert.deepEqual(first.allowedModels, ['parakeet_unified_en']);
  assert.notEqual(first.allowedModels, second.allowedModels);

  first.allowedModels.push('injected_model');
  assert.deepEqual(second.allowedModels, ['parakeet_unified_en']);
  assert.deepEqual(normalizeConfig(makeRawConfig(), process.cwd()).allowedModels, ['parakeet_unified_en']);
});

test('CORS allowedOrigins rejects wildcards and non-origin values and keeps explicit origins', () => {
  const badOrigins = [
    ['*'],
    ['https://*.example.test'],
    ['https://app.example.test/path'],
    ['https://user:pass@app.example.test'],
    ['ftp://app.example.test'],
    [''],
    [123]
  ];
  for (const origins of badOrigins) {
    const raw = makeRawConfig();
    raw.cors = { allowedOrigins: origins };
    assert.throws(() => normalizeConfig(raw, process.cwd()), /cors\.allowedOrigins|Invalid hex-relay config/);
  }
  const raw = makeRawConfig();
  raw.cors = { allowedOrigins: ['https://app.example.test', 'http://localhost:3000'] };
  const config = normalizeConfig(raw, process.cwd());
  assert.deepEqual(config.cors.allowedOrigins, ['https://app.example.test', 'http://localhost:3000']);
});
