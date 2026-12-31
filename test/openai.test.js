import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createRelayFixture,
  delay,
  httpRequest,
  randomToken,
  rawHttpRequest,
  readBody,
  waitFor
} from '../test-support/helpers.js';

const BOUNDARY = '----hexRelayOpenAITestBoundary';

function makeWav(payloadSize = 256) {
  const data = Buffer.alloc(payloadSize);
  for (let i = 0; i < payloadSize; i += 1) data[i] = (i * 37 + 11) & 0xff;
  const wav = Buffer.alloc(44 + payloadSize);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(36 + payloadSize, 4);
  wav.write('WAVE', 8, 'latin1');
  wav.write('fmt ', 12, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(payloadSize, 40);
  data.copy(wav, 44);
  return wav;
}

function fieldPart(name, value) {
  return Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
    'utf8'
  );
}

function filePart(data, { name = 'file', filename = 'audio.wav', contentType = 'audio/wav' } = {}) {
  const header = Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8'
  );
  return Buffer.concat([header, data, Buffer.from('\r\n', 'latin1')]);
}

function buildMultipart(parts, { closing = true, boundary = BOUNDARY } = {}) {
  const normalized = parts.map((part) => {
    if (Buffer.isBuffer(part)) return part;
    return Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`,
      'utf8'
    );
  });
  const chunks = [];
  // Convert boundary placeholders when a custom boundary is requested.
  for (const part of normalized) {
    if (boundary === BOUNDARY) {
      chunks.push(part);
    } else {
      chunks.push(Buffer.from(part.toString('latin1').split(BOUNDARY).join(boundary), 'latin1'));
    }
  }
  if (closing) chunks.push(Buffer.from(`--${boundary}--\r\n`, 'latin1'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`
  };
}

async function openAiFixture(t, options = {}) {
  const fixture = await createRelayFixture(t, options);
  const upstreamCalls = [];
  fixture.upstream.setHandler(async (req, res, record) => {
    const body = await readBody(req, record);
    upstreamCalls.push({ req, record, body });
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ transcript: 'Hello from Hex', durationMs: 123 }));
  });
  return { fixture, upstreamCalls };
}

test('GET /v1/models requires auth and returns an OpenAI list advertising parakeet_unified_en', async (t) => {
  const { fixture } = await openAiFixture(t);

  const missing = await httpRequest(fixture.port, { path: '/v1/models' });
  assert.equal(missing.status, 401);
  assert.equal(missing.headers['www-authenticate'], 'Bearer');
  assert.equal(JSON.parse(missing.text).error.code, 'bridge_unauthorized');

  const response = await httpRequest(fixture.port, {
    path: '/v1/models',
    headers: fixture.authHeaders()
  });
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^application\/json/);
  const body = JSON.parse(response.text);
  assert.equal(body.object, 'list');
  assert.ok(Array.isArray(body.data));
  const advertised = body.data.find((model) => model.id === 'parakeet_unified_en');
  assert.ok(advertised, 'parakeet_unified_en must be advertised');
  assert.equal(advertised.object, 'model');
  assert.equal(typeof advertised.created, 'number');
  assert.equal(typeof advertised.owned_by, 'string');
  assert.equal(fixture.upstream.requests.length, 0);

  const wrongMethod = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/models',
    headers: fixture.authHeaders()
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.allow, 'GET');
});

test('OpenAI transcription forwards only the raw WAV and mapped model, then rewrites Hex JSON', async (t) => {
  const { fixture, upstreamCalls } = await openAiFixture(t);
  const rawWav = makeWav(180);
  const multipart = buildMultipart([
    filePart(rawWav, { filename: 'sample.wav' }),
    { name: 'model', value: 'whisper-1' },
    { name: 'language', value: 'en' },
    { name: 'response_format', value: 'verbose_json' },
    { name: 'prompt', value: 'must not reach Hex' },
    { name: 'unsupported_field', value: 'ignored value' }
  ]);
  const privateToken = randomToken();
  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: {
      ...fixture.authHeaders(),
      'content-type': multipart.contentType,
      accept: 'application/json',
      origin: 'http://client.invalid',
      cookie: 'session=must-not-forward',
      'x-hex-stream-token': privateToken
    },
    body: multipart.body
  });

  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(response.text), { text: 'Hello from Hex', durationMs: 123 });
  assert.equal(response.headers['x-hex-stream-token'], undefined);

  assert.equal(upstreamCalls.length, 1);
  const call = upstreamCalls[0];
  assert.equal(call.req.method, 'POST');
  assert.equal(call.req.url, '/transcriptions?model=parakeet_unified_en');
  assert.deepEqual(call.body, rawWav);
  assert.equal(call.req.headers.host, `127.0.0.1:${fixture.upstream.port}`);
  assert.equal(call.req.headers.authorization, `Bearer ${fixture.upstreamToken}`);
  assert.notEqual(call.req.headers.authorization, `Bearer ${fixture.deviceToken}`);
  assert.equal(call.req.headers['content-type'], 'audio/wav');
  assert.equal(call.req.headers['content-length'], String(rawWav.length));
  assert.equal(call.req.headers.cookie, undefined);
  assert.equal(call.req.headers.origin, undefined);
  assert.equal(call.req.headers['x-hex-stream-token'], undefined);
  assert.equal(call.record.url.includes('prompt'), false);
});

