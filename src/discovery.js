import fs from 'node:fs';

export class DiscoveryError extends Error {
  constructor() {
    super('Hex discovery unavailable');
    this.name = 'DiscoveryError';
  }
}

export function readDiscovery(discoveryFile) {
  let parsed;
  try {
    const text = fs.readFileSync(discoveryFile, 'utf8');
    parsed = JSON.parse(text);
  } catch {
    throw new DiscoveryError();
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DiscoveryError();
  }

  const { port, token } = parsed;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DiscoveryError();
  }
  if (typeof token !== 'string' || token.length === 0 || /[\r\n]/.test(token)) {
    throw new DiscoveryError();
  }

  return { port, token };
}
