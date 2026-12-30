import { chmodSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, McpServer } from './adapters/adapter.js';
import { ClaudeAdapter } from './adapters/claude.js';
import { CodexAdapter } from './adapters/codex.js';
import type { HarnessDeps } from './adapters/spawn.js';
import { loadConfig, type Config } from './config.js';
import { Computer } from './computer.js';
import { credentialEnv } from './credentials.js';
import { checkAttach, prepareDirs, prepareKeep } from './dirs.js';
import { isDiskFull } from './disk.js';
import { Journal } from './journal.js';
import { controllerCall, sendToInbox, type TlsMaterial } from './send.js';
import { Skills } from './skills.js';
import { apiHandler, controllerOnly, localHandler } from './server.js';
import { trustGate } from './trust.js';
import { parseUses, wire } from './wiring.js';

function log(message: string): void {
  process.stderr.write(`computerd: ${message}\n`);
}

async function waitForTls(cfg: Config): Promise<TlsMaterial> {
  const files = ['ca.crt', 'cert.pem', 'key.pem'].map((f) => join(cfg.tlsDir, f));
  let logged = false;
  while (!files.every((f) => existsSync(f) && statSync(f).size > 0)) {
    if (!logged) log(`waiting for TLS material in ${cfg.tlsDir}`);
    logged = true;
    await new Promise((r) => setTimeout(r, 500));
  }
  const [ca, cert, key] = files.map((f) => readFileSync(f)) as [Buffer, Buffer, Buffer];
  return { ca, cert, key };
}

function mcpServers(cfg: Config): Record<string, McpServer> {
  const systemEnv: Record<string, string> = { A12S_SOCK: cfg.sockPath };
  if (cfg.send.length) systemEnv.A12S_SEND = cfg.send.join(',');
  return {
    a12s: { command: process.execPath, args: [join(dirname(fileURLToPath(import.meta.url)), 'systemtools.js')], env: systemEnv, alwaysLoad: true },
  };
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  log(`starting for ${cfg.computer} (${cfg.harness.kind} ${cfg.harness.version}, root=${cfg.isRoot})`);
  checkAttach(cfg);
  prepareDirs(cfg);
  prepareKeep(cfg);
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const tls = await waitForTls(cfg);

  const wiring = await wire(parseUses(cfg.uses), cfg.proxy, log);
  const servers = { ...wiring.mcpServers, ...mcpServers(cfg) };
  const deps: HarnessDeps = { cfg, credentialEnv: () => credentialEnv(cfg), mcpServers: servers, trustEnv: trustGate(cfg, tls.ca), wiringEnv: wiring.env };
  const adapter: Adapter = cfg.harness.kind === 'codex' ? new CodexAdapter(deps) : new ClaudeAdapter(deps);
  const computer = new Computer(cfg, journal, adapter, servers);
  const skills = cfg.controller ? new Skills(cfg, (method, path, payload, headers) => controllerCall(cfg, tls, method, path, payload, headers), log) : null;
  computer.skills = skills;

  rmSync(cfg.sockPath, { force: true });
  const local = createHttpServer(localHandler(computer, cfg.send.length ? (req) => sendToInbox(cfg, tls, req) : null, skills));
  await new Promise<void>((r) => local.listen(cfg.sockPath, r));
  chmodSync(cfg.sockPath, 0o666);

  const api = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, controllerOnly(apiHandler(computer, journal)));
  await new Promise<void>((r) => api.listen(cfg.port, r));
  log(`listening on :${cfg.port} (mTLS) and ${cfg.sockPath}`);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: closing admission and interrupting the active turn`);
    await computer.shutdown();
    local.close();
    api.close();
    api.closeAllConnections();
    journal.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  // A full home drive must not end computerd: it would only start again into the same full disk. It stays up,
  // reports disk-full, and carries on once a journal write succeeds again.
  const onError = (err: unknown) => {
    if (!isDiskFull(err)) {
      log(`fatal: ${(err as Error)?.stack ?? String(err)}`);
      process.exit(1);
    }
    if (computer.phase !== 'disk-full') log(`home disk full: ${(err as Error).message}`);
    computer.enterDiskFull();
  };
  process.on('uncaughtException', onError);
  process.on('unhandledRejection', onError);

  for (;;) {
    try {
      await computer.start();
      break;
    } catch (err) {
      onError(err);
      await new Promise((r) => setTimeout(r, DISK_RETRY_MS));
    }
  }
  log(`ready: ${JSON.stringify(computer.status())}`);
}

const DISK_RETRY_MS = 15_000;

main().catch((err: Error) => {
  log(`fatal: ${err.stack ?? err.message}`);
  process.exit(1);
});
