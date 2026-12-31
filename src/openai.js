import http from 'node:http';
import { pipeline } from 'node:stream';
import { readDiscovery } from './discovery.js';
import { BridgeError, ERROR_CODES, sendBridgeError } from './errors.js';
import { parseMultipart } from './multipart.js';
import { buildDownstreamHeaders } from './proxy.js';

const MAX_FILE_BYTES = 67108864;
const SMALL_FILE_BUFFER_LIMIT = 1024 * 1024;
const MAX_SUCCESS_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_HEX_MODEL = 'parakeet_unified_en';

export function primaryHexModel(config) {
  if (config.allowedModels.includes(DEFAULT_HEX_MODEL)) return DEFAULT_HEX_MODEL;
  return config.allowedModels[0];
}

function unavailableError() {
  return new BridgeError(503, ERROR_CODES.upstreamUnavailable, 'Upstream service is unavailable');
}

function invalidUpstreamResponseError() {
  return new BridgeError(502, ERROR_CODES.upstreamUnavailable, 'Upstream returned an invalid transcription response');
}

export function buildModelsPayload(config) {
  return {
    object: 'list',
    data: config.allowedModels.map((id) => ({
      id,
      object: 'model',
      created: 0,
      owned_by: 'hex-relay'
    }))
  };
}

export function sendModelsResponse(res, config) {
  if (res.destroyed || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(buildModelsPayload(config)));
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store'
  });
  res.end(body);
}

function wavLengthFromHeader(header) {
  if (header.length < 12) return null;
  if (header.toString('latin1', 0, 4) !== 'RIFF') return null;
  if (header.toString('latin1', 8, 12) !== 'WAVE') return null;
  const riffSize = header.readUInt32LE(4);
  const total = riffSize + 8;
  if (!Number.isSafeInteger(total) || total < 12) return null;
  return total;
}

async function writeWithBackpressure(stream, buffer) {
  if (buffer.length === 0) return;
  if (stream.destroyed || stream.writableEnded) throw unavailableError();
  let ok;
  try {
    ok = stream.write(buffer);
  } catch {
    throw unavailableError();
  }
  if (ok) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(unavailableError());
    };
    const onClose = () => {
      cleanup();
      reject(unavailableError());
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
  });
}

async function readBoundedResponse(incoming, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > maxBytes) throw invalidUpstreamResponseError();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleUpstreamResponse(incoming, res) {
  if (res.destroyed || res.writableEnded) {
    incoming.destroy();
    return;
  }
  const statusCode = incoming.statusCode || 502;

  if (statusCode >= 200 && statusCode < 300) {
    let parsed;
    try {
      const body = await readBoundedResponse(incoming, MAX_SUCCESS_RESPONSE_BYTES);
      parsed = JSON.parse(body.toString('utf8'));
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      throw invalidUpstreamResponseError();
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.transcript !== 'string') {
      throw invalidUpstreamResponseError();
    }
    const rewritten = { text: parsed.transcript };
    if (Object.prototype.hasOwnProperty.call(parsed, 'durationMs')) {
      rewritten.durationMs = parsed.durationMs;
    }
    const payload = Buffer.from(JSON.stringify(rewritten));
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.length),
      'cache-control': 'no-store'
    });
    res.end(payload);
    return;
  }

  const headers = buildDownstreamHeaders(incoming.headers);
  try {
    if (incoming.statusMessage) {
      res.writeHead(statusCode, incoming.statusMessage, headers);
    } else {
      res.writeHead(statusCode, headers);
    }
  } catch {
    incoming.destroy();
    if (!res.destroyed) res.destroy();
    return;
  }
  pipeline(incoming, res, (error) => {
    if (error && !res.destroyed) res.destroy();
  });
}

