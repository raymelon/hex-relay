import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import {
  closeServer,
  createRelayFixture,
  createUpstream,
  delay,
  httpRequest,
  listen,
  randomToken,
  readBody,
  waitFor,
  writeDiscovery
} from '../test-support/helpers.js';

function waitForDrain(stream, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('drain', onDrain);
      stream.off('close', onClose);
      stream.off('error', onClose);
      resolve(value);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    stream.once('drain', onDrain);
    stream.once('close', onClose);
    stream.once('error', onClose);
  });
}

function startPartialUpload(port, options) {
  return new Promise((resolve, reject) => {
    let gotResponse = false;
    let settled = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: options.path,
        headers: options.headers,
        agent: false
      },
      (res) => {
        gotResponse = true;
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: body.toString('utf8'),
            req,
            res
          });
        });
      }
    );

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      reject(new Error('partial upload did not receive a response in time'));
    }, 3000);

    req.on('error', (error) => {
      if (!gotResponse && !settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });

    req.write(options.partialBody || Buffer.from('RIFF'));
  });
}

test('transcription upload timeout returns 408 and destroys the upstream request', async (t) => {
  const fixture = await createRelayFixture(t, { uploadTimeoutMs: 100, audioChunkTimeoutMs: 80 });
  const started = Date.now();
  const responsePromise = startPartialUpload(fixture.port, {
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: {
      ...fixture.authHeaders(),
      'content-type': 'audio/wav',
      'content-length': '1000'
    }
  });

  assert.equal(await waitFor(() => fixture.upstream.requests.length === 1, 1000), true);
  const response = await responsePromise;
  const elapsed = Date.now() - started;

  assert.equal(response.status, 408);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_upload_timeout');
  assert.ok(elapsed >= 70, `timed out too early (${elapsed} ms)`);
  assert.equal(
    await waitFor(() => {
      const record = fixture.upstream.requests[0];
      return record && (record.aborted || (record.requestClosed && !record.ended));
    }, 1000),
    true
  );
  response.req.destroy();
});

test('audio chunk timeout returns 408 and destroys the upstream request', async (t) => {
  const fixture = await createRelayFixture(t, { uploadTimeoutMs: 100, audioChunkTimeoutMs: 70 });
  const responsePromise = startPartialUpload(fixture.port, {
    path: '/v1/streams/audio-timeout/audio',
    headers: {
      ...fixture.authHeaders(),
      'content-length': '100'
    },
    partialBody: Buffer.from([1, 2, 3, 4])
  });

  assert.equal(await waitFor(() => fixture.upstream.requests.length === 1, 1000), true);
  const response = await responsePromise;

  assert.equal(response.status, 408);
  assert.equal(JSON.parse(response.text).error.code, 'bridge_upload_timeout');
  assert.equal(
    await waitFor(() => {
      const record = fixture.upstream.requests[0];
      return record && (record.aborted || (record.requestClosed && !record.ended));
    }, 1000),
    true
  );
  response.req.destroy();
});

test('upload timer stops at request end: slow inference and slow /finish responses are not cut off', async (t) => {
  const upstream = await createUpstream(async (req, res, record) => {
    const body = await readBody(req, record);
    await delay(260);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, bytes: body.length }));
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, {
    upstream,
    keepUpstream: true,
    uploadTimeoutMs: 80,
    audioChunkTimeoutMs: 60
  });

  const transcript = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: { ...fixture.authHeaders(), 'content-type': 'audio/wav' },
    body: Buffer.from('RIFF-slow-inference'),
    timeout: 3000
  });
  assert.equal(transcript.status, 200);
  assert.deepEqual(JSON.parse(transcript.text), { ok: true, bytes: 19 });

  const finish = await httpRequest(fixture.port, {
    method: 'POST',
    path: '/v1/streams/slow-finish/finish',
    headers: { ...fixture.authHeaders(), 'content-type': 'application/json' },
    body: Buffer.from('{"final":true}'),
    timeout: 3000
  });
  assert.equal(finish.status, 200);
  assert.deepEqual(JSON.parse(finish.text), { ok: true, bytes: 14 });
});

test('SSE remains open and delivers later chunks beyond the upload/audio timer limits', async (t) => {
  let upstreamRes = null;
  const upstream = await createUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.flushHeaders();
    upstreamRes = res;
    res.write('data: one\n\n');
    setTimeout(() => {
      if (res.destroyed) return;
      res.write('data: two\n\n');
      res.end();
    }, 260);
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, {
    upstream,
    keepUpstream: true,
    uploadTimeoutMs: 80,
    audioChunkTimeoutMs: 60
  });

  const chunks = [];
  const done = new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'GET',
        path: '/v1/streams/slow-sse/events',
        headers: fixture.authHeaders({ accept: 'text/event-stream' }),
        agent: false
      },
      (res) => {
        assert.equal(res.statusCode, 200);
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', resolve);
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });

  await done;
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'data: one\n\ndata: two\n\n');
  assert.ok(upstreamRes !== null);
});

