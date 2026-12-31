import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRelay } from '../src/server.js';

export const sha256Hex = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function listen(server, host = '127.0.0.1', port = 0) {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  return server.address();
}

export async function closeServer(server) {
  if (!server || !server.listening) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(force);
      resolve();
    };
    const force = setTimeout(() => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      finish();
    }, 750);
    force.unref();
    server.close(() => finish());
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
  });
}

export function readBody(req, record = null) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (record) record.body = body;
      resolve(body);
    });
    req.on('error', reject);
  });
}

async function defaultUpstreamHandler(req, res, record) {
  const body = await readBody(req, record);
  res.writeHead(200, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-hex-echo': 'default'
  });
  res.end(JSON.stringify({ method: req.method, url: req.url, bytes: body.length }));
}

export async function createUpstream(handler = defaultUpstreamHandler) {
  const requests = [];
  const sockets = new Set();
  let activeHandler = handler;

  const server = http.createServer((req, res) => {
    const record = {
      method: req.method,
      url: req.url,
      headers: { ...req.headers },
      rawHeaders: [...req.rawHeaders],
      body: null,
      ended: false,
      aborted: false,
      requestClosed: false,
      complete: false
    };
    req.on('end', () => {
      record.ended = true;
      record.complete = true;
    });
    req.on('aborted', () => {
      record.aborted = true;
    });
    req.on('close', () => {
      record.requestClosed = true;
      if (!record.ended) record.complete = false;
    });
    requests.push(record);

    Promise.resolve(activeHandler(req, res, record)).catch(() => {
      if (!res.destroyed) res.destroy();
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await listen(server, '127.0.0.1', 0);
  return {
    server,
    requests,
    port: server.address().port,
    setHandler(handlerFn) {
      activeHandler = handlerFn;
    },
    reset() {
      requests.length = 0;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    }
  };
}

export function writeDiscovery(file, value) {
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

export async function createRelayFixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-relay-'));
  const deviceToken = options.deviceToken || randomToken();
  const upstream = options.upstream || await createUpstream(options.handler);
  const upstreamToken = options.upstreamToken || randomToken();
  const discoveryFile = path.join(dir, 'hex-discovery.json');

  if (options.writeDiscovery !== false) {
    writeDiscovery(discoveryFile, {
      port: upstream.port,
      token: upstreamToken,
      ignoredHost: 'http://example.invalid:1'
    });
  }

  const rawConfig = {
    listen: { host: '127.0.0.1', port: options.port ?? 0 },
    hexDiscoveryFile: discoveryFile,
    devices: [
      {
        id: 'test-device',
        tokenSha256: sha256Hex(deviceToken),
        enabled: true
      }
    ],
    allowedModels: ['parakeet_unified_en'],
    limits: {
      uploadTimeoutMs: options.uploadTimeoutMs ?? 1000,
      audioChunkTimeoutMs: options.audioChunkTimeoutMs ?? 300
    }
  };

  if (options.configMutator) {
    options.configMutator(rawConfig, { dir, upstream, deviceToken, upstreamToken, discoveryFile });
  }

  const relay = createRelay(rawConfig, { configDir: dir });
  const bound = await relay.start();

  const fixture = {
    dir,
    relay,
    upstream,
    host: bound.host,
    port: bound.port,
    deviceToken,
    upstreamToken,
    discoveryFile,
    rawConfig,
    config: relay.config,
    authHeaders(extra = {}) {
      return { authorization: `Bearer ${deviceToken}`, ...extra };
    },
    async cleanup() {
      await relay.stop();
      if (!options.keepUpstream) await upstream.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  if (t) t.after(() => fixture.cleanup());
  return fixture;
}

export function httpRequest(port, options = {}) {
  const method = options.method || 'GET';
  const requestPath = options.path || '/';
  const headers = options.headers || {};
  const timeout = options.timeout ?? 5000;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: options.host || '127.0.0.1',
        port,
        method,
        path: requestPath,
        headers,
        agent: options.agent ?? false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body,
            text: body.toString('utf8')
          });
        });
        res.on('error', reject);
      }
    );

    req.on('error', reject);
    if (timeout > 0) {
      req.setTimeout(timeout, () => req.destroy(new Error('client request timeout')));
    }

    if (options.body === undefined || options.body === null) {
      req.end();
    } else {
      req.end(options.body);
    }
  });
}

export function rawHttpRequest(port, raw, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(raw);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const buffer = Buffer.concat(chunks);
      const split = buffer.indexOf('\r\n\r\n');
      if (split === -1) {
        reject(new Error('Incomplete raw HTTP response'));
        return;
      }
      const head = buffer.subarray(0, split).toString('latin1');
      const body = buffer.subarray(split + 4);
      const lines = head.split('\r\n');
      const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(lines[0]);
      if (!statusMatch) {
        reject(new Error('Invalid raw HTTP status line'));
        return;
      }
      const headers = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      resolve({
        status: Number(statusMatch[1]),
        headers,
        body,
        text: body.toString('utf8'),
        raw: buffer.toString('latin1')
      });
    });
    socket.on('error', reject);
    socket.setTimeout(timeout, () => socket.destroy(new Error('raw HTTP timeout')));
  });
}

export async function waitFor(predicate, timeoutMs = 2000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await delay(intervalMs);
  }
  return false;
}

export async function getFreePort() {
  const server = net.createServer();
  await listen(server, '127.0.0.1', 0);
  const port = server.address().port;
  await closeServer(server);
  return port;
}
