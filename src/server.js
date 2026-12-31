import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { normalizeConfig, isLoopbackHost } from './config.js';
import { authenticate } from './auth.js';
import { BridgeError, ERROR_CODES, sendBridgeError } from './errors.js';
import { matchRoute, parseRequestUrl, resolveRoute } from './routes.js';
import { forwardRequest } from './proxy.js';
import { handleOpenAITranscription, sendModelsResponse } from './openai.js';
import { createPairingStore } from './pairing.js';
import { renderPairingPage } from './pairing-page.js';

const HEALTH_BODY = JSON.stringify({ ok: true, service: 'hex-relay', version: '0.1.0' });
const RAW_STATUS_TEXT = Object.freeze({
  400: 'Bad Request',
  401: 'Unauthorized',
  411: 'Length Required',
  413: 'Payload Too Large'
});

function sendHealth(res) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(HEALTH_BODY)),
    'cache-control': 'no-store'
  });
  res.end(HEALTH_BODY);
}

function writeRawJsonError(socket, status, code, message, extraHeaders = {}) {
  if (socket.destroyed || !socket.writable) return;
  const body = JSON.stringify({ error: { code, message } });
  const lines = [
    `HTTP/1.1 ${status} ${RAW_STATUS_TEXT[status] || 'Error'}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Cache-Control: no-store',
    'Connection: close'
  ];
  for (const [name, value] of Object.entries(extraHeaders)) {
    lines.push(`${name}: ${value}`);
  }
  try {
    socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
  } catch {
    socket.destroy();
  }
}

function parseRawPacketInfo(rawPacket) {
  if (!Buffer.isBuffer(rawPacket)) return null;
  const text = rawPacket.toString('latin1');
  const headerEnd = text.indexOf('\r\n\r\n');
  const head = headerEnd >= 0 ? text.slice(0, headerEnd) : text;
  const lines = head.split('\r\n');
  const requestLine = lines[0].split(' ');
  if (requestLine.length < 3) return null;
  const [method, target] = requestLine;
  if (!target.startsWith('/')) return null;

  const headers = {};
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name.length === 0) continue;
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }
  return { method, target, headers };
}

function handleClientError(error, socket, config) {
  if (socket.destroyed || !socket.writable) return;

  const info = parseRawPacketInfo(error?.rawPacket);
  const invalidLength = error?.code === 'HPE_INVALID_CONTENT_LENGTH'
    || error?.code === 'HPE_UNEXPECTED_CONTENT_LENGTH';

  if (invalidLength && info !== null) {
    let url = null;
    try {
      url = new URL(info.target, 'http://relay.invalid');
    } catch {
      url = null;
    }
    if (url !== null && url.hash.length === 0) {
      const route = matchRoute(url.pathname);
      if (route !== null && route.method === info.method && route.body.mode !== 'none') {
        const deviceId = authenticate({ headers: info.headers }, config.devices);
        if (deviceId === null) {
          writeRawJsonError(socket, 401, ERROR_CODES.unauthorized, 'Unauthorized', {
            'WWW-Authenticate': 'Bearer'
          });
          return;
        }
        const rawLength = info.headers['content-length'];
        let declared = null;
        if (typeof rawLength === 'string' && /^[0-9]+$/.test(rawLength)) {
          try {
            declared = BigInt(rawLength);
          } catch {
            declared = null;
          }
        }
        if (declared !== null && declared > BigInt(route.body.max)) {
          writeRawJsonError(socket, 413, ERROR_CODES.payloadTooLarge, 'Declared request body is too large');
          return;
        }
        writeRawJsonError(
          socket,
          411,
          ERROR_CODES.lengthRequired,
          'A valid Content-Length header is required'
        );
        return;
      }
    }
  }

  writeRawJsonError(socket, 400, ERROR_CODES.badRequest, 'Bad request');
}

const OPENAI_PATHS = new Set(['/v1/models', '/v1/audio/transcriptions']);

function corsOriginFor(pathname, req, config) {
  if (!OPENAI_PATHS.has(pathname)) return null;
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || origin.length === 0) return null;
  return config.cors.allowedOrigins.includes(origin) ? origin : null;
}

function sendPairError(res, status, code, message) { const body = JSON.stringify({ error: { code, message } }); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) }); res.end(body); }
async function handlePairEnroll(req, res, config, pairingStore) {
  try {
    const mediaType = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (mediaType !== 'application/json') { sendPairError(res, 415, 'pairing_bad_request', 'Pairing request must be application/json'); return; }
    const chunks = []; let total = 0;
    for await (const chunk of req) { total += chunk.length; if (total > 2048) { sendPairError(res, 413, 'pairing_payload_too_large', 'Pairing request too large'); req.resume(); return; } chunks.push(chunk); }
    let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { sendPairError(res, 400, 'pairing_bad_request', 'Invalid pairing request'); return; }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) { sendPairError(res, 400, 'pairing_bad_request', 'Invalid pairing request'); return; }
    const result = await pairingStore.enroll(body.code, body.deviceName, config.devices, body.clientId);
    const payload = JSON.stringify({ token: result.token, device: { id: result.device.id, name: result.device.name } });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  } catch (error) {
    sendPairError(res, Number.isInteger(error.status) ? error.status : 500, typeof error.code === 'string' ? error.code : 'pairing_failed', error.message || 'Pairing failed');
  }
}
function handleRequest(req, res, config, agent, pairingStore) {
  try {
    const url = parseRequestUrl(req);
    const corsOrigin = corsOriginFor(url.pathname, req, config);
    if (corsOrigin !== null) {
      res.setHeader('access-control-allow-origin', corsOrigin);
      res.setHeader('vary', 'Origin');
    }

    if (req.method === 'OPTIONS' && corsOrigin !== null && OPENAI_PATHS.has(url.pathname)) {
      res.writeHead(204, {
        'access-control-allow-origin': corsOrigin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type',
        'access-control-max-age': '600',
        vary: 'Origin',
        'content-length': '0'
      });
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/health') {
      sendHealth(res);
      return;
    }
    if (config.pairingEnabled && pairingStore !== null) {
      if (req.method === 'GET' && url.pathname === '/pair') {
        let pairingPage;
        try { pairingPage = renderPairingPage(config.tls === null ? null : fs.readFileSync(config.tls.certFile)); } catch { sendPairError(res, 500, 'pairing_page_unavailable', 'Host certificate unavailable'); return; }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'content-length': Buffer.byteLength(pairingPage) });
        res.end(pairingPage);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pair/enroll') { handlePairEnroll(req, res, config, pairingStore); return; }
    }

    const deviceId = authenticate(req, config.devices);
    if (deviceId === null) {
      sendBridgeError(
        res,
        new BridgeError(401, ERROR_CODES.unauthorized, 'Unauthorized', { 'www-authenticate': 'Bearer' })
      );
      return;
    }
    if (pairingStore !== null) pairingStore.noteUsage(deviceId, config.devices);

    const plan = resolveRoute(req, url, config);
    if (plan.route.name === 'openai.models') {
      sendModelsResponse(res, config);
      return;
    }
    if (plan.route.name === 'openai.transcriptions') {
      handleOpenAITranscription(req, res, { config, agent, plan }).catch((error) => {
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        if (error instanceof BridgeError) {
          sendBridgeError(res, error);
        } else {
          sendBridgeError(
            res,
            new BridgeError(502, ERROR_CODES.upstreamUnavailable, 'Upstream returned an invalid transcription response')
          );
        }
      });
      return;
    }
    if (plan.route.local) {
      sendHealth(res);
      return;
    }

    forwardRequest(req, res, {
      config,
      agent,
      route: plan.route,
      upstreamPath: plan.upstreamPath,
      contentLength: plan.contentLength,
      timeoutMs: plan.timeoutMs
    });
  } catch (error) {
    if (error instanceof BridgeError) {
      sendBridgeError(res, error);
      return;
    }
    if (!res.headersSent) {
      sendBridgeError(res, new BridgeError(500, ERROR_CODES.badRequest, 'Internal bridge error'));
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}

export function createRelay(rawConfig, deps = {}) {
  const baseDir = deps.configDir || rawConfig?.__configDir || process.cwd();
  const config = normalizeConfig(rawConfig, baseDir);
  const configPath = deps.configPath || rawConfig?.__configPath || path.join(baseDir, 'config.json');
  const pairingStore = config.pairingEnabled ? createPairingStore({ runtimeDir: deps.runtimeDir || baseDir, configPath, now: deps.now, sleep: deps.sleep, approvalTimeoutMs: deps.approvalTimeoutMs }) : null;
  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: 8,
    maxFreeSockets: 4
  });

  let server = null;
  let started = false;
  let stopped = false;

  async function start() {
    if (started) throw new Error('hex-relay is already started');
    if (stopped) throw new Error('hex-relay has already been stopped');

    let nextServer;
    if (config.tls !== null) {
      let cert;
      let key;
      try {
        cert = fs.readFileSync(config.tls.certFile);
        key = fs.readFileSync(config.tls.keyFile);
      } catch {
        throw new Error('Unable to read TLS certificate or key');
      }
      nextServer = https.createServer({ cert, key }, (req, res) => {
        handleRequest(req, res, config, agent, pairingStore);
      });
    } else {
      if (!isLoopbackHost(config.listen.host)) {
        throw new Error('TLS is required for a non-loopback listen.host');
      }
      nextServer = http.createServer((req, res) => {
        handleRequest(req, res, config, agent, pairingStore);
      });
    }

    nextServer.requestTimeout = 0;
    nextServer.headersTimeout = 2000;
    nextServer.on('clientError', (error, socket) => {
      handleClientError(error, socket, config);
    });

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        nextServer.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        nextServer.off('error', onError);
        resolve();
      };
      nextServer.once('error', onError);
      nextServer.once('listening', onListening);
      nextServer.listen(config.listen.port, config.listen.host);
    });

    nextServer.on('error', () => {});
    server = nextServer;
    started = true;

    const address = server.address();
    return {
      host: typeof address === 'object' && address !== null ? address.address : config.listen.host,
      port: typeof address === 'object' && address !== null ? address.port : config.listen.port,
      address
    };
  }

  async function stop() {
    if (server === null) {
      agent.destroy();
      stopped = true;
      return;
    }

    const current = server;
    server = null;
    started = false;
    stopped = true;

    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(force);
        resolve();
      };

      const force = setTimeout(() => {
        if (typeof current.closeAllConnections === 'function') {
          current.closeAllConnections();
        }
        finish();
      }, 5000);
      force.unref();

      current.close(() => finish());
      if (typeof current.closeIdleConnections === 'function') {
        current.closeIdleConnections();
      }
    });

    agent.destroy();
  }

  function address() {
    return server === null ? null : server.address();
  }

  return {
    config,
    start,
    stop,
    address,
    get server() {
      return server;
    },
    get port() {
      const current = address();
      return current && typeof current === 'object' ? current.port : null;
    }
  };
}



