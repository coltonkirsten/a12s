import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { trustGate } from '../trust.js';
import { testConfig } from './helpers.js';

test('an agent with the Claude login trusts the fleet CA beside the public roots', () => {
  const cfg = testConfig({ credentials: ['anthropic'] });
  const roots = join(cfg.runDir, 'system.crt');
  writeFileSync(roots, 'PUBLIC');
  const env = trustGate(cfg, Buffer.from('FLEET\n'), roots);
  assert.equal(readFileSync(env.NODE_EXTRA_CA_CERTS!, 'utf8'), 'FLEET\n');
  assert.equal(readFileSync(env.SSL_CERT_FILE!, 'utf8'), 'PUBLIC\nFLEET\n');
  assert.equal(env.REQUESTS_CA_BUNDLE, env.SSL_CERT_FILE);
  assert.equal(statSync(env.SSL_CERT_FILE!).mode & 0o777, 0o644);
  assert.deepEqual(Object.keys(trustGate(cfg, Buffer.from('FLEET\n'), join(cfg.runDir, 'none'))), ['NODE_EXTRA_CA_CERTS']);
});

test('without the Claude login nothing changes about what is trusted', () => {
  const cfg = testConfig({ credentials: ['openai'] });
  assert.deepEqual(trustGate(cfg, Buffer.from('FLEET')), {});
  assert.equal(existsSync(cfg.trustDir), false);
});
