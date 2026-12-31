import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createRelayFixture,
  createUpstream,
  httpRequest,
  rawHttpRequest,
  readBody,
  randomToken,
  waitFor
} from '../test-support/helpers.js';

test('stream create/audio/finish/heartbeat/cancel forward methods, bodies, paths, and x-hex-stream-token', async (t) => {
  const fixture = await createRelayFixture(t);
  const streamToken = randomToken();

  const createBody = Buffer.from(JSON.stringify({ sampleRate: 16000 }));
  const create = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams',
    headers: fixture.authHeaders({
      'content-type': 'application/json; charset=utf-8',
      'x-hex-stream-token': streamToken
    }),
    body: createBody
  });
  assert.equal(create.status, 200);
  assert.equal(fixture.upstream.requests.length, 1);
  assert.equal(fixture.upstream.requests[0].method, 'POST');
  assert.equal(fixture.upstream.requests[0].url, '/streams');
  assert.deepEqual(fixture.upstream.requests[0].body, createBody);
  assert.equal(fixture.upstream.requests[0].headers['x-hex-stream-token'], streamToken);
  assert.equal(fixture.upstream.requests[0].headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(fixture.upstream.requests[0].headers['content-length'], String(createBody.length));

  const pcm = Buffer.from([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
  const audio = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/stream_001/audio',
    headers: fixture.authHeaders({
      'x-hex-stream-token': streamToken
    }),
    body: pcm
  });
  assert.equal(audio.status, 200);
  assert.equal(fixture.upstream.requests.length, 2);
  const audioReq = fixture.upstream.requests[1];
  assert.equal(audioReq.method, 'POST');
  assert.equal(audioReq.url, '/streams/stream_001/audio');
  assert.deepEqual(audioReq.body, pcm);
  assert.equal(audioReq.headers['x-hex-stream-token'], streamToken);
  assert.equal(audioReq.headers['content-length'], String(pcm.length));

  const finishBody = Buffer.from('{"final":true}');
  const finish = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/stream_001/finish',
    headers: fixture.authHeaders({
      'content-type': 'application/json',
      'x-hex-stream-token': streamToken
    }),
    body: finishBody
  });
  assert.equal(finish.status, 200);
  assert.equal(fixture.upstream.requests.length, 3);
  const finishReq = fixture.upstream.requests[2];
  assert.equal(finishReq.method, 'POST');
  assert.equal(finishReq.url, '/streams/stream_001/finish');
  assert.deepEqual(finishReq.body, finishBody);
  assert.equal(finishReq.headers['x-hex-stream-token'], streamToken);
  assert.equal(finishReq.headers['content-length'], String(finishBody.length));

  const heartbeat = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/stream_001/heartbeat',
    headers: fixture.authHeaders({ 'x-hex-stream-token': streamToken })
  });
  assert.equal(heartbeat.status, 200);
  assert.equal(fixture.upstream.requests.length, 4);
  const heartbeatReq = fixture.upstream.requests[3];
  assert.equal(heartbeatReq.method, 'POST');
  assert.equal(heartbeatReq.url, '/streams/stream_001/heartbeat');
  assert.equal(heartbeatReq.body.length, 0);
  assert.equal(heartbeatReq.headers['x-hex-stream-token'], streamToken);
  assert.equal(heartbeatReq.headers['content-length'], '0');

  const cancelBody = Buffer.from('{}');
  const cancel = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/stream_001/cancel',
    headers: fixture.authHeaders({
      'content-type': 'application/json',
      'x-hex-stream-token': streamToken
    }),
    body: cancelBody
  });
  assert.equal(cancel.status, 200);
  assert.equal(fixture.upstream.requests.length, 5);
  const cancelReq = fixture.upstream.requests[4];
  assert.equal(cancelReq.method, 'POST');
  assert.equal(cancelReq.url, '/streams/stream_001/cancel');
  assert.deepEqual(cancelReq.body, cancelBody);
  assert.equal(cancelReq.headers['x-hex-stream-token'], streamToken);
});

