import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  closeServer,
  createRelayFixture,
  createUpstream,
  delay,
  getFreePort,
  httpRequest,
  listen,
  randomToken,
  writeDiscovery
} from '../test-support/helpers.js';

test('discovery is re-read before every request: port and token rotations take effect immediately', async (t) => {
  const up1 = await createUpstream();
  const up2 = await createUpstream();
  t.after(() => up1.close());
  t.after(() => up2.close());
  const fixture = await createRelayFixture(t, { upstream: up1, keepUpstream: true });

  const token1 = randomToken();
  const token2 = randomToken();
  const token3 = randomToken();

  writeDiscovery(fixture.discoveryFile, { port: up1.port, token: token1, host: '127.0.0.1', url: 'http://ignored.example' });
  const first = await httpRequest(fixture.port, { path: '/v1/capabilities', headers: fixture.authHeaders() });
  assert.equal(first.status, 200);
  assert.equal(up1.requests.length, 1);
  assert.equal(up2.requests.length, 0);
  assert.equal(up1.requests[0].method, 'GET');
  assert.equal(up1.requests[0].url, '/capabilities');
  assert.equal(up1.requests[0].headers.host, `127.0.0.1:${up1.port}`);
  assert.equal(up1.requests[0].headers.authorization, `Bearer ${token1}`);

  writeDiscovery(fixture.discoveryFile, { port: up2.port, token: token2 });
  const second = await httpRequest(fixture.port, { path: '/v1/capabilities', headers: fixture.authHeaders() });
  assert.equal(second.status, 200);
  assert.equal(up1.requests.length, 1);
  assert.equal(up2.requests.length, 1);
  assert.equal(up2.requests[0].headers.host, `127.0.0.1:${up2.port}`);
  assert.equal(up2.requests[0].headers.authorization, `Bearer ${token2}`);

  writeDiscovery(fixture.discoveryFile, { port: up2.port, token: token3 });
  const third = await httpRequest(fixture.port, { path: '/v1/capabilities', headers: fixture.authHeaders() });
  assert.equal(third.status, 200);
  assert.equal(up2.requests.length, 2);
  assert.equal(up2.requests[1].headers.authorization, `Bearer ${token3}`);
});

test('missing or invalid discovery returns generic 503 bridge JSON and touches no upstream', async (t) => {
  const fixture = await createRelayFixture(t);

  const invalidValues = [
    null,
    '{not json',
    JSON.stringify([]),
    JSON.stringify({ port: 0, token: 'x' }),
    JSON.stringify({ port: 65536, token: 'x' }),
    JSON.stringify({ port: '1234', token: 'x' }),
    JSON.stringify({ port: 1234, token: '' }),
    JSON.stringify({ port: 1234, token: 123 }),
    JSON.stringify({ port: 1234 })
  ];

  for (const value of invalidValues) {
    if (value === null) {
      writeDiscovery(fixture.discoveryFile, 'null');
    } else {
      writeDiscovery(fixture.discoveryFile, value);
    }
    const response = await httpRequest(fixture.port, {
      path: '/v1/capabilities',
      headers: fixture.authHeaders()
    });
    assert.equal(response.status, 503, String(value));
    assert.equal(JSON.parse(response.text).error.code, 'bridge_upstream_unavailable');
    assert.equal(response.text.includes(fixture.upstreamToken), false);
    assert.equal(response.text.includes('127.0.0.1'), false);
    assert.equal(response.text.includes(fixture.discoveryFile), false);
  }

  // Missing file as well.
  const fs = await import('node:fs');
  fs.rmSync(fixture.discoveryFile);
  const missing = await httpRequest(fixture.port, {
    path: '/v1/capabilities',
    headers: fixture.authHeaders()
  });
  assert.equal(missing.status, 503);
  assert.equal(JSON.parse(missing.text).error.code, 'bridge_upstream_unavailable');
  assert.equal(fixture.upstream.requests.length, 0);
});

test('connection refused before response headers returns 503 without leaking the Hex token', async (t) => {
  const fixture = await createRelayFixture(t);
  const deadPort = await getFreePort();
  const secretToken = randomToken();
  writeDiscovery(fixture.discoveryFile, { port: deadPort, token: secretToken });

  const response = await httpRequest(fixture.port, {
    path: '/v1/capabilities',
    headers: fixture.authHeaders()
  });
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_upstream_unavailable');
  assert.equal(response.text.includes(secretToken), false);
  assert.equal(response.text.includes(String(deadPort)), false);
  assert.equal(fixture.upstream.requests.length, 0);
});

test('a failed transcribed POST is not retried after its request body has been sent', async (t) => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on('error', () => {});
    socket.destroy();
  });
  await listen(server, '127.0.0.1', 0);
  t.after(() => closeServer(server));

  const fixture = await createRelayFixture(t);
  writeDiscovery(fixture.discoveryFile, {
    port: server.address().port,
    token: randomToken()
  });

  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: { ...fixture.authHeaders(), 'content-type': 'audio/wav' },
    body: Buffer.alloc(32 * 1024, 7)
  });

  assert.equal(response.status, 503);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_upstream_unavailable');
  await delay(150);
  assert.equal(connections, 1);
  assert.equal(fixture.upstream.requests.length, 0);
});
