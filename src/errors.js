export const ERROR_CODES = Object.freeze({
  unauthorized: 'bridge_unauthorized',
  routeNotFound: 'bridge_route_not_found',
  methodNotAllowed: 'bridge_method_not_allowed',
  badRequest: 'bridge_bad_request',
  modelNotAllowed: 'bridge_model_not_allowed',
  lengthRequired: 'bridge_length_required',
  payloadTooLarge: 'bridge_payload_too_large',
  uploadTimeout: 'bridge_upload_timeout',
  upstreamUnavailable: 'bridge_upstream_unavailable'
});

export class BridgeError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'BridgeError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function sendBridgeError(res, error) {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  const body = JSON.stringify({
    error: {
      code: error.code,
      message: error.message
    }
  });
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    connection: 'close',
    ...error.headers
  };
  try {
    res.writeHead(error.status, headers);
    res.end(body);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

export function sendJsonError(res, status, code, message, headers = {}) {
  sendBridgeError(res, new BridgeError(status, code, message, headers));
}
