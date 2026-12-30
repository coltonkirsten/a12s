import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_LOGIN, type Config } from './config.js';

const SYSTEM_ROOTS = '/etc/ssl/certs/ca-certificates.crt';

/**
 * The Controller ends the TLS of tunnels to the Claude API to put the login on, so what runs here must trust the
 * fleet's CA as well as the public ones. Returns the variables that say so to Node, OpenSSL (curl, Python) and requests.
 */
export function trustGate(cfg: Config, ca: Buffer, systemRoots = SYSTEM_ROOTS): Record<string, string> {
  if (!cfg.credentials.includes(CLAUDE_LOGIN)) return {};
  mkdirSync(cfg.trustDir, { recursive: true, mode: 0o755 });
  const own = join(cfg.trustDir, 'fleet-ca.crt');
  writeFileSync(own, ca, { mode: 0o644 });
  const env: Record<string, string> = { NODE_EXTRA_CA_CERTS: own };
  // These replace the program's roots instead of adding to them.
  if (existsSync(systemRoots)) {
    const all = join(cfg.trustDir, 'roots.crt');
    writeFileSync(all, Buffer.concat([readFileSync(systemRoots), Buffer.from('\n'), ca]), { mode: 0o644 });
    env.SSL_CERT_FILE = env.REQUESTS_CA_BUNDLE = all;
  }
  return env;
}
