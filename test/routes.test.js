import test from 'node:test';
import assert from 'node:assert/strict';
import { createRelayFixture, httpRequest, rawHttpRequest } from '../test-support/helpers.js';

test('non-allowlisted paths return 404 and are never forwarded upstream', async (t) => {
  const fixture = await createRelayFixture(t);
  const forbidden = [
    { method: 'GET', path: '/control' },
    { method: 'POST', path: '/v1/control' },
    { method: 'GET', path: '/dev/devices' },
    { method: 'POST', path: '/dev/reset' },
    { method: 'GET', path: '/dictations' },
    { method: 'GET', path: '/meetings/active' },
    { method: 'GET', path: '/models' },
    { method: 'POST', path: '/processing' },
    { method: 'GET', path: '/v1/transcriptions/extra' },
    { method: 'POST', path: '/v1/capabilities/extra' },
    { method: 'GET', path: '/v1/streams/stream_1' },
    { method: 'GET', path: '/v1/streams/stream_1/unknown' },
    { method: 'GET', path: '/v1/streams/stream_1/audio/extra' },
    { method: 'GET', path: '/v2/capabilities' },
    { method: 'GET', path: '/' },
    { method: 'GET', path: '/v1/healthz' },
    { method: 'GET', path: '/v1/health/' }
  ];

  for (const item of forbidden) {
    const response = await httpRequest(fixture.port, {
      method: item.method,
      path: item.path,
      headers: fixture.authHeaders()
    });
    assert.equal(response.status, 404, `${item.method} ${item.path}`);
    assert.equal(JSON.parse(response.text).error.code, 'bridge_route_not_found');
  }
  assert.equal(fixture.upstream.requests.length, 0);
});

test('malformed stream ids return 404 rather than reaching upstream or matching a method', async (t) => {
  const fixture = await createRelayFixture(t);
  const tooLong = 'a'.repeat(129);
  const malformed = [
    '/v1/streams//audio',
    '/v1/streams/-leading/audio',
    '/v1/streams/_leading/audio',
    '/v1/streams/bad%20id/audio',
    '/v1/streams/bad.id/audio',
    '/v1/streams/bad%2Fid/audio',
    `/v1/streams/${tooLong}/audio`,
    '/v1/streams/stream_1/%61udio',
    '/v1/streams/%2e%2e/events',
    '/v1/streams/./finish'
  ];

  for (const requestPath of malformed) {
    const response = await httpRequest(fixture.port, {
      method: 'POST',
      path: requestPath,
      headers: fixture.authHeaders()
    });
    assert.equal(response.status, 404, requestPath);
    assert.equal(JSON.parse(response.text).error.code, 'bridge_route_not_found');
  }
  assert.equal(fixture.upstream.requests.length, 0);
});

test('wrong methods on known routes return 405 with Allow and never forward', async (t) => {
  const fixture = await createRelayFixture(t);
  const cases = [
    { method: 'POST', path: '/v1/capabilities', allow: 'GET' },
    { method: 'DELETE', path: '/v1/capabilities', allow: 'GET' },
    { method: 'GET', path: '/v1/transcriptions', allow: 'POST' },
    { method: 'GET', path: '/v1/streams', allow: 'POST' },
    { method: 'GET', path: '/v1/streams/stream_1/audio', allow: 'POST' },
    { method: 'PUT', path: '/v1/streams/stream_1/audio', allow: 'POST' },
    { method: 'POST', path: '/v1/streams/stream_1/events', allow: 'GET' },
    { method: 'GET', path: '/v1/streams/stream_1/finish', allow: 'POST' },
    { method: 'GET', path: '/v1/streams/stream_1/heartbeat', allow: 'POST' },
    { method: 'GET', path: '/v1/streams/stream_1/cancel', allow: 'POST' }
  ];

  for (const item of cases) {
    const response = await httpRequest(fixture.port, {
      method: item.method,
      path: item.path,
      headers: fixture.authHeaders()
    });
    assert.equal(response.status, 405, `${item.method} ${item.path}`);
    assert.equal(response.headers.allow, item.allow);
    assert.equal(JSON.parse(response.text).error.code, 'bridge_method_not_allowed');
  }
  assert.equal(fixture.upstream.requests.length, 0);
});

test('query strings are rejected on routes that allow no query', async (t) => {
  const fixture = await createRelayFixture(t);
  const cases = [
    { method: 'GET', path: '/v1/capabilities?x=1' },
    { method: 'POST', path: '/v1/streams?x=1' },
    { method: 'POST', path: '/v1/streams/stream_1/audio?x=1' },
    { method: 'GET', path: '/v1/streams/stream_1/events?x=1' },
    { method: 'POST', path: '/v1/streams/stream_1/finish?x=1' },
    { method: 'POST', path: '/v1/streams/stream_1/heartbeat?x=1' },
    { method: 'POST', path: '/v1/streams/stream_1/cancel?x=1' }
  ];

  for (const item of cases) {
    const response = await httpRequest(fixture.port, {
      method: item.method,
      path: item.path,
      headers: fixture.authHeaders()
    });
    assert.equal(response.status, 400, `${item.method} ${item.path}`);
    assert.equal(JSON.parse(response.text).error.code, 'bridge_bad_request');
  }
  assert.equal(fixture.upstream.requests.length, 0);
});


test('network-path and backslash request targets are rejected before routing', async (t) => {
  const fixture = await createRelayFixture(t);
  const targets = [
    '//evil.example/v1/capabilities',
    '//evil.example/v1/health',
    '/v1\\capabilities',
    '/v1\\streams\\stream_1\\audio'
  ];

  for (const target of targets) {
    const raw = [
      `GET ${target} HTTP/1.1`,
      'Host: relay.test',
      'Authorization: Bearer ' + fixture.deviceToken,
      'Connection: close',
      '',
      ''
    ].join('\r\n');
    const response = await rawHttpRequest(fixture.port, raw);
    assert.equal(response.status, 400, target);
    assert.equal(JSON.parse(response.text).error.code, 'bridge_bad_request');
  }
  assert.equal(fixture.upstream.requests.length, 0);
});
