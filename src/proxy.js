import http from 'node:http';
import { pipeline } from 'node:stream';
import { readDiscovery } from './discovery.js';
import { BridgeError, ERROR_CODES, sendBridgeError } from './errors.js';

const FORWARDED_REQUEST_HEADERS = ['content-type', 'accept', 'x-hex-stream-token'];
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization'
]);

function buildUpstreamHeaders(req, discovery, route, contentLength) {
  const headers = {
    host: `127.0.0.1:${discovery.port}`,
    authorization: `Bearer ${discovery.token}`
  };

  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }

  if (route.body.mode !== 'none' && contentLength !== null) {
    headers['content-length'] = String(contentLength);
  }

  return headers;
}

export function buildDownstreamHeaders(upstreamHeaders) {
  const connectionTokens = new Set();
  const connectionValue = upstreamHeaders.connection;
  if (typeof connectionValue === 'string') {
    for (const token of connectionValue.split(',')) {
      const name = token.trim().toLowerCase();
      if (name.length > 0) connectionTokens.add(name);
    }
  }

  const headers = {};
  for (const [rawName, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const name = rawName.toLowerCase();
    if (HOP_BY_HOP.has(name) || name.startsWith('proxy-') || connectionTokens.has(name)) {
      continue;
    }
    headers[name] = value;
  }
  return headers;
}

function unavailableError() {
  return new BridgeError(503, ERROR_CODES.upstreamUnavailable, 'Upstream service is unavailable');
}

export function forwardRequest(req, res, options) {
  const { config, agent, route, upstreamPath, contentLength, timeoutMs } = options;

  if (res.destroyed || res.writableEnded) return;

  let discovery;
  try {
    discovery = readDiscovery(config.hexDiscoveryFile);
  } catch {
    sendBridgeError(res, unavailableError());
    return;
  }

  let upstreamReq;
  let upstreamRes = null;
  let uploadTimer = null;
  let requestEnded = false;
  let timedOut = false;
  let downstreamGone = false;
  let finished = false;

  const clearUploadTimer = () => {
    if (uploadTimer !== null) {
      clearTimeout(uploadTimer);
      uploadTimer = null;
    }
  };

  const stopUpload = () => {
    if (route.body.mode === 'none' || upstreamReq === undefined) return;
    try {
      req.unpipe(upstreamReq);
    } catch {
      // The request may already be torn down.
    }
    req.pause();
  };

  const destroyUpstream = () => {
    if (upstreamReq !== undefined && !upstreamReq.destroyed) {
      upstreamReq.destroy();
    }
    if (upstreamRes !== null && !upstreamRes.destroyed) {
      upstreamRes.destroy();
    }
  };

  const abortBackgroundWork = () => {
    clearUploadTimer();
    stopUpload();
    destroyUpstream();
  };

  res.on('close', () => {
    if (finished || res.writableFinished || res.writableEnded) return;
    downstreamGone = true;
    abortBackgroundWork();
  });

  const upstreamHeaders = buildUpstreamHeaders(req, discovery, route, contentLength);

  try {
    upstreamReq = http.request({
      host: '127.0.0.1',
      port: discovery.port,
      path: upstreamPath,
      method: req.method,
      headers: upstreamHeaders,
      agent
    });
  } catch {
    stopUpload();
    clearUploadTimer();
    sendBridgeError(res, unavailableError());
    return;
  }

  const failBeforeOrDuringResponse = () => {
    clearUploadTimer();
    if (timedOut || downstreamGone || finished) return;
    stopUpload();
    if (!res.headersSent) {
      if (!res.writableEnded) sendBridgeError(res, unavailableError());
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  upstreamReq.on('error', () => {
    failBeforeOrDuringResponse();
  });

  upstreamReq.on('response', (incoming) => {
    if (timedOut || downstreamGone || res.destroyed) {
      incoming.destroy();
      return;
    }
    upstreamRes = incoming;

    const statusCode = incoming.statusCode || 502;
    const headers = buildDownstreamHeaders(incoming.headers);

    try {
      if (incoming.statusMessage) {
        res.writeHead(statusCode, incoming.statusMessage, headers);
      } else {
        res.writeHead(statusCode, headers);
      }
      if (route.name === 'streams.events') {
        if (res.socket) res.socket.setNoDelay(true);
        if (req.socket) req.socket.setNoDelay(true);
        res.flushHeaders();
      }
    } catch {
      incoming.destroy();
      if (!res.destroyed) res.destroy();
      return;
    }

    pipeline(incoming, res, (error) => {
      if (error) {
        if (!res.destroyed) res.destroy();
      }
    });
  });

  if (timeoutMs !== null && timeoutMs !== undefined) {
    uploadTimer = setTimeout(() => {
      if (requestEnded || timedOut) return;
      timedOut = true;
      abortBackgroundWork();
      if (!res.headersSent) {
        sendBridgeError(res, new BridgeError(408, ERROR_CODES.uploadTimeout, 'Upload timed out'));
      } else {
        if (!res.destroyed) res.destroy();
        if (!req.destroyed) req.destroy();
      }
    }, timeoutMs);
  }

  const onRequestEnd = () => {
    requestEnded = true;
    clearUploadTimer();
  };
  req.once('end', onRequestEnd);
  if (req.readableEnded) onRequestEnd();

  req.once('aborted', () => {
    downstreamGone = true;
    abortBackgroundWork();
  });

  req.once('error', () => {
    downstreamGone = true;
    abortBackgroundWork();
    if (!res.headersSent && !res.destroyed) res.destroy();
  });

  req.once('close', () => {
    if (!req.complete) {
      downstreamGone = true;
      abortBackgroundWork();
    }
  });

  res.once('finish', () => {
    finished = true;
  });

  if (route.body.mode === 'none') {
    upstreamReq.end();
  } else {
    req.pipe(upstreamReq);
  }
}