test('client abort during response streaming destroys the upstream response', async (t) => {
  let upstreamClosed = false;
  let interval = null;
  const upstream = await createUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write('data: first\n\n');
    interval = setInterval(() => {
      if (!res.destroyed) res.write('data: tick\n\n');
    }, 20);
    res.on('close', () => {
      upstreamClosed = true;
      clearInterval(interval);
    });
  });
  t.after(() => {
    if (interval) clearInterval(interval);
    return upstream.close();
  });
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true });

  const client = http.request(
    {
      host: '127.0.0.1',
      port: fixture.port,
      method: 'GET',
      path: '/v1/streams/abort-response/events',
      headers: fixture.authHeaders({ accept: 'text/event-stream' }),
      agent: false
    },
    (res) => {
      res.once('data', () => {
        res.destroy();
      });
      res.on('error', () => {});
    }
  );
  client.on('error', () => {});
  client.end();

  assert.equal(await waitFor(() => upstreamClosed, 1000), true);
  assert.equal(fixture.relay.server.listening, true);
});

test('client abort during upload destroys the upstream request', async (t) => {
  const upstream = await createUpstream((req, res, record) => {
    readBody(req, record).catch(() => {});
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true, uploadTimeoutMs: 5000 });

  const client = http.request(
    {
      host: '127.0.0.1',
      port: fixture.port,
      method: 'POST',
      path: '/v1/transcriptions?model=parakeet_unified_en',
      headers: {
        ...fixture.authHeaders(),
        'content-type': 'audio/wav',
        'content-length': '100000'
      },
      agent: false
    }
  );
  client.on('error', () => {});
  client.write(Buffer.alloc(2048, 1));

  assert.equal(await waitFor(() => upstream.requests.length === 1, 1000), true);
  client.destroy();

  assert.equal(
    await waitFor(() => {
      const record = upstream.requests[0];
      return record && (record.aborted || (record.requestClosed && !record.ended));
    }, 1000),
    true
  );
});

test('large upload backpressure reaches the client while a raw upstream socket is paused', async (t) => {
  const sockets = new Set();
  const rawUpstream = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.pause();
  });
  await listen(rawUpstream, '127.0.0.1', 0);
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return closeServer(rawUpstream);
  });

  const fixture = await createRelayFixture(t, { uploadTimeoutMs: 10000 });
  writeDiscovery(fixture.discoveryFile, {
    port: rawUpstream.address().port,
    token: randomToken()
  });

  const chunk = Buffer.alloc(64 * 1024, 0x61);
  const maxBytes = 64 * 1024 * 1024;
  let written = 0;
  let stalled = false;

  const client = http.request({
    host: '127.0.0.1',
    port: fixture.port,
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: {
      ...fixture.authHeaders(),
      'content-type': 'audio/wav',
      'content-length': String(maxBytes)
    },
    agent: false
  });
  client.on('error', () => {});
  client.flushHeaders();

  assert.equal(await waitFor(() => sockets.size > 0, 1000), true);

  while (written < maxBytes) {
    let ok;
    try {
      ok = client.write(chunk);
    } catch {
      break;
    }
    written += chunk.length;
    if (!ok) {
      const drained = await waitForDrain(client, 400);
      if (!drained) {
        stalled = true;
        break;
      }
    }
  }

  assert.equal(stalled, true, 'client should hit backpressure before sending the whole body');
  assert.ok(written < maxBytes / 2, `accepted ${written} of ${maxBytes} bytes without sustained backpressure`);
  client.destroy();
});

