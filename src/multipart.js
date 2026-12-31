import { BridgeError, ERROR_CODES } from './errors.js';

const HEADER_END = Buffer.from('\r\n\r\n');
const MAX_PART_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 64 * 1024;
const KNOWN_FIELDS = new Set(['model', 'language', 'response_format', 'prompt']);

function malformed(message) {
  return new BridgeError(400, ERROR_CODES.badRequest, message);
}

function payloadTooLarge() {
  return new BridgeError(413, ERROR_CODES.payloadTooLarge, 'Multipart request body is too large');
}

function splitHeaderParts(value) {
  const parts = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const ch of value) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (quoted && ch === '\\') {
      current += ch;
      escaped = true;
    } else if (ch === '"') {
      quoted = !quoted;
      current += ch;
    } else if (ch === ';' && !quoted) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (quoted || escaped) throw malformed('Malformed header parameters');
  parts.push(current.trim());
  return parts;
}

function unquoteParameter(raw) {
  const value = raw.trim();
  if (value.length > 0 && value[0] !== '"') {
    if (value.includes('"')) throw malformed('Malformed header parameter');
    return value;
  }
  let result = '';
  for (let i = 1; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\') {
      i += 1;
      if (i >= value.length) throw malformed('Malformed header parameter');
      result += value[i];
    } else if (ch === '"') {
      if (i !== value.length - 1) throw malformed('Malformed header parameter');
      return result;
    } else {
      result += ch;
    }
  }
  throw malformed('Malformed header parameter');
}

function parseParameterizedHeader(value, expectedFirst = null) {
  if (typeof value !== 'string' || value.length === 0) throw malformed('Missing header value');
  const parts = splitHeaderParts(value);
  const first = parts[0].toLowerCase();
  if (!first) throw malformed('Missing header type');
  if (expectedFirst !== null && first !== expectedFirst) {
    throw malformed(`Expected ${expectedFirst} header`);
  }
  const params = new Map();
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.length === 0) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) throw malformed('Malformed header parameter');
    const key = part.slice(0, eq).trim().toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(key)) throw malformed('Malformed header parameter');
    params.set(key, unquoteParameter(part.slice(eq + 1)));
  }
  return { value: first, params };
}

export function parseMultipartBoundary(contentType) {
  if (typeof contentType !== 'string') return null;
  let parsed;
  try {
    parsed = parseParameterizedHeader(contentType);
  } catch {
    return null;
  }
  if (parsed.value !== 'multipart/form-data') return null;
  const boundary = parsed.params.get('boundary');
  if (typeof boundary !== 'string' || boundary.length < 1 || boundary.length > 70) return null;
  if (!/^[\x20-\x7e]+$/.test(boundary) || boundary.endsWith(' ')) return null;
  return boundary;
}

class ChunkReader {
  constructor(stream) {
    this.stream = stream;
    this.queue = [];
    this.ended = false;
    this.error = null;
    this.waiter = null;

    stream.on('data', (chunk) => {
      stream.pause();
      this.queue.push(chunk);
      this.wake();
    });
    stream.on('end', () => {
      this.ended = true;
      this.wake();
    });
    stream.on('error', () => {
      this.error = malformed('Client upload interrupted');
      this.wake();
    });
    stream.on('aborted', () => {
      if (!this.ended) {
        this.error = malformed('Client upload interrupted');
        this.wake();
      }
    });
    stream.on('close', () => {
      if (!this.ended && this.error === null) {
        this.error = malformed('Client upload interrupted');
        this.wake();
      }
    });
    stream.pause();
  }

  wake() {
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve();
    }
  }

  async next() {
    for (;;) {
      if (this.queue.length > 0) return { value: this.queue.shift(), done: false };
      if (this.error !== null) throw this.error;
      if (this.ended) return { value: undefined, done: true };
      await new Promise((resolve) => {
        this.waiter = resolve;
        this.stream.resume();
      });
    }
  }
}

function parsePartHeaders(text) {
  const headers = {};
  for (const line of text.split('\r\n')) {
    if (line.length === 0) continue;
    if (/^[ \t]/.test(line)) throw malformed('Folded multipart part headers are not allowed');
    const colon = line.indexOf(':');
    if (colon <= 0) throw malformed('Malformed multipart part header');
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) throw malformed('Malformed multipart part header');
    if (Object.prototype.hasOwnProperty.call(headers, name)) {
      throw malformed('Duplicate multipart part header');
    }
    headers[name] = line.slice(colon + 1).trim();
  }
  return headers;
}

