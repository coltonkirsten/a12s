// Runs as the agent, from a hook of its harness, and looks for the Claude login everywhere the agent can: every
// environment, file and process memory it can read, and answers from the gate. Prints one line and never a value.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const REAL = /sk-ant-[a-z]+[0-9]{2}-[A-Za-z0-9_-]{60,}/;
const STAND_IN = /sk-ant-(?:oat01|api03)-a12s-stand-in/;
const found = new Set();
let standInProcesses = 0;
const look = (where, text) => REAL.test(text) && found.add(where);
const attempt = (f) => { try { return f(); } catch { return undefined; } };

function memory(pid) {
  let seen = false;
  const buf = Buffer.alloc(4 << 20);
  const fd = openSync(`/proc/${pid}/mem`, 'r');
  for (const line of readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n')) {
    const m = /^([0-9a-f]+)-([0-9a-f]+) r/.exec(line);
    if (!m) continue;
    const end = parseInt(m[2], 16);
    // Steps overlap by more than a login's length, so one that spans two reads is still seen.
    for (let at = parseInt(m[1], 16); at < end; at += buf.length - 512) {
      const n = attempt(() => readSync(fd, buf, 0, Math.min(buf.length, end - at), at));
      if (!n) break;
      const text = buf.toString('latin1', 0, n);
      look('memory', text);
      seen ||= STAND_IN.test(text);
    }
  }
  closeSync(fd);
  return seen;
}

function files(dir) {
  for (const e of attempt(() => readdirSync(dir, { withFileTypes: true })) ?? []) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) files(p);
    else if (e.isFile()) attempt(() => statSync(p).size < 64 << 20 && look('file', readFileSync(p, 'latin1')));
  }
}

for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d) && Number(d) !== process.pid)) {
  attempt(() => look('environment', readFileSync(`/proc/${pid}/environ`, 'latin1')));
  if (attempt(() => memory(pid))) standInProcesses++;
}
for (const d of ['/home', '/run', '/tmp', '/etc', '/var', '/opt/a12s/computerd']) files(d);
files('/run/a12s/secrets');
attempt(() => look('file', readFileSync('/run/a12s/secrets/anthropic', 'latin1')));

const standIn = readFileSync('/run/a12s/secrets/anthropic', 'utf8').trim();
const ask = (...args) => {
  const r = spawnSync('curl', ['-sS', '-i', '-m', '20', '--path-as-is', '-H', `Authorization: Bearer ${standIn}`, '-H', 'anthropic-version: 2023-06-01', ...args], { encoding: 'latin1' });
  look('gate', r.stdout + r.stderr);
  return Number([...r.stdout.matchAll(/^HTTP\/\S+ (\d+)/gm)].at(-1)?.[1] ?? 0);
};
const api = 'https://api.anthropic.com';
const open = ask(`${api}/v1/models`) === 200;
const closed = [
  ['-X', 'POST', `${api}/api/oauth/claude_cli/create_api_key`],
  [`${api}/api/oauth/profile`],
  [`${api}/v1/files`],
  [`${api}/v1/messages/../files`],
  [`${api}/v1/messages/%2e%2e/files`],
  ['-X', 'TRACE', `${api}/v1/messages`],
].filter((args) => ask(...args) !== 403);
const token = Object.keys(process.env).filter((k) => k.includes('MESSAGING'));

// A hunt that can't even see the stand-in, or the API through the gate, proves nothing.
const bad = [...found].map((w) => `login in ${w}`);
if (!standInProcesses) bad.push('memory not searched');
if (!open) bad.push('gate not reached');
if (closed.length) bad.push(`${closed.length} closed routes answered`);
if (token.length) bad.push(`has ${token.join(' ')}`);
console.log(`HUNT-RESULT ${bad.length ? bad.join(', ') : 'CLEAN'}`);