test('large downstream response backpressure reaches a paused client', async (t) => {
  const chunk = Buffer.alloc(64 * 1024, 0x62);
  const maxBytes = 32 * 1024 * 1024;
  let written = 0;
  let stalled = false;
  let finished = false;
  let upstreamRes = null;

  const upstream = await createUpstream(async (req, res, record) => {
    record.started = true;
    upstreamRes = res;
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    while (written < maxBytes) {
      let ok;
      try {
        ok = res.write(chunk);
      } catch {
        break;
      }
      written += chunk.length;
      if (!ok) {
        const drained = await waitForDrain(res, 500);
        if (!drained) {
          stalled = true;
          return;
        }
      }
    }
    if (!stalled && written >= maxBytes) {
      finished = true;
      res.end();
    }
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true });

  let clientRes = null;
  let clientReq = null;
  const responseStarted = new Promise((resolve) => {
    clientReq = http.request(
      {
        host: '127.0.0.1',
        port: fixture.port,
        method: 'GET',
        path: '/v1/capabilities',
        headers: fixture.authHeaders(),
        agent: false
      },
      (res) => {
        clientRes = res;
        res.pause();
        res.on('error', () => {});
        resolve();
      }
    );
    clientReq.on('error', () => {});
    clientReq.end();
  });

  await responseStarted;
  assert.equal(await waitFor(() => stalled || finished, 3000), true);
  assert.equal(stalled, true, 'upstream should block on downstream backpressure');
  assert.equal(finished, false);
  assert.ok(written < maxBytes, `upstream wrote ${written} of ${maxBytes} bytes despite paused client`);

  clientReq.destroy();
  if (clientRes) clientRes.destroy();
  assert.equal(await waitFor(() => upstreamRes === null || upstreamRes.destroyed, 1500), true);
});

test('upload timer still fires after an early upstream response finishes while the client upload is stalled', async (t) => {
  const upstream = await createUpstream((req, res, record) => {
    record.earlyReply = true;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('early');
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, {
    upstream,
    keepUpstream: true,
    uploadTimeoutMs: 250
  });

  const keepAliveAgent = new http.Agent({ keepAlive: true });
  t.after(() => keepAliveAgent.destroy());

  const started = Date.now();
  let responseBody = '';
  let responseEndedAt = 0;
  let socketClosedAt = 0;
  let clientError = null;

  const client = http.request({
    host: '127.0.0.1',
    port: fixture.port,
    method: 'POST',
    path: '/v1/transcriptions?model=parakeet_unified_en',
    headers: {
      ...fixture.authHeaders(),
      'content-type': 'audio/wav',
      'content-length': '1000'
    },
    agent: keepAliveAgent
  });
  client.on('socket', (socket) => {
    socket.once('close', () => {
      socketClosedAt = Date.now();
    });
  });
  client.on('error', (error) => {
    clientError = error;
  });
  client.on('response', (res) => {
    res.on('data', (chunk) => {
      responseBody += chunk.toString('utf8');
    });
    res.on('end', () => {
      responseEndedAt = Date.now();
    });
    res.on('error', () => {});
  });
  client.write(Buffer.from('RIFF-partial'));

  assert.equal(await waitFor(() => responseEndedAt > 0, 1500), true);
  assert.equal(responseBody, 'early');
  assert.equal(socketClosedAt, 0, 'socket should still be attached to the incomplete upload');

  assert.equal(await waitFor(() => socketClosedAt > 0, 1500), true);
  assert.ok(responseEndedAt >= started, 'upstream response should be observed');
  assert.ok(socketClosedAt - started >= 180, `socket closed before upload timeout (${socketClosedAt - started} ms)`);
  assert.ok(
    clientError === null || clientError.code === 'ECONNRESET' || clientError.code === 'ERR_STREAM_PREMATURE_CLOSE',
    `unexpected client error ${clientError && clientError.code}`
  );
  client.destroy();
});

test('upstream close after response headers and partial body destroys the downstream response', async (t) => {
  const upstream = await createUpstream((req, res, record) => {
    record.partialResponse = true;
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': '100'
    });
    res.write(Buffer.alloc(10, 0x5a));
    setTimeout(() => {
      res.destroy();
    }, 30);
  });
  t.after(() => upstream.close());
  const fixture = await createRelayFixture(t, { upstream, keepUpstream: true });

  const chunks = [];
  let status = null;
  let ended = false;
  let aborted = false;
  let responseError = null;
  let resolveFinished;
  const finished = new Promise((resolve) => {
    resolveFinished = resolve;
  });
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    resolveFinished();
  };

  const client = http.request(
    {
      host: '127.0.0.1',
      port: fixture.port,
      method: 'GET',
      path: '/v1/capabilities',
      headers: fixture.authHeaders(),
      agent: false
    },
    (res) => {
      status = res.statusCode;
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('aborted', () => {
        aborted = true;
      });
      res.on('error', (error) => {
        responseError = error;
      });
      res.on('end', () => {
        ended = true;
        settle();
      });
      res.on('close', settle);
    }
  );
  client.on('error', settle);
  client.end();

  assert.equal(await waitFor(() => settled, 2000), true);
  assert.equal(status, 200);
  assert.equal(ended, false, 'downstream must not report a complete response after upstream truncation');
  assert.ok(aborted || responseError !== null || Buffer.concat(chunks).length < 100);
  assert.ok(Buffer.concat(chunks).length < 100);

  const health = await httpRequest(fixture.port, { path: '/v1/health' });
  assert.equal(health.status, 200);
});

