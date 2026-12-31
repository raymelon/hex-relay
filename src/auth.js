import crypto from 'node:crypto';

export function hashToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest();
}

export function parseBearer(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+([^ \t]+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

export function authenticate(req, devices) {
  const rawToken = parseBearer(req.headers.authorization);
  if (rawToken === null) return null;

  const candidate = hashToken(rawToken);
  let matched = null;

  for (const device of devices) {
    const expected = Buffer.from(device.tokenSha256, 'hex');
    const equal = expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
    if (equal && device.enabled) matched = device.id;
  }

  return matched;
}
