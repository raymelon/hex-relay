import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Short typed codes are one-time enrollment secrets, never long-lived API keys.
export const PAIRING_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 6;

function pairingError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function normalizePairingCode(value) {
  if (typeof value !== 'string') return '';
  return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function formatPairingCode(code) {
  return code.length === PAIRING_CODE_LENGTH ? `${code.slice(0, 3)}-${code.slice(3)}` : code;
}

export function sanitizeDeviceName(value) {
  if (typeof value !== 'string') return 'Windows PC';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
  return cleaned || 'Windows PC';
}

export function pairingHash(code) {
  return crypto.createHash('sha256').update(normalizePairingCode(code), 'ascii').digest('hex');
}

function hashDeviceToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

// Pure in-memory reference implementation used to define code generation and enrollment rules.
export function createPairingManager({
  ttlMs = 120000,
  maxAttempts = 5,
  now = Date.now,
  randomBytes = (n) => crypto.randomBytes(n)
} = {}) {
  let active = null;

  function pending() {
    if (active && now() >= active.expiresAt) active = null;
    if (!active) return null;
    return { code: formatPairingCode(active.code), expiresAt: active.expiresAt, attemptsRemaining: maxAttempts - active.attempts };
  }

  function start() {
    const bytes = randomBytes(PAIRING_CODE_LENGTH);
    let code = '';
    for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) code += PAIRING_ALPHABET[bytes[i] % PAIRING_ALPHABET.length];
    active = { code, expiresAt: now() + ttlMs, attempts: 0 };
    return pending();
  }

  function cancel() {
    active = null;
  }

  function enroll(rawCode, rawName) {
    if (!active) throw Object.assign(new Error('No active pairing request'), { code: 'pairing_inactive' });
    if (now() >= active.expiresAt) {
      active = null;
      throw Object.assign(new Error('Pairing code expired'), { code: 'pairing_expired' });
    }
    const supplied = normalizePairingCode(rawCode);
    active.attempts += 1;
    const left = maxAttempts - active.attempts;
    const expected = Buffer.from(active.code, 'ascii');
    const actual = Buffer.from(supplied.padEnd(PAIRING_CODE_LENGTH, '!').slice(0, PAIRING_CODE_LENGTH), 'ascii');
    const matches = supplied.length === PAIRING_CODE_LENGTH && crypto.timingSafeEqual(expected, actual);
    if (!matches) {
      if (left <= 0) active = null;
      throw Object.assign(new Error('Invalid pairing code'), { code: 'pairing_invalid', attemptsRemaining: Math.max(0, left) });
    }
    active = null;
    const token = randomBytes(32).toString('base64url');
    return {
      device: {
        id: `device-${randomBytes(8).toString('hex')}`,
        name: sanitizeDeviceName(rawName),
        tokenSha256: hashDeviceToken(token),
        enabled: true
      },
      token
    };
  }

  return { start, pending, cancel, enroll };
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function unlinkQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already absent.
  }
}

