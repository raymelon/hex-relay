import { BridgeError, ERROR_CODES } from './errors.js';
import { parseMultipartBoundary } from './multipart.js';

export const STREAM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TRANSCRIPTION_QUERY_KEYS = new Set(['model', 'language', 'process', 'timestamps']);

const ROUTES = Object.freeze({
  health: { name: 'health', method: 'GET', upstreamPath: null, local: true, query: 'none', body: { mode: 'none' } },
  capabilities: { name: 'capabilities', method: 'GET', upstreamPath: '/capabilities', query: 'none', body: { mode: 'none' } },
  transcriptions: {
    name: 'transcriptions',
    method: 'POST',
    upstreamPath: '/transcriptions',
    query: 'transcriptions',
    body: { mode: 'audio', contentType: 'audio/wav', min: 1, max: 67108864, timeoutKey: 'uploadTimeoutMs' }
  },
  openaiModels: {
    name: 'openai.models',
    method: 'GET',
    upstreamPath: null,
    local: true,
    query: 'none',
    body: { mode: 'none' }
  },
  openaiTranscriptions: {
    name: 'openai.transcriptions',
    method: 'POST',
    upstreamPath: null,
    local: true,
    query: 'none',
    body: { mode: 'multipart', max: 67108864, timeoutKey: 'uploadTimeoutMs' }
  },
  streamsCreate: {
    name: 'streams.create',
    method: 'POST',
    upstreamPath: '/streams',
    query: 'none',
    body: { mode: 'jsonRequired', contentType: 'application/json', min: 1, max: 1024, timeoutKey: 'uploadTimeoutMs' }
  },
  audio: {
    name: 'streams.audio',
    method: 'POST',
    action: 'audio',
    query: 'none',
    body: { mode: 'bytes', min: 1, max: 262144, timeoutKey: 'audioChunkTimeoutMs' }
  },
  events: {
    name: 'streams.events',
    method: 'GET',
    action: 'events',
    query: 'none',
    body: { mode: 'none' }
  },
  finish: {
    name: 'streams.finish',
    method: 'POST',
    action: 'finish',
    query: 'none',
    body: { mode: 'jsonOptional', contentType: 'application/json', min: 0, max: 1024, timeoutKey: 'uploadTimeoutMs' }
  },
  heartbeat: {
    name: 'streams.heartbeat',
    method: 'POST',
    action: 'heartbeat',
    query: 'none',
    body: { mode: 'jsonOptional', contentType: 'application/json', min: 0, max: 1024, timeoutKey: 'uploadTimeoutMs' }
  },
  cancel: {
    name: 'streams.cancel',
    method: 'POST',
    action: 'cancel',
    query: 'none',
    body: { mode: 'jsonOptional', contentType: 'application/json', min: 0, max: 1024, timeoutKey: 'uploadTimeoutMs' }
  }
});

const STREAM_ACTION_ROUTES = Object.freeze({
  audio: ROUTES.audio,
  events: ROUTES.events,
  finish: ROUTES.finish,
  heartbeat: ROUTES.heartbeat,
  cancel: ROUTES.cancel
});

function badRequest(message) {
  return new BridgeError(400, ERROR_CODES.badRequest, message);
}

function lengthRequired() {
  return new BridgeError(411, ERROR_CODES.lengthRequired, 'A valid Content-Length header is required');
}

function payloadTooLarge() {
  return new BridgeError(413, ERROR_CODES.payloadTooLarge, 'Declared request body is too large');
}

export function matchRoute(pathname) {
  if (pathname === '/v1/health') return ROUTES.health;
  if (pathname === '/v1/capabilities') return ROUTES.capabilities;
  if (pathname === '/v1/transcriptions') return ROUTES.transcriptions;
  if (pathname === '/v1/models') return ROUTES.openaiModels;
  if (pathname === '/v1/audio/transcriptions') return ROUTES.openaiTranscriptions;
  if (pathname === '/v1/streams') return ROUTES.streamsCreate;

  const match = /^\/v1\/streams\/([^/]+)\/(audio|events|finish|heartbeat|cancel)$/.exec(pathname);
  if (!match) return null;
  const id = match[1];
  if (!STREAM_ID_RE.test(id)) return null;
  const base = STREAM_ACTION_ROUTES[match[2]];
  return {
    ...base,
    id,
    upstreamPath: `/streams/${id}/${base.action}`
  };
}

function decodeQueryPart(value) {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    throw badRequest('Malformed query string');
  }
}

