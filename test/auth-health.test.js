import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRelayFixture, httpRequest, rawHttpRequest, randomToken, sha256Hex } from '../test-support/helpers.js';

test('GET /v1/health is local, unauthenticated, and does not touch discovery or upstream', async (t) => {
  const fixture = await createRelayFixture(t);
  fs.rmSync(fixture.discoveryFile);

  const response = await httpRequest(fixture.port, { path: '/v1/health' });

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text), {
    ok: true,
    service: 'hex-relay',
    version: '0.1.0'
  });
  assert.match(response.headers['content-type'], /^application\/json/);
  assert.equal(fixture.upstream.requests.length, 0);
});

test('missing device token is rejected with 401 before a declared request body is read', async (t) => {
  const fixture = await createRelayFixture(t);
  const raw = [
    'POST /v1/transcriptions?model=parakeet_unified_en HTTP/1.1',
    'Host: relay.test',
    'Content-Type: audio/wav',
    'Content-Length: 1048576',
    'Connection: keep-alive',
    '',
    ''
  ].join('\r\n');

  const response = await rawHttpRequest(fixture.port, raw);
  const parsed = JSON.parse(response.text);

  assert.equal(response.status, 401);
  assert.equal(response.headers['www-authenticate'], 'Bearer');
  assert.equal(parsed.error.code, 'bridge_unauthorized');
  assert.equal(fixture.upstream.requests.length, 0);
});

test('wrong, malformed, and disabled device credentials get 401 and never reach upstream', async (t) => {
  const disabledToken = randomToken();
  const fixture = await createRelayFixture(t, {
    configMutator(rawConfig) {
      rawConfig.devices.push({
        id: 'revoked-device',
        tokenSha256: sha256Hex(disabledToken),
        enabled: false
      });
    }
  });

  const wrongToken = randomToken();
  const cases = [
    { headers: { authorization: `Bearer ${wrongToken}` } },
    { headers: {} },
    { headers: { authorization: 'Basic dXNlcjpwYXNz' } },
    { headers: { authorization: `Bearer ${disabledToken}` } }
  ];

  for (const item of cases) {
    const response = await httpRequest(fixture.port, {
      path: '/v1/capabilities',
      headers: item.headers
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers['www-authenticate'], 'Bearer');
    assert.equal(JSON.parse(response.text).error.code, 'bridge_unauthorized');
    assert.equal(response.text.includes(wrongToken), false);
    assert.equal(response.text.includes(disabledToken), false);
    assert.equal(response.text.includes(fixture.deviceToken), false);
  }
  assert.equal(fixture.upstream.requests.length, 0);

  const allowed = await httpRequest(fixture.port, {
    path: '/v1/capabilities',
    headers: fixture.authHeaders()
  });
  assert.equal(allowed.status, 200);
  assert.equal(fixture.upstream.requests.length, 1);
});

test('non-GET /v1/health is not the unauthenticated health route', async (t) => {
  const fixture = await createRelayFixture(t);
  const unauthenticated = await httpRequest(fixture.port, { method: 'POST', path: '/v1/health' });
  assert.equal(unauthenticated.status, 401);

  const authenticated = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/health',
    headers: fixture.authHeaders()
  });
  assert.equal(authenticated.status, 405);
  assert.equal(authenticated.headers.allow, 'GET');
  assert.equal(JSON.parse(authenticated.text).error.code, 'bridge_method_not_allowed');
  assert.equal(fixture.upstream.requests.length, 0);
});