test('OpenAI transcription accepts arbitrary client model names but maps strictly to the configured Hex model', async (t) => {
  const { fixture, upstreamCalls } = await openAiFixture(t, {
    configMutator(rawConfig) {
      rawConfig.allowedModels = ['custom_hex_model'];
    }
  });
  const wav = makeWav(64);
  const multipart = buildMultipart([
    filePart(wav),
    { name: 'model', value: '../../../control?model=evil&url=http://evil.invalid' }
  ]);

  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': multipart.contentType },
    body: multipart.body
  });
  assert.equal(response.status, 200);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(upstreamCalls[0].req.url, '/transcriptions?model=custom_hex_model');
  assert.deepEqual(upstreamCalls[0].body, wav);

  const models = await httpRequest(fixture.port, { path: '/v1/models', headers: fixture.authHeaders() });
  assert.deepEqual(JSON.parse(models.text).data.map((entry) => entry.id), ['custom_hex_model']);
});

test('OpenAI transcription preserves Hex error status and body without rewriting', async (t) => {
  const { fixture } = await openAiFixture(t);
  const errorBody = '{"error":"busy","detail":"hex-owned error"}';
  fixture.upstream.setHandler(async (req, res, record) => {
    await readBody(req, record);
    res.writeHead(503, {
      'content-type': 'application/json',
      'x-hex-reason': 'busy',
      'retry-after': '5'
    });
    res.end(errorBody);
  });
  const multipart = buildMultipart([
    filePart(makeWav(32)),
    { name: 'model', value: 'whisper-1' }
  ]);

  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': multipart.contentType },
    body: multipart.body
  });
  assert.equal(response.status, 503);
  assert.equal(response.text, errorBody);
  assert.equal(response.headers['x-hex-reason'], 'busy');
  assert.equal(response.headers['retry-after'], '5');
});

test('OpenAI transcription rejects missing, duplicate, wrong-type, and malformed multipart parts cleanly', async (t) => {
  const { fixture, upstreamCalls } = await openAiFixture(t);
  const wav = makeWav(64);

  const cases = [
    {
      label: 'missing model',
      multipart: buildMultipart([filePart(wav)])
    },
    {
      label: 'empty model',
      multipart: buildMultipart([filePart(wav), { name: 'model', value: '' }])
    },
    {
      label: 'duplicate model',
      multipart: buildMultipart([
        { name: 'model', value: 'whisper-1' },
        { name: 'model', value: 'whisper-1' },
        filePart(wav)
      ])
    },
    {
      label: 'missing file',
      multipart: buildMultipart([{ name: 'model', value: 'whisper-1' }])
    },
    {
      label: 'duplicate file',
      multipart: buildMultipart([filePart(wav), filePart(wav), { name: 'model', value: 'whisper-1' }])
    },
    {
      label: 'wrong file type',
      multipart: buildMultipart([
        filePart(wav, { contentType: 'application/octet-stream' }),
        { name: 'model', value: 'whisper-1' }
      ])
    },
    {
      label: 'missing closing boundary',
      multipart: buildMultipart([filePart(wav), { name: 'model', value: 'whisper-1' }], { closing: false })
    }
  ];

  for (const item of cases) {
    const response = await httpRequest(fixture.port, {
      method: 'POST',
      path: '/v1/audio/transcriptions',
      headers: { ...fixture.authHeaders(), 'content-type': item.multipart.contentType },
      body: item.multipart.body
    });
    assert.equal(response.status, 400, item.label);
    assert.equal(JSON.parse(response.text).error.code, 'bridge_bad_request', item.label);
  }

  const badBoundary = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': 'multipart/form-data' },
    body: Buffer.from('--x--\r\n')
  });
  assert.equal(badBoundary.status, 400);

  const wrongContentType = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': 'application/pdf' },
    body: Buffer.from('%PDF')
  });
  assert.equal(wrongContentType.status, 400);

  assert.equal(upstreamCalls.length, 0);
  assert.equal(fixture.upstream.requests.length, 0);
});