// Host <-> relay pairing handshake uses small JSON files inside the restricted runtime directory.
// The state file stores only a hash of the short code. Raw device tokens exist only in the HTTP response.
export function createPairingStore({
  runtimeDir,
  configPath,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  approvalTimeoutMs = 90000,
  maxAttempts = 5,
  randomBytes = (n) => crypto.randomBytes(n)
} = {}) {
  if (typeof runtimeDir !== 'string' || runtimeDir.length === 0) throw new Error('runtimeDir is required');
  if (typeof configPath !== 'string' || configPath.length === 0) throw new Error('configPath is required');
  const files = {
    state: path.join(runtimeDir, 'pairing-state.json'),
    pending: path.join(runtimeDir, 'pairing-pending.json'),
    decision: path.join(runtimeDir, 'pairing-decision.json'),
    result: path.join(runtimeDir, 'pairing-result.json')
  };
  let attempts = { codeHash: null, count: 0 };
  const lastUsagePersist = new Map();

  // Called only after a device credential authenticated successfully. Persist at most once a minute per device.
  function noteUsage(deviceId, devices) {
    if (!Array.isArray(devices)) return;
    const device = devices.find((candidate) => candidate.id === deviceId);
    if (!device) return;
    const timestamp = new Date(now()).toISOString();
    device.lastUsedAt = timestamp;
    const previous = lastUsagePersist.get(deviceId);
    if (previous !== undefined && now() - previous < 60000) return;
    lastUsagePersist.set(deviceId, now());
    const raw = readJson(configPath);
    if (!raw || !Array.isArray(raw.devices)) return;
    const rawDevice = raw.devices.find((candidate) => candidate && candidate.id === deviceId);
    if (!rawDevice) return;
    rawDevice.lastUsedAt = timestamp;
    try {
      writeJsonAtomic(configPath, raw);
    } catch {
      // Usage metadata must never turn a valid authenticated request into an error.
    }
  }

  async function enroll(rawCode, rawName, devices, clientId = null) {
    const state = readJson(files.state);
    if (
      !state ||
      typeof state.codeHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(state.codeHash) ||
      !Number.isFinite(state.expiresAt)
    ) {
      throw pairingError(404, 'pairing_inactive', 'No active pairing request on the host');
    }
    if (now() >= state.expiresAt) {
      if (attempts.codeHash === state.codeHash) attempts = { codeHash: null, count: 0 };
      throw pairingError(410, 'pairing_expired', 'Pairing code expired');
    }

    if (attempts.codeHash !== state.codeHash) attempts = { codeHash: state.codeHash, count: 0 };
    const supplied = normalizePairingCode(rawCode);
    const suppliedHash = Buffer.from(pairingHash(rawCode), 'hex');
    const expectedHash = Buffer.from(state.codeHash, 'hex');
    const correct =
      supplied.length === PAIRING_CODE_LENGTH &&
      suppliedHash.length === expectedHash.length &&
      crypto.timingSafeEqual(suppliedHash, expectedHash);
    attempts.count += 1;
    if (!correct) {
      if (attempts.count >= maxAttempts) {
        unlinkQuietly(files.state);
        attempts = { codeHash: null, count: 0 };
      }
      throw pairingError(401, 'pairing_invalid', 'Invalid or expired pairing code');
    }

    if (fs.existsSync(files.pending)) {
      const stale = readJson(files.pending);
      const expiredPending = !stale || !Number.isFinite(stale.createdAt) || now() - stale.createdAt > approvalTimeoutMs;
      if (!expiredPending) throw pairingError(409, 'pairing_busy', 'Another pairing approval is already pending');
      unlinkQuietly(files.pending);
    }

    const requestId = randomBytes(12).toString('hex');
    const deviceName = sanitizeDeviceName(rawName);
    writeJsonAtomic(files.pending, { requestId, deviceName, createdAt: now() });

    let decision = null;
    const deadline = now() + approvalTimeoutMs;
    while (now() < deadline) {
      const candidate = readJson(files.decision);
      if (candidate && candidate.requestId === requestId) {
        decision = candidate;
        break;
      }
      await sleep(150);
    }
    unlinkQuietly(files.pending);

    if (!decision) throw pairingError(408, 'pairing_timeout', 'Pairing approval timed out');
    if (decision.allow !== true) {
      unlinkQuietly(files.state);
      try {
        writeJsonAtomic(files.result, { requestId, ok: false, denied: true });
      } catch {
        // The browser still receives the denial even if the host console closed.
      }
      throw pairingError(403, 'pairing_denied', 'Pairing was denied on the host');
    }

    if (!Array.isArray(devices)) throw pairingError(500, 'pairing_failed', 'Host device list unavailable');
    const token = randomBytes(32).toString('base64url');
    const clientKeyHash = typeof clientId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(clientId) ? hashDeviceToken(clientId) : null;
    let existingIndex = clientKeyHash === null ? -1 : devices.findIndex((candidate) => candidate && candidate.clientKeyHash === clientKeyHash);
    // Migrate a pre-client-ID single-device install: the next pairing from its only computer updates that record.
    if (existingIndex < 0 && clientKeyHash !== null && devices.length === 1 && devices[0] && !devices[0].clientKeyHash) existingIndex = 0;
    const device = {
      id: existingIndex >= 0 ? devices[existingIndex].id : `device-${randomBytes(8).toString('hex')}`,
      name: deviceName,
      tokenSha256: hashDeviceToken(token),
      enabled: true,
      pairedAt: new Date(now()).toISOString()
    };
    if (clientKeyHash !== null) device.clientKeyHash = clientKeyHash;
    if (existingIndex < 0 && devices.some((candidate) => candidate.id === device.id)) {
      throw pairingError(500, 'pairing_failed', 'Pairing identifier collision');
    }

    const raw = readJson(configPath);
    if (!raw || !Array.isArray(raw.devices)) throw pairingError(500, 'pairing_failed', 'Host config unavailable');
    const rawIndex = raw.devices.findIndex((candidate) => candidate && candidate.id === device.id);
    if (existingIndex < 0 && rawIndex >= 0) {
      throw pairingError(500, 'pairing_failed', 'Pairing identifier collision');
    }
    if (rawIndex >= 0) raw.devices[rawIndex] = device; else raw.devices.push(device);
    writeJsonAtomic(configPath, raw);
    if (existingIndex >= 0) devices[existingIndex] = device; else devices.push(device);
    unlinkQuietly(files.state);
    try {
      writeJsonAtomic(files.result, { requestId, ok: true, deviceId: device.id, name: device.name });
    } catch {
      // The token response does not depend on the host console receiving its status line.
    }
    return { device, token };
  }

  return { enroll, noteUsage, files };
}
