import fs from 'node:fs';
import path from 'node:path';

const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const DEFAULT_ALLOWED_MODELS = ['parakeet_unified_en'];
const DEFAULT_LIMITS = Object.freeze({
  uploadTimeoutMs: 30000,
  audioChunkTimeoutMs: 5000
});

function fail(message) {
  throw new Error(`Invalid hex-relay config: ${message}`);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(`${field} must be a non-empty string`);
  }
  return value;
}

function validateTimeout(value, field) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0x7fffffff) {
    fail(`${field} must be a positive integer`);
  }
  return value;
}

export function isLoopbackHost(host) {
  return typeof host === 'string' && LOOPBACK_HOSTS.has(host.toLowerCase());
}

export function normalizeConfig(rawConfig, baseDir = process.cwd()) {
  if (!isObject(rawConfig)) fail('root must be a JSON object');

  const listen = rawConfig.listen;
  if (!isObject(listen)) fail('listen must be an object');
  const host = requireNonEmptyString(listen.host, 'listen.host');
  if (!Number.isInteger(listen.port) || listen.port < 0 || listen.port > 65535) {
    fail('listen.port must be an integer from 0 to 65535');
  }

  let tls = null;
  if (rawConfig.tls !== undefined && rawConfig.tls !== null) {
    if (!isObject(rawConfig.tls)) fail('tls must be an object when provided');
    const certFile = requireNonEmptyString(rawConfig.tls.certFile, 'tls.certFile');
    const keyFile = requireNonEmptyString(rawConfig.tls.keyFile, 'tls.keyFile');
    tls = {
      certFile: path.resolve(baseDir, certFile),
      keyFile: path.resolve(baseDir, keyFile)
    };
  }

  if (!isLoopbackHost(host) && tls === null) {
    fail('tls with certFile and keyFile is required for a non-loopback listen.host');
  }

  const hexDiscoveryFile = requireNonEmptyString(rawConfig.hexDiscoveryFile, 'hexDiscoveryFile');

  const pairingEnabled = rawConfig.pairing?.enabled === true || rawConfig.pairingEnabled === true;
  if (!Array.isArray(rawConfig.devices) || (rawConfig.devices.length === 0 && !pairingEnabled)) {
    fail('devices must be a non-empty array (or empty when pairing.enabled is true)');
  }
  const seenIds = new Set();
  const devices = rawConfig.devices.map((device, index) => {
    if (!isObject(device)) fail(`devices[${index}] must be an object`);
    const id = requireNonEmptyString(device.id, `devices[${index}].id`);
    if (seenIds.has(id)) fail(`devices[${index}].id must be unique`);
    seenIds.add(id);
    if (typeof device.tokenSha256 !== 'string' || !TOKEN_HASH_RE.test(device.tokenSha256)) {
      fail(`devices[${index}].tokenSha256 must be 64 lowercase hex characters`);
    }
    if (typeof device.enabled !== 'boolean') {
      fail(`devices[${index}].enabled must be a boolean`);
    }
    const normalized = {
      id,
      tokenSha256: device.tokenSha256,
      enabled: device.enabled
    };
    if (typeof device.name === 'string') normalized.name = device.name;
    if (typeof device.pairedAt === 'string') normalized.pairedAt = device.pairedAt;
    if (typeof device.lastUsedAt === 'string') normalized.lastUsedAt = device.lastUsedAt;
    if (typeof device.clientKeyHash === 'string') normalized.clientKeyHash = device.clientKeyHash;
    return normalized;
  });
  if (!pairingEnabled && !devices.some((device) => device.enabled)) {
    fail('at least one enabled device is required');
  }

  let allowedModels = [...DEFAULT_ALLOWED_MODELS];
  if (rawConfig.allowedModels !== undefined) {
    if (!Array.isArray(rawConfig.allowedModels) || rawConfig.allowedModels.length === 0) {
      fail('allowedModels must be a non-empty array of model names');
    }
    allowedModels = [];
    const seenModels = new Set();
    for (let i = 0; i < rawConfig.allowedModels.length; i += 1) {
      const model = rawConfig.allowedModels[i];
      if (typeof model !== 'string' || model.length === 0) {
        fail(`allowedModels[${i}] must be a non-empty string`);
      }
      if (!seenModels.has(model)) {
        seenModels.add(model);
        allowedModels.push(model);
      }
    }
  }

  const rawLimits = rawConfig.limits === undefined ? {} : rawConfig.limits;
  if (!isObject(rawLimits)) fail('limits must be an object when provided');
  const uploadTimeoutMs = rawLimits.uploadTimeoutMs === undefined
    ? DEFAULT_LIMITS.uploadTimeoutMs
    : validateTimeout(rawLimits.uploadTimeoutMs, 'limits.uploadTimeoutMs');
  const audioChunkTimeoutMs = rawLimits.audioChunkTimeoutMs === undefined
    ? DEFAULT_LIMITS.audioChunkTimeoutMs
    : validateTimeout(rawLimits.audioChunkTimeoutMs, 'limits.audioChunkTimeoutMs');

  let allowedOrigins = [];
  if (rawConfig.cors !== undefined) {
    if (!isObject(rawConfig.cors)) fail('cors must be an object when provided');
    const rawOrigins = rawConfig.cors.allowedOrigins === undefined ? [] : rawConfig.cors.allowedOrigins;
    if (!Array.isArray(rawOrigins)) fail('cors.allowedOrigins must be an array');
    const seenOrigins = new Set();
    for (let i = 0; i < rawOrigins.length; i += 1) {
      const origin = rawOrigins[i];
      if (typeof origin !== 'string' || origin.length === 0 || origin.includes('*')) {
        fail(`cors.allowedOrigins[${i}] must be an explicit origin without wildcards`);
      }
      let parsedOrigin;
      try {
        parsedOrigin = new URL(origin);
      } catch {
        fail(`cors.allowedOrigins[${i}] must be an explicit http(s) origin`);
      }
      if ((parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') || parsedOrigin.origin !== origin) {
        fail(`cors.allowedOrigins[${i}] must be an explicit http(s) origin without path or credentials`);
      }
      if (!seenOrigins.has(origin)) {
        seenOrigins.add(origin);
        allowedOrigins.push(origin);
      }
    }
  }

  return {
    listen: { host, port: listen.port },
    tls,
    hexDiscoveryFile: path.resolve(baseDir, hexDiscoveryFile),
    devices,
    pairingEnabled,
    allowedModels,
    limits: { uploadTimeoutMs, audioChunkTimeoutMs },
    cors: { allowedOrigins }
  };
}

export function loadConfig(configPath) {
  let text;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    throw new Error('Unable to read hex-relay config file');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Invalid hex-relay config: file is not valid JSON');
  }
  const resolvedPath = path.resolve(configPath);
  const configDir = path.dirname(resolvedPath);
  const config = normalizeConfig(raw, configDir);
  Object.defineProperty(config, '__configDir', {
    value: configDir,
    enumerable: false,
    configurable: false,
    writable: false
  });
  Object.defineProperty(config, '__configPath', { value: resolvedPath, enumerable: false });
  return config;
}