test('OpenAI transcription auth and size validation reject before reading or contacting upstream', async (t) => {
  const { fixture } = await openAiFixture(t);
  const multipart = buildMultipart([filePart(makeWav(32)), { name: 'model', value: 'whisper-1' }]);

  const unauthorized = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { 'content-type': multipart.contentType },
    body: multipart.body
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers['www-authenticate'], 'Bearer');

  const oversized = await rawHttpRequest(
    fixture.port,
    [
      'POST /v1/audio/transcriptions HTTP/1.1',
      'Host: relay.test',
      'Authorization: Bearer ' + fixture.deviceToken,
      `Content-Type: ${multipart.contentType}`,
      `Content-Length: ${67108865}`,
      'Connection: keep-alive',
      '',
      ''
    ].join('\r\n')
  );
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.text).error.code, 'bridge_payload_too_large');

  const missingLength = await rawHttpRequest(
    fixture.port,
    [
      'POST /v1/audio/transcriptions HTTP/1.1',
      'Host: relay.test',
      'Authorization: Bearer ' + fixture.deviceToken,
      `Content-Type: ${multipart.contentType}`,
      'Connection: keep-alive',
      '',
      ''
    ].join('\r\n')
  );
  assert.equal(missingLength.status, 411);
  assert.equal(JSON.parse(missingLength.text).error.code, 'bridge_length_required');

  assert.equal(fixture.upstream.requests.length, 0);
});

test('OpenAI transcription accepts a chunked multipart request and large valid-WAV streaming', async (t) => {
  const { fixture, upstreamCalls } = await openAiFixture(t);
  const smallMultipart = buildMultipart([
    { name: 'model', value: 'whisper-1' },
    filePart(makeWav(96))
  ]);

  const chunkedResult = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'POST',
        path: '/v1/audio/transcriptions',
        headers: {
          ...fixture.authHeaders(),
          'content-type': smallMultipart.contentType
        },
        agent: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.write(smallMultipart.body.subarray(0, 17));
    req.write(smallMultipart.body.subarray(17, 53));
    req.end(smallMultipart.body.subarray(53));
  });
  assert.equal(chunkedResult.status, 200);
  assert.deepEqual(JSON.parse(chunkedResult.text), { text: 'Hello from Hex', durationMs: 123 });

  const largeWav = makeWav(1536 * 1024);
  const largeMultipart = buildMultipart([
    filePart(largeWav, { filename: 'large.wav' }),
    { name: 'model', value: 'gpt-4o-transcribe' }
  ]);
  const largeResponse = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': largeMultipart.contentType },
    body: largeMultipart.body,
    timeout: 10000
  });
  assert.equal(largeResponse.status, 200);
  assert.deepEqual(JSON.parse(largeResponse.text), { text: 'Hello from Hex', durationMs: 123 });
  assert.equal(upstreamCalls.length, 2);
  assert.deepEqual(upstreamCalls[1].body, largeWav);
  assert.equal(upstreamCalls[1].req.url, '/transcriptions?model=parakeet_unified_en');
});