function parseTranscriptionQuery(url, config) {
  const rawQuery = url.search.startsWith('?') ? url.search.slice(1) : '';
  if (rawQuery.length === 0) {
    throw badRequest('The model query parameter is required');
  }

  const pairs = new Map();
  for (const part of rawQuery.split('&')) {
    if (part.length === 0) throw badRequest('Malformed query string');
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? '' : part.slice(eq + 1);
    const key = decodeQueryPart(rawKey);
    const value = decodeQueryPart(rawValue);

    if (!TRANSCRIPTION_QUERY_KEYS.has(key)) {
      throw badRequest('Query parameter is not allowed');
    }
    if (pairs.has(key)) {
      throw badRequest('Duplicate query parameter');
    }
    pairs.set(key, value);
  }

  if (!pairs.has('model') || pairs.get('model').length === 0) {
    throw badRequest('The model query parameter is required');
  }
  if (!config.allowedModels.includes(pairs.get('model'))) {
    throw new BridgeError(403, ERROR_CODES.modelNotAllowed, 'The requested model is not allowed');
  }
}

function getDeclaredLength(req) {
  const raw = req.headers['content-length'];
  if (typeof raw !== 'string' || !/^[0-9]+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return Infinity;
  return value;
}

function getMediaType(req) {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return null;
  return raw.split(';', 1)[0].trim().toLowerCase();
}

function hasTransferEncoding(req) {
  return req.headers['transfer-encoding'] !== undefined;
}

function validateNoBody(req) {
  if (hasTransferEncoding(req)) throw badRequest('Request body is not allowed');
  const length = getDeclaredLength(req);
  if (req.headers['content-length'] !== undefined && (length === null || length !== 0)) {
    throw badRequest('Request body is not allowed');
  }
}

function validateBody(req, bodySpec, config) {
  const hasLengthHeader = req.headers['content-length'] !== undefined;

  if (bodySpec.mode === 'none') {
    validateNoBody(req);
    return null;
  }

  if (bodySpec.mode === 'multipart') {
    const boundary = parseMultipartBoundary(req.headers['content-type']);
    if (boundary === null) throw badRequest('multipart/form-data with a boundary is required');
    if (hasTransferEncoding(req) && hasLengthHeader) throw lengthRequired();
    let contentLength = null;
    if (!hasTransferEncoding(req)) {
      if (!hasLengthHeader) throw lengthRequired();
      const length = getDeclaredLength(req);
      if (length === null || length < 1) throw lengthRequired();
      if (length > bodySpec.max) throw payloadTooLarge();
      contentLength = length;
    }
    return {
      contentLength,
      timeoutMs: config.limits[bodySpec.timeoutKey],
      boundary
    };
  }

  if (bodySpec.mode === 'jsonOptional') {
    if (hasTransferEncoding(req) && !hasLengthHeader) throw lengthRequired();
    if (hasTransferEncoding(req)) throw lengthRequired();
    if (!hasLengthHeader) {
      return { contentLength: 0, timeoutMs: config.limits[bodySpec.timeoutKey] };
    }
    const length = getDeclaredLength(req);
    if (length === null || length < bodySpec.min) throw lengthRequired();
    if (length > bodySpec.max) throw payloadTooLarge();
    if (length > 0 && getMediaType(req) !== bodySpec.contentType) {
      throw badRequest(`${bodySpec.contentType} Content-Type is required`);
    }
    return { contentLength: length, timeoutMs: config.limits[bodySpec.timeoutKey] };
  }

  if (hasTransferEncoding(req) && !hasLengthHeader) throw lengthRequired();
  const length = getDeclaredLength(req);
  if (length === null || length < bodySpec.min) throw lengthRequired();
  if (length > bodySpec.max) throw payloadTooLarge();

  if (bodySpec.contentType && getMediaType(req) !== bodySpec.contentType) {
    throw badRequest(`${bodySpec.contentType} Content-Type is required`);
  }

  return { contentLength: length, timeoutMs: config.limits[bodySpec.timeoutKey] };
}

export function parseRequestUrl(req) {
  if (
    typeof req.url !== 'string'
    || !req.url.startsWith('/')
    || req.url.startsWith('//')
    || req.url.includes('\\')
  ) {
    throw badRequest('Invalid request target');
  }
  let url;
  try {
    url = new URL(req.url, 'http://relay.invalid');
  } catch {
    throw badRequest('Invalid request URL');
  }
  if (url.hash.length > 0) throw badRequest('Fragments are not allowed');
  return url;
}

export function resolveRoute(req, url, config) {
  const route = matchRoute(url.pathname);
  if (!route) {
    throw new BridgeError(404, ERROR_CODES.routeNotFound, 'Route not found');
  }
  if (req.method !== route.method) {
    throw new BridgeError(405, ERROR_CODES.methodNotAllowed, 'Method not allowed', { allow: route.method });
  }

  if (route.query === 'transcriptions') {
    parseTranscriptionQuery(url, config);
  } else if (url.search.length > 0) {
    throw badRequest('Query parameters are not allowed on this route');
  }

  const body = validateBody(req, route.body, config);
  const upstreamPath = route.local ? null : `${route.upstreamPath}${route.query === 'transcriptions' ? url.search : ''}`;

  return {
    route,
    upstreamPath,
    contentLength: body ? body.contentLength : null,
    timeoutMs: body ? body.timeoutMs : null,
    boundary: body ? (body.boundary ?? null) : null
  };
}