test('stream events SSE forwards headers and chunks immediately and stays open until upstream ends', async (t) => {
  let upstreamRes = null;
  const upstream = await createUpstream((req, res, record) => {
    record.sse = true;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-hex-stream-event': 'ready'
    });
    res.flushHeaders();
    upstreamRes = res;
    res.write('data: first\n\n');
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true });
  const streamToken = randomToken();

  let clientRes = null;
  let responseDone = false;
  let responseError = null;
  const received = [];

  const responsePromise = new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'GET',
        path: '/v1/streams/sse-stream/events',
        headers: fixture.authHeaders({
          accept: 'text/event-stream',
          'x-hex-stream-token': streamToken
        }),
        agent: false
      },
      (res) => {
        clientRes = res;
        resolve(res);
        res.on('data', (chunk) => received.push(chunk));
        res.on('end', () => {
          responseDone = true;
        });
        res.on('error', (error) => {
          responseError = error;
        });
      }
    );
    req.on('error', reject);
    req.end();
  });

  const res = await responsePromise;
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.equal(res.headers['x-hex-stream-event'], 'ready');

  assert.equal(
    await waitFor(() => Buffer.concat(received).toString('utf8').includes('data: first'), 1500),
    true
  );
  assert.equal(responseDone, false, 'SSE response must remain open while upstream remains open');
  assert.equal(upstream.requests.length, 1);
  assert.equal(upstream.requests[0].method, 'GET');
  assert.equal(upstream.requests[0].url, '/streams/sse-stream/events');
  assert.equal(upstream.requests[0].headers['x-hex-stream-token'], streamToken);
  assert.equal(upstream.requests[0].headers.accept, 'text/event-stream');

  upstreamRes.write('data: second\n\n');
  assert.equal(
    await waitFor(() => Buffer.concat(received).toString('utf8').includes('data: second'), 1500),
    true
  );
  assert.equal(responseDone, false);

  upstreamRes.end();
  assert.equal(await waitFor(() => responseDone, 1500), true);
  assert.equal(responseError, null);
  assert.equal(Buffer.concat(received).toString('utf8'), 'data: first\n\ndata: second\n\n');
  if (clientRes && !clientRes.complete) clientRes.destroy();
});

test('audio chunk limits return 411 for missing length and 413 for oversized declarations without upstream contact', async (t) => {
  const fixture = await createRelayFixture(t);

  const missingRaw = [
    'POST /v1/streams/chunk-stream/audio HTTP/1.1',
    'Host: relay.test',
    'Authorization: Bearer ' + fixture.deviceToken,
    'Connection: keep-alive',
    '',
    ''
  ].join('\r\n');
  const missing = await rawHttpRequest(fixture.port, missingRaw);
  assert.equal(missing.status, 411);
  assert.equal(JSON.parse(missing.text).error.code, 'bridge_length_required');

  const zero = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/chunk-stream/audio',
    headers: fixture.authHeaders({ 'content-length': '0' })
  });
  assert.equal(zero.status, 411);

  const oversizedRaw = [
    'POST /v1/streams/chunk-stream/audio HTTP/1.1',
    'Host: relay.test',
    'Authorization: Bearer ' + fixture.deviceToken,
    'Content-Length: 262145',
    'Connection: keep-alive',
    '',
    ''
  ].join('\r\n');
  const oversized = await rawHttpRequest(fixture.port, oversizedRaw);
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.text).error.code, 'bridge_payload_too_large');

  assert.equal(fixture.upstream.requests.length, 0);
});

test('stream JSON body limits and content type are enforced', async (t) => {
  const fixture = await createRelayFixture(t);

  const missingLength = await rawHttpRequest(
    fixture.port,
    [
      'POST /v1/streams HTTP/1.1',
      'Host: relay.test',
      'Authorization: Bearer ' + fixture.deviceToken,
      'Content-Type: application/json',
      'Connection: keep-alive',
      '',
      ''
    ].join('\r\n')
  );
  assert.equal(missingLength.status, 411);

  const oversized = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams',
    headers: fixture.authHeaders({ 'content-type': 'application/json' }),
    body: Buffer.alloc(1025, 0x20)
  });
  assert.equal(oversized.status, 413);
  assert.equal(JSON.parse(oversized.text).error.code, 'bridge_payload_too_large');

  const badType = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams',
    headers: fixture.authHeaders({ 'content-type': 'text/plain' }),
    body: Buffer.from('{}')
  });
  assert.equal(badType.status, 400);
  assert.equal(JSON.parse(badType.text).error.code, 'bridge_bad_request');

  const optionalTooLarge = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/stream_1/finish',
    headers: fixture.authHeaders({ 'content-type': 'application/json' }),
    body: Buffer.alloc(1025, 0x20)
  });
  assert.equal(optionalTooLarge.status, 413);

  const optionalBadType = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/stream_1/heartbeat',
    headers: fixture.authHeaders({ 'content-type': 'text/plain' }),
    body: Buffer.from('{}')
  });
  assert.equal(optionalBadType.status, 400);

  assert.equal(fixture.upstream.requests.length, 0);
});