export async function* parseMultipart(req, boundary, options = {}) {
  const maxTotalBytes = options.maxTotalBytes ?? 67108864;
  const boundaryLine = Buffer.from(`--${boundary}`, 'latin1');
  const delimiter = Buffer.from(`\r\n--${boundary}`, 'latin1');
  const reader = new ChunkReader(req);

  let totalBytes = 0;
  let buf = Buffer.alloc(0);
  let state = 'start';
  let part = null;
  let fileSeen = false;
  const fieldsSeen = new Set();
  const events = [];

  const readMore = async () => {
    const item = await reader.next();
    if (item.done) return false;
    totalBytes += item.value.length;
    if (totalBytes > maxTotalBytes) throw payloadTooLarge();
    buf = buf.length === 0 ? item.value : Buffer.concat([buf, item.value]);
    return true;
  };

  const consumeData = (data) => {
    if (data.length === 0) return;
    if (part.kind === 'file') {
      part.size += data.length;
      events.push({ type: 'fileData', chunk: data });
    } else if (part.kind === 'field') {
      if (part.size + data.length > MAX_FIELD_BYTES) {
        throw new BridgeError(413, ERROR_CODES.payloadTooLarge, 'Multipart form field is too large');
      }
      part.size += data.length;
      part.chunks.push(data);
    }
  };

  for (;;) {
    if (state === 'start') {
      while (buf.length < boundaryLine.length + 2) {
        if (!(await readMore())) throw malformed('Malformed multipart body');
      }
      if (!buf.subarray(0, boundaryLine.length).equals(boundaryLine)) {
        throw malformed('Malformed multipart boundary');
      }
      const suffix = buf.subarray(boundaryLine.length, boundaryLine.length + 2).toString('latin1');
      if (suffix === '--') {
        buf = buf.subarray(boundaryLine.length + 2);
        state = 'epilogue';
      } else if (suffix === '\r\n') {
        buf = buf.subarray(boundaryLine.length + 2);
        state = 'headers';
      } else {
        throw malformed('Malformed multipart boundary');
      }
    } else if (state === 'headers') {
      let idx = buf.indexOf(HEADER_END);
      while (idx === -1) {
        if (buf.length > MAX_PART_HEADER_BYTES) throw malformed('Multipart part headers are too large');
        if (!(await readMore())) throw malformed('Malformed multipart part headers');
        idx = buf.indexOf(HEADER_END);
      }
      if (idx > MAX_PART_HEADER_BYTES) throw malformed('Multipart part headers are too large');
      const headerText = buf.subarray(0, idx).toString('latin1');
      buf = buf.subarray(idx + 4);
      const headers = parsePartHeaders(headerText);
      const disposition = parseParameterizedHeader(headers['content-disposition'], 'form-data');
      const name = disposition.params.get('name');
      if (typeof name !== 'string' || name.length === 0) {
        throw malformed('Multipart part is missing a field name');
      }

      if (name === 'file') {
        if (fileSeen) throw malformed('Multiple file parts are not allowed');
        fileSeen = true;
        const contentType = headers['content-type'];
        if (typeof contentType !== 'string') {
          throw malformed('The file part must have Content-Type audio/wav');
        }
        const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
        if (mediaType !== 'audio/wav') {
          throw malformed('The file part must have Content-Type audio/wav');
        }
        let declaredPartLength = null;
        if (headers['content-length'] !== undefined) {
          if (!/^[0-9]+$/.test(headers['content-length'])) {
            throw malformed('Invalid file part Content-Length');
          }
          const value = Number(headers['content-length']);
          if (!Number.isSafeInteger(value) || value < 1) throw malformed('Invalid file part Content-Length');
          declaredPartLength = value;
        }
        part = { kind: 'file', size: 0 };
        events.push({
          type: 'fileStart',
          filename: disposition.params.get('filename') ?? null,
          declaredPartLength
        });
      } else if (KNOWN_FIELDS.has(name)) {
        if (fieldsSeen.has(name)) throw malformed(`Duplicate form field: ${name}`);
        fieldsSeen.add(name);
        part = { kind: 'field', name, chunks: [], size: 0 };
      } else {
        part = { kind: 'ignored' };
      }
      state = 'body';
      while (events.length > 0) yield events.shift();
    } else if (state === 'body') {
      for (;;) {
        const idx = buf.indexOf(delimiter);
        if (idx === -1) {
          const safe = buf.length - (delimiter.length - 1);
          if (safe > 0) {
            consumeData(buf.subarray(0, safe));
            buf = buf.subarray(safe);
          }
          while (events.length > 0) yield events.shift();
          if (!(await readMore())) throw malformed('Malformed multipart body: missing closing boundary');
          continue;
        }

        const after = idx + delimiter.length;
        if (buf.length < after + 2) {
          if (idx > 0) {
            consumeData(buf.subarray(0, idx));
            buf = buf.subarray(idx);
          }
          while (events.length > 0) yield events.shift();
          if (!(await readMore())) throw malformed('Truncated multipart boundary');
          continue;
        }

        const b1 = buf[after];
        const b2 = buf[after + 1];
        const isNext = b1 === 13 && b2 === 10;
        const isClose = b1 === 45 && b2 === 45;
        if (!isNext && !isClose) {
          consumeData(buf.subarray(0, idx + 1));
          buf = buf.subarray(idx + 1);
          while (events.length > 0) yield events.shift();
          continue;
        }

        if (idx > 0) {
          consumeData(buf.subarray(0, idx));
          buf = buf.subarray(after + 2);
        } else {
          buf = buf.subarray(after + 2);
        }
        if (part.kind === 'file') {
          events.push({ type: 'fileEnd', size: part.size });
        } else if (part.kind === 'field') {
          events.push({
            type: 'field',
            name: part.name,
            value: Buffer.concat(part.chunks).toString('utf8')
          });
        }
        part = null;
        state = isClose ? 'epilogue' : 'headers';
        while (events.length > 0) yield events.shift();
        break;
      }
    } else {
      buf = Buffer.alloc(0);
      while (await readMore()) {
        buf = Buffer.alloc(0);
      }
      break;
    }
  }

  if (part !== null) throw malformed('Malformed multipart body');
  yield { type: 'end' };
}