export async function handleOpenAITranscription(req, res, options) {
  const { config, agent, plan } = options;
  const hexModel = primaryHexModel(config);
  const timeoutMs = plan.timeoutMs;

  let uploadTimer = null;
  let requestEnded = false;
  let timedOut = false;
  let downstreamGone = false;
  let upstreamReq = null;
  let upstreamIncoming = null;
  let upstreamStarted = false;
  let upstreamExpectedLength = null;
  let resolveResponse;
  let rejectResponse;

  const responsePromise = new Promise((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  responsePromise.catch(() => {});

  let mode = 'buffer';
  let expectedLength = null;
  let headerBuf = Buffer.alloc(0);
  let bufferedExpected = null;
  let fileChunks = [];
  let fileBufferedSize = 0;
  let fileSeen = false;
  let fileSize = 0;
  let bytesWritten = 0;
  let heldFinalByte = null;
  const fields = new Map();

  const clearUploadTimer = () => {
    if (uploadTimer !== null) {
      clearTimeout(uploadTimer);
      uploadTimer = null;
    }
  };

  const abortUpstream = () => {
    if (upstreamReq !== null && !upstreamReq.destroyed) upstreamReq.destroy();
    if (upstreamIncoming !== null && !upstreamIncoming.destroyed) upstreamIncoming.destroy();
  };

  const cleanup = () => {
    clearUploadTimer();
    abortUpstream();
  };

  const startUpstream = (contentLength) => {
    if (upstreamStarted) return;
    let discovery;
    try {
      discovery = readDiscovery(config.hexDiscoveryFile);
    } catch {
      throw unavailableError();
    }
    upstreamExpectedLength = contentLength;
    try {
      upstreamReq = http.request({
        host: '127.0.0.1',
        port: discovery.port,
        path: `/transcriptions?model=${encodeURIComponent(hexModel)}`,
        method: 'POST',
        headers: {
          host: `127.0.0.1:${discovery.port}`,
          authorization: `Bearer ${discovery.token}`,
          'content-type': 'audio/wav',
          'content-length': String(contentLength)
        },
        agent
      });
    } catch {
      throw unavailableError();
    }
    upstreamStarted = true;
    upstreamReq.on('response', (incoming) => {
      upstreamIncoming = incoming;
      incoming.pause();
      resolveResponse(incoming);
    });
    upstreamReq.on('error', () => {
      if (upstreamIncoming === null) rejectResponse(unavailableError());
    });
  };

  const writeStreamingData = async (data) => {
    if (data.length === 0) return;
    if (bytesWritten + data.length > expectedLength) {
      throw new BridgeError(400, ERROR_CODES.badRequest, 'WAV length does not match its header');
    }
    let toWrite = data;
    if (bytesWritten + data.length === expectedLength) {
      heldFinalByte = Buffer.from(data.subarray(data.length - 1));
      toWrite = data.subarray(0, data.length - 1);
    }
    bytesWritten += data.length;
    await writeWithBackpressure(upstreamReq, toWrite);
  };

  const switchToStreaming = async (totalLength) => {
    if (totalLength > MAX_FILE_BYTES) {
      throw new BridgeError(413, ERROR_CODES.payloadTooLarge, 'WAV file part is too large');
    }
    mode = 'stream';
    expectedLength = totalLength;
    startUpstream(totalLength);
    for (const chunk of fileChunks) {
      await writeStreamingData(chunk);
    }
    fileChunks = [];
    fileBufferedSize = 0;
  };

  const onFileData = async (data) => {
    if (mode === 'stream') {
      await writeStreamingData(data);
      return;
    }

    if (expectedLength === null && headerBuf.length < 12) {
      const need = 12 - headerBuf.length;
      headerBuf = Buffer.concat([headerBuf, data.subarray(0, Math.min(need, data.length))]);
      if (headerBuf.length === 12) bufferedExpected = wavLengthFromHeader(headerBuf);
    }

    fileChunks.push(data);
    fileBufferedSize += data.length;

    if (expectedLength === null) {
      const candidate = bufferedExpected;
      if (candidate !== null && candidate > MAX_FILE_BYTES) {
        throw new BridgeError(413, ERROR_CODES.payloadTooLarge, 'WAV file part is too large');
      }
      if (candidate !== null && candidate > SMALL_FILE_BUFFER_LIMIT) {
        await switchToStreaming(candidate);
      } else if (fileBufferedSize > SMALL_FILE_BUFFER_LIMIT) {
        throw new BridgeError(
          400,
          ERROR_CODES.badRequest,
          'Large WAV file part requires a valid RIFF size or part Content-Length'
        );
      }
    } else if (fileBufferedSize > SMALL_FILE_BUFFER_LIMIT) {
      throw new BridgeError(400, ERROR_CODES.badRequest, 'WAV length does not match its header');
    }
  };

  const onFileStart = async (event) => {
    fileSeen = true;
    fileChunks = [];
    fileBufferedSize = 0;
    headerBuf = Buffer.alloc(0);
    bufferedExpected = null;
    if (event.declaredPartLength !== null) {
      if (event.declaredPartLength > MAX_FILE_BYTES) {
        throw new BridgeError(413, ERROR_CODES.payloadTooLarge, 'WAV file part is too large');
      }
      expectedLength = event.declaredPartLength;
      if (expectedLength > SMALL_FILE_BUFFER_LIMIT) {
        await switchToStreaming(expectedLength);
      }
    }
  };

  const onFileEnd = () => {
    fileSize = mode === 'stream' ? bytesWritten : fileBufferedSize;
    if (mode === 'stream') {
      if (bytesWritten !== expectedLength) {
        throw new BridgeError(400, ERROR_CODES.badRequest, 'WAV length does not match its header');
      }
    } else if (expectedLength !== null) {
      if (fileBufferedSize !== expectedLength) {
        throw new BridgeError(400, ERROR_CODES.badRequest, 'WAV length does not match its header');
      }
    } else if (bufferedExpected !== null && fileBufferedSize !== bufferedExpected) {
      throw new BridgeError(400, ERROR_CODES.badRequest, 'WAV length does not match its header');
    }
  };

  const onRequestEnd = () => {
    requestEnded = true;
    clearUploadTimer();
  };

  res.on('close', () => {
    if (res.writableFinished) return;
    downstreamGone = true;
    cleanup();
  });

  res.once('finish', () => {
    clearUploadTimer();
    if (!req.complete && !req.destroyed) req.destroy();
  });

  req.once('end', onRequestEnd);
  if (req.readableEnded) onRequestEnd();

  uploadTimer = setTimeout(() => {
    if (requestEnded || timedOut) return;
    timedOut = true;
    cleanup();
    if (!res.headersSent) {
      sendBridgeError(res, new BridgeError(408, ERROR_CODES.uploadTimeout, 'Upload timed out'));
    } else {
      if (!res.destroyed) res.destroy();
      if (!req.destroyed) req.destroy();
    }
  }, timeoutMs);

  try {
    for await (const event of parseMultipart(req, plan.boundary, { maxTotalBytes: MAX_FILE_BYTES })) {
      if (event.type === 'field') {
        fields.set(event.name, event.value);
      } else if (event.type === 'fileStart') {
        await onFileStart(event);
      } else if (event.type === 'fileData') {
        await onFileData(event.chunk);
      } else if (event.type === 'fileEnd') {
        onFileEnd();
      }
    }

    if (!fileSeen) throw new BridgeError(400, ERROR_CODES.badRequest, 'A file form part is required');
    const clientModel = fields.get('model');
    if (typeof clientModel !== 'string' || clientModel.trim().length === 0) {
      throw new BridgeError(400, ERROR_CODES.badRequest, 'The model form field is required');
    }

    if (mode === 'stream') {
      if (upstreamIncoming === null) {
        if (heldFinalByte !== null) {
          const finalByte = heldFinalByte;
          heldFinalByte = null;
          await writeWithBackpressure(upstreamReq, finalByte);
        }
        if (upstreamReq !== null && !upstreamReq.writableEnded) upstreamReq.end();
      }
    } else {
      const body = Buffer.concat(fileChunks);
      startUpstream(body.length);
      await writeWithBackpressure(upstreamReq, body);
      if (!upstreamReq.writableEnded) upstreamReq.end();
    }

    const incoming = await responsePromise;
    await handleUpstreamResponse(incoming, res);
  } catch (error) {
    cleanup();
    if (timedOut || downstreamGone || res.writableEnded) return;
    if (res.headersSent) {
      if (!res.destroyed) res.destroy();
      return;
    }
    if (error instanceof BridgeError) {
      sendBridgeError(res, error);
    } else {
      sendBridgeError(res, invalidUpstreamResponseError());
    }
  }
}