test('OpenAI transcription upload timeout returns 408 for a stalled multipart upload', async (t) => {
  const { fixture } = await openAiFixture(t, { uploadTimeoutMs: 120 });
  const contentType = `multipart/form-data; boundary=${BOUNDARY}`;

  let responseStatus = 0;
  let responseText = '';
  let closed = false;
  const responsePromise = new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'POST',
        path: '/v1/audio/transcriptions',
        headers: {
          ...fixture.authHeaders(),
          'content-type': contentType,
          'content-length': '1000'
        },
        agent: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          responseStatus = res.statusCode;
          responseText = Buffer.concat(chunks).toString('utf8');
          resolve();
        });
        res.on('error', (error) => {
          closed = true;
          reject(error);
        });
      }
    );
    req.on('error', () => {
      closed = true;
    });
    req.write(Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n`, 'utf8'));
  });

  await responsePromise;
  assert.equal(responseStatus, 408);
  assert.equal(JSON.parse(responseText).error.code, 'bridge_upload_timeout');
  assert.equal(fixture.upstream.requests.length, 0);
});

test('OpenAI transcription does not cut off slow Hex inference after upload completes', async (t) => {
  const { fixture } = await openAiFixture(t, { uploadTimeoutMs: 80 });
  fixture.upstream.setHandler(async (req, res, record) => {
    await readBody(req, record);
    await delay(240);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ transcript: 'slow but complete', durationMs: 9, extra: 'ignored' }));
  });
  const multipart = buildMultipart([filePart(makeWav(80)), { name: 'model', value: 'whisper-1' }]);
  const started = Date.now();
  const response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': multipart.contentType },
    body: multipart.body,
    timeout: 3000
  });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.text), { text: 'slow but complete', durationMs: 9 });
  assert.ok(Date.now() - started >= 200);
});

test('OpenAI CORS is disabled by default and configurable with exact origins only', async (t) => {
  const defaultFixture = await createRelayFixture(t);
  const defaultResponse = await httpRequest(defaultFixture.port, {
    path: '/v1/models',
    headers: { ...defaultFixture.authHeaders(), origin: 'https://app.example.test' }
  });
  assert.equal(defaultResponse.status, 200);
  assert.equal(defaultResponse.headers['access-control-allow-origin'], undefined);

  const corsFixture = await createRelayFixture(t, {
    configMutator(rawConfig) {
      rawConfig.cors = { allowedOrigins: ['https://app.example.test'] };
    }
  });
  const allowed = await httpRequest(corsFixture.port, {
    path: '/v1/models',
    headers: { ...corsFixture.authHeaders(), origin: 'https://app.example.test' }
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['access-control-allow-origin'], 'https://app.example.test');
  assert.match(allowed.headers.vary, /Origin/);

  const disallowed = await httpRequest(corsFixture.port, {
    path: '/v1/models',
    headers: { ...corsFixture.authHeaders(), origin: 'https://evil.example.test' }
  });
  assert.equal(disallowed.status, 200);
  assert.equal(disallowed.headers['access-control-allow-origin'], undefined);

  const preflight = await httpRequest(corsFixture.port, {
    method: 'OPTIONS',
    path: '/v1/audio/transcriptions',
    headers: {
      origin: 'https://app.example.test',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'https://app.example.test');
  assert.match(preflight.headers['access-control-allow-methods'], /POST/);
  assert.match(preflight.headers['access-control-allow-headers'], /Authorization/);
  assert.notEqual(preflight.headers['access-control-allow-origin'], '*');

  const corsUnauthorized = await httpRequest(corsFixture.port, {
    path: '/v1/models',
    headers: { origin: 'https://app.example.test' }
  });
  assert.equal(corsUnauthorized.status, 401);
  assert.equal(corsUnauthorized.headers['access-control-allow-origin'], 'https://app.example.test');

  const existingRoute = await httpRequest(corsFixture.port, {
    path: '/v1/capabilities',
    headers: { ...corsFixture.authHeaders(), origin: 'https://app.example.test' }
  });
  assert.equal(existingRoute.status, 200);
  assert.equal(existingRoute.headers['access-control-allow-origin'], undefined);
});

test('OpenAI transcription rejects invalid upstream success JSON and upstream connection failures as bridge errors', async (t) => {
  const { fixture } = await openAiFixture(t, { uploadTimeoutMs: 500 });
  fixture.upstream.setHandler(async (req, res, record) => {
    await readBody(req, record);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ notTranscript: true }));
  });
  let multipart = buildMultipart([filePart(makeWav(32)), { name: 'model', value: 'whisper-1' }]);
  let response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': multipart.contentType },
    body: multipart.body
  });
  assert.equal(response.status, 502);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_upstream_unavailable');

  const fs = await import('node:fs');
  fs.rmSync(fixture.discoveryFile);
  multipart = buildMultipart([filePart(makeWav(32)), { name: 'model', value: 'whisper-1' }]);
  response = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/audio/transcriptions',
    headers: { ...fixture.authHeaders(), 'content-type': multipart.contentType },
    body: multipart.body
  });
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_upstream_unavailable');
  assert.equal(response.text.includes(fixture.upstreamToken), false);
});


