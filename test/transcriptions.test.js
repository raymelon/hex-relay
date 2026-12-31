import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createRelayFixture,
  createUpstream,
  httpRequest,
  rawHttpRequest,
  readBody,
  randomToken
} from '../test-support/helpers.js';

test('transcription happy path streams the exact binary body, forwards allowed headers/query, and returns upstream status/headers/body', async (t) => {
  const responseBody = Buffer.from([0, 1, 2, 3, 254, 255, 10, 13, 0, 128]);
  const upstream = await createUpstream(async (req, res, record) => {
    await readBody(req, record);
    res.writeHead(201, {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, max-age=7',
      'x-hex-job': 'job-123',
      'x-remove-me': 'must-not-pass',
      'proxy-authenticate': 'Basic realm="upstream"',
      connection: 'x-remove-me'
    });
    res.end(responseBody);
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true });

  const audio = crypto.randomBytes(192 * 1024 + 37);
  const streamToken = randomToken();
  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en&language=en&process=1&timestamps=true',
    headers: {
      authorization: `Bearer ${fixture.deviceToken}`,
      cookie: 'session=must-not-forward',
      origin: 'http://client.invalid',
      'x-forwarded-for': '203.0.113.9',
      forwarded: 'for=203.0.113.9',
      'x-custom-client': 'must-not-forward',
      'content-type': 'audio/wav',
      accept: 'application/octet-stream',
      'x-hex-stream-token': streamToken
    },
    body: audio,
    timeout: 10000
  });

  assert.equal(response.status, 201);
  assert.deepEqual(response.body, responseBody);
  assert.equal(response.headers['content-type'], 'application/octet-stream');
  assert.equal(response.headers['cache-control'], 'private, max-age=7');
  assert.equal(response.headers['x-hex-job'], 'job-123');
  assert.equal(response.headers['x-remove-me'], undefined);
  assert.equal(response.headers['proxy-authenticate'], undefined);

  assert.equal(upstream.requests.length, 1);
  const forwarded = upstream.requests[0];
  assert.equal(forwarded.method, 'POST');
  assert.equal(
    forwarded.url,
    '/transcriptions?model=parakeet_unified_en&language=en&process=1&timestamps=true'
  );
  assert.deepEqual(forwarded.body, audio);
  assert.equal(forwarded.headers.host, `127.0.0.1:${upstream.port}`);
  assert.equal(forwarded.headers.authorization, `Bearer ${fixture.upstreamToken}`);
  assert.notEqual(forwarded.headers.authorization, `Bearer ${fixture.deviceToken}`);
  assert.equal(forwarded.headers['content-type'], 'audio/wav');
  assert.equal(forwarded.headers['content-length'], String(audio.length));
  assert.equal(forwarded.headers.accept, 'application/octet-stream');
  assert.equal(forwarded.headers['x-hex-stream-token'], streamToken);
  for (const stripped of [
    'cookie',
    'origin',
    'x-forwarded-for',
    'forwarded',
    'x-custom-client'
  ]) {
    assert.equal(forwarded.headers[stripped], undefined, `${stripped} must be stripped`);
  }
});

test('Hex HTTP error responses pass through with status, headers, and body unchanged', async (t) => {
  const upstreamErrorBody = JSON.stringify({ error: 'busy', detail: 'hex-owned error' });
  const upstream = await createUpstream(async (req, res, record) => {
    await readBody(req, record);
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '7',
      'x-hex-reason': 'busy'
    });
    res.end(upstreamErrorBody);
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true });

  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: { ...fixture.authHeaders(), 'content-type': 'audio/wav' },
    body: Buffer.from('RIFF')
  });

  assert.equal(response.status, 429);
  assert.equal(response.text, upstreamErrorBody);
  assert.equal(response.headers['content-type'], 'application/json');
  assert.equal(response.headers['retry-after'], '7');
  assert.equal(response.headers['x-hex-reason'], 'busy');
});

test('transcription length validation: missing, chunked, and zero length return 411; oversized declared length returns 413 without hitting upstream', async (t) => {
  const fixture = await createRelayFixture(t);

  const baseHeaders = [
    'POST /v1/transcriptions?model=parakeet_unified_en HTTP/1.1',
    'Host: relay.test',
    'Content-Type: audio/wav',
    'Authorization: Bearer ' + fixture.deviceToken,
    'Connection: keep-alive'
  ];

  const missing = await rawHttpRequest(fixture.port, [...baseHeaders, '', ''].join('\r\n'));
  assert.equal(missing.status, 411);
  assert.equal(JSON.parse(missing.text).error.code, 'bridge_length_required');

  const chunkedRaw = [
    ...baseHeaders,
    'Transfer-Encoding: chunked',
    '',
    '4',
    'RIFF',
    '0',
    '',
    ''
  ].join('\r\n');
  const chunked = await rawHttpRequest(fixture.port, chunkedRaw);
  assert.equal(chunked.status, 411);
  assert.equal(JSON.parse(chunked.text).error.code, 'bridge_length_required');

  const zero = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: { ...fixture.authHeaders(), 'content-type': 'audio/wav', 'content-length': '0' }
  });
  assert.equal(zero.status, 411);
  assert.equal(JSON.parse(zero.text).error.code, 'bridge_length_required');

  const oversizedRaw = [
    'POST /v1/transcriptions?model=parakeet_unified_en HTTP/1.1',
    'Host: relay.test',
    'Content-Type: audio/wav',
    'Authorization: Bearer ' + fixture.deviceToken,
    `Content-Length: ${67108865}`,
    'Connection: keep-alive',
    '',
    ''
  ].join('\r\n');
  const oversized = await rawHttpRequest(fixture.port, oversizedRaw);
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.text).error.code, 'bridge_payload_too_large');

  assert.equal(fixture.upstream.requests.length, 0);
});

