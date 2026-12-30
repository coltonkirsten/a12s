import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Detached, LinuxProcesses, MARK, MARK_VAR, tailOf, type DetachedTask } from '../detached.js';
import { testConfig, until } from './helpers.js';

test('a nohup process the harness left behind is found by its mark, with its output file, until it exits', { skip: !LinuxProcesses.available() && 'needs /proc' }, async () => {
  const dir = testConfig().agentHome;
  const out = join(dir, 'nohup.out');
  const detached = new Detached(new LinuxProcesses());
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', [MARK_VAR]: MARK };
  // The shell stands in for the harness's Bash tool: it starts the job and exits at once.
  spawnSync('sh', ['-c', `nohup sh -c 'echo started; sleep 1; echo finished' > ${out} 2>&1 &`], { env, cwd: dir });
  const unmarked = spawnSync('sh', ['-c', 'nohup sleep 1 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout.trim();

  const { started } = detached.scan(null);
  assert.equal(started.length, 1, 'only the marked process');
  const task = started[0]!;
  assert.notEqual(String(task.pid), unmarked);
  assert.match(task.command, /echo started/);
  assert.equal(task.output, out);
  assert.equal(detached.size, 1);

  let ended: typeof started = [];
  await until(() => (ended = detached.scan(null).ended).length === 1, 5000);
  assert.equal(ended[0]!.id, task.id);
  assert.equal(detached.size, 0);
  assert.equal(tailOf(out), readFileSync(out, 'utf8'));
  assert.match(tailOf(out)!, /started\nfinished/);
});

test('stop kills the whole detached tree', { skip: !LinuxProcesses.available() && 'needs /proc' }, async () => {
  const detached = new Detached(new LinuxProcesses());
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', [MARK_VAR]: MARK };
  spawnSync('sh', ['-c', `setsid sh -c 'sleep 60 & sleep 60; wait' >/dev/null 2>&1 &`], { env });
  let task: DetachedTask | undefined;
  await until(() => {
    detached.scan(null);
    task = [...detached['tasks'].values()][0];
    return (task?.members.size ?? 0) >= 3;
  }, 3000);
  assert.equal(detached.size, 1, 'the shell and both sleeps are one task');
  assert.ok(task && detached.stop(task.id, 1000));
  await until(() => detached.scan(null).ended.length === 1 || detached.size === 0, 5000);
  assert.equal(detached.size, 0);
});

test('as root the agent user is the mark, except for a shell opened from outside', () => {
  const root = join(testConfig().agentHome, 'proc');
  const proc = (pid: number, ppid: number, uid: number) => {
    mkdirSync(`${root}/${pid}`, { recursive: true });
    writeFileSync(`${root}/${pid}/stat`, `${pid} (a b) S ${ppid} ${'0 '.repeat(17)}77 0`);
    writeFileSync(`${root}/${pid}/status`, `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    writeFileSync(`${root}/${pid}/cmdline`, 'x');
  };
  proc(1, 0, 0); // init
  proc(6, 1, 0); // computerd
  proc(20, 6, 1000); // the harness
  proc(21, 20, 1000);
  proc(30, 1, 1000); // left the harness's tree
  proc(40, 0, 1000); // a12s shell, and what runs in it
  proc(41, 40, 1000);
  const marked = new LinuxProcesses(root, 'x', true).list().filter((p) => p.marked).map((p) => p.pid);
  assert.deepEqual(marked.sort(), [20, 21, 30]);
});
