import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createRelay } from './server.js';

const USAGE = 'Usage: node src/main.js --config <path>';

function parseArgs(argv) {
  let configPath = null;
  let shutdownOnStdin = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--config') {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value.trim().length === 0 || value.startsWith('--')) {
        throw new Error(USAGE);
      }
      configPath = value;
      i += 1;
    } else if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (value.trim().length === 0) {
        throw new Error(USAGE);
      }
      configPath = value;
    } else if (arg === '--shutdown-on-stdin') {
      shutdownOnStdin = true;
    } else {
      throw new Error(USAGE);
    }
  }
  return { configPath, shutdownOnStdin };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let configPath;
  let shutdownOnStdin;
  try {
    const parsed = parseArgs(argv);
    configPath = parsed.configPath;
    shutdownOnStdin = parsed.shutdownOnStdin;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }

  if (configPath === null || configPath.trim().length === 0) {
    configPath = env.HEX_RELAY_CONFIG ?? null;
  }
  if (configPath === null || configPath.trim().length === 0) {
    console.error('Usage: node src/main.js --config <path> (or set HEX_RELAY_CONFIG)');
    process.exitCode = 1;
    return;
  }

  let relay;
  try {
    const config = loadConfig(configPath);
    relay = createRelay(config);
    const bound = await relay.start();
    const scheme = config.tls === null ? 'http' : 'https';
    const hostForUrl = bound.host.includes(':') ? `[${bound.host}]` : bound.host;
    console.log(`hex-relay listening on ${scheme}://${hostForUrl}:${bound.port}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'hex-relay failed to start');
    process.exitCode = 1;
    if (relay) await relay.stop();
    return;
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await relay.stop();
    process.exit(0);
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  if (shutdownOnStdin) {
    let stdinBuffer = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      stdinBuffer += chunk;
      for (;;) {
        const newline = stdinBuffer.indexOf('\n');
        if (newline === -1) break;
        const line = stdinBuffer.slice(0, newline).replace(/\r$/, '').trim();
        stdinBuffer = stdinBuffer.slice(newline + 1);
        if (line === 'shutdown') {
          shutdown();
          return;
        }
      }
    });
    process.stdin.once('end', shutdown);
    process.stdin.once('error', shutdown);
    process.stdin.resume();
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null;
if (invokedPath !== null && import.meta.url === invokedPath) {
  main().catch(() => {
    console.error('hex-relay failed');
    process.exit(1);
  });
}