test('transcription query validation rejects unknown, duplicate, missing, empty, and malformed queries with bridge errors', async (t) => {
  const fixture = await createRelayFixture(t);

  const badQueries = [
    '',
    '?language=en',
    '?model=',
    '?model=parakeet_unified_en&model=parakeet_unified_en',
    '?model=parakeet_unified_en&language=en&language=fr',
    '?model=parakeet_unified_en&extra=1',
    '?model=parakeet_unified_en&&language=en',
    '?model=parakeet_unified_en&language=%ZZ'
  ];

  for (const query of badQueries) {
    const response = await httpRequest(fixture.port, {
      method: 'POST',
      path: `/v1/transcriptions${query}`,
      headers: { ...fixture.authHeaders(), 'content-type': 'audio/wav' },
      body: Buffer.from('RIFF')
    });
    assert.equal(response.status, 400, query || '(empty query)');
    assert.equal(JSON.parse(response.text).error.code, 'bridge_bad_request');
  }

  const disallowed = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=not_allowed_model',
    headers: { ...fixture.authHeaders(), 'content-type': 'audio/wav' },
    body: Buffer.from('RIFF')
  });
  assert.equal(disallowed.status, 403);
  assert.equal(JSON.parse(disallowed.text).error.code, 'bridge_model_not_allowed');

  assert.equal(fixture.upstream.requests.length, 0);
});

test('transcription rejects a wrong Content-Type before upstream contact', async (t) => {
  const fixture = await createRelayFixture(t);
  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: { ...fixture.authHeaders(), 'content-type': 'application/octet-stream' },
    body: Buffer.from('RIFF')
  });
  assert.equal(response.status, 400);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_bad_request');

  const missingType = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: { ...fixture.authHeaders() },
    body: Buffer.from('RIFF')
  });
  assert.equal(missingType.status, 400);
  assert.equal(fixture.upstream.requests.length, 0);
});

test('raw invalid Content-Length values on transcription return 411 after auth, and overflowing numeric values return 413', async (t) => {
  const fixture = await createRelayFixture(t);

  const makeRaw = ({ authorized = true, lengthValue = 'abc' }) => [
    'POST /v1/transcriptions?model=parakeet_unified_en HTTP/1.1',
    'Host: relay.test',
    'Content-Type: audio/wav',
    ...(authorized ? ['Authorization: Bearer ' + fixture.deviceToken] : []),
    `Content-Length: ${lengthValue}`,
    'Connection: keep-alive',
    '',
    ''
  ].join('\r\n');

  const invalidAuthenticated = await rawHttpRequest(fixture.port, makeRaw({ lengthValue: 'abc' }));
  assert.equal(invalidAuthenticated.status, 411);
  assert.equal(JSON.parse(invalidAuthenticated.text).error.code, 'bridge_length_required');

  const negative = await rawHttpRequest(fixture.port, makeRaw({ lengthValue: '-1' }));
  assert.equal(negative.status, 411);
  assert.equal(JSON.parse(negative.text).error.code, 'bridge_length_required');

  const wrongAuth = await rawHttpRequest(fixture.port, makeRaw({ authorized: false, lengthValue: 'abc' }));
  assert.equal(wrongAuth.status, 401);
  assert.equal(wrongAuth.headers['www-authenticate'], 'Bearer');
  assert.equal(JSON.parse(wrongAuth.text).error.code, 'bridge_unauthorized');

  const overflowing = await rawHttpRequest(
    fixture.port,
    makeRaw({ lengthValue: '999999999999999999999999999999' })
  );
  assert.equal(overflowing.status, 413);
  assert.equal(JSON.parse(overflowing.text).error.code, 'bridge_payload_too_large');

  const nonBodyRoute = await rawHttpRequest(
    fixture.port,
    [
      'GET /v1/capabilities HTTP/1.1',
      'Host: relay.test',
      'Authorization: Bearer ' + fixture.deviceToken,
      'Content-Length: abc',
      'Connection: keep-alive',
      '',
      ''
    ].join('\r\n')
  );
  assert.equal(nonBodyRoute.status, 400);
  assert.equal(JSON.parse(nonBodyRoute.text).error.code, 'bridge_bad_request');

  assert.equal(fixture.upstream.requests.length, 0);
});
