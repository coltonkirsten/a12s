import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Computer, HttpError, type TaskLimits } from '../computer.js';
import type { Config } from '../config.js';
import type { Proc, ProcessTable } from '../detached.js';
import { Journal } from '../journal.js';
import { isDiskFull, type DiskUsage } from '../disk.js';
import type { DatabaseSync } from 'node:sqlite';
import { testConfig, until } from './helpers.js';
import { StubAdapter } from './stub-adapter.js';

function setup(cfg: Config = testConfig(), limits?: TaskLimits, processes: ProcessTable | null = null) {
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const adapter = new StubAdapter();
  const computer = new Computer(cfg, journal, adapter, {}, 2_000, limits, processes, 20);
  const types = (turn?: string) => journal.after(0, turn ?? null, 1000).map((e) => e.type);
  const finished = (turn: string) => journal.turnInfo(turn)?.finished;
  return { cfg, journal, adapter, computer, types, finished };
}

const status = (p: Promise<unknown>) => p.then(() => 200, (e: unknown) => (e instanceof HttpError ? e.status : 500));

test('turns: not ready is 503, busy is 409, requestId is idempotent and a changed body is 409', async () => {
  const { cfg, journal, adapter, computer, finished } = setup();
  const req = { requestId: 'r1', session: 'new', prompt: 'hi' };
  assert.equal(await status(computer.submitTurn(req)), 503);
  await computer.start();

  const [a, b] = await Promise.all([computer.submitTurn(req), computer.submitTurn(req)]);
  assert.deepEqual(a, b, 'a retry racing the first request gets the same reply');
  assert.equal(adapter.inputs.length, 1, 'the harness ran once');
  assert.equal(await status(computer.submitTurn({ ...req, prompt: 'other' })), 409);
  assert.equal(await status(computer.submitTurn({ ...req, requestId: 'r2' })), 409, 'busy');
  assert.equal(computer.status().phase, 'busy');

  adapter.finish();
  await until(() => finished(a.turnId) === 'completed');
  assert.deepEqual(await computer.submitTurn(req), a, 'same reply after the turn ended');

  // A new process over the same journal (container replaced) still knows the request.
  const again = new Computer(cfg, journal, new StubAdapter(), {});
  await again.start();
  assert.deepEqual(await again.submitTurn(req), a);
  assert.equal(await status(again.submitTurn({ ...req, cwd: '/elsewhere' })), 409);
});

test('session: new writes the record, current resumes it with resumed: true', async () => {
  const { cfg, journal, adapter, computer, finished } = setup();
  await computer.start();
  const first = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'remember kiwi' });
  adapter.finish();
  await until(() => finished(first.turnId) === 'completed');
  assert.deepEqual(JSON.parse(readFileSync(join(cfg.stateDir, 'session.json'), 'utf8')), { sessionId: first.sessionId, harness: 'claude-code', cwd: cfg.agentHome });

  const second = await computer.submitTurn({ requestId: 'r2', session: 'current', prompt: 'the word?' });
  assert.equal(second.sessionId, first.sessionId);
  const started = journal.after(0, second.turnId, 10).find((e) => e.type === 'turn.started');
  assert.equal(started?.data.resumed, true);
  assert.equal(adapter.inputs[1]?.sessionId, first.sessionId);
  adapter.finish();
  await until(() => finished(second.turnId) === 'completed');
  assert.equal(journal.after(0, null, 100).filter((e) => e.type === 'session.changed').length, 1);
});

test('resume failure: resume.failed at wake and at prompt, resumePending stays, no fresh session', async () => {
  const cfg = testConfig();
  writeFileSync(join(cfg.stateDir, 'session.json'), JSON.stringify({ sessionId: 's_gone', harness: 'claude-code', cwd: cfg.agentHome }));
  const { journal, adapter, computer, types } = setup(cfg);
  await computer.start();
  assert.ok(types().includes('resume.failed'));
  assert.equal(computer.status().resumePending, true);

  const t = await computer.submitTurn({ requestId: 'r1', session: 'current', prompt: 'continue' });
  assert.deepEqual(t.sessionId, 's_gone');
  assert.deepEqual(types(t.turnId), ['turn.started', 'resume.failed', 'turn.finished']);
  assert.equal(journal.after(0, t.turnId, 10).at(-1)?.data.status, 'failed');
  assert.equal(adapter.inputs[0]?.sessionId, 's_gone', 'never asked for a fresh session');
  assert.deepEqual([computer.status().resumePending, computer.status().session, computer.status().phase], [true, 's_gone', 'ready']);

  const fresh = await computer.submitTurn({ requestId: 'r2', session: 'new', prompt: 'start over' });
  assert.notEqual(fresh.sessionId, 's_gone');
  assert.equal(computer.status().resumePending, false);
});

test('harness switch: the other harness\'s session ends at wake, so the next current Turn starts a fresh one', async () => {
  const cfg = testConfig(); // harness claude-code
  writeFileSync(join(cfg.stateDir, 'session.json'), JSON.stringify({ sessionId: 's_codex', harness: 'codex', cwd: '/home/agent/proj' }));
  const { journal, adapter, computer, types, finished } = setup(cfg);
  await computer.start();
  const ended = journal.after(0, null, 100).find((e) => e.type === 'session.changed');
  assert.deepEqual(ended?.data, { from: 's_codex', to: null, reason: 'harness changed from codex to claude-code' });
  assert.ok(!types().includes('resume.failed'));
  assert.deepEqual([computer.status().resumePending, computer.status().session], [false, null]);

  const t = await computer.submitTurn({ requestId: 'r1', session: 'current', prompt: 'hello' });
  assert.notEqual(t.sessionId, 's_codex');
  assert.equal(adapter.inputs[0]?.sessionId, null, 'never asked the harness to resume the other harness\'s session');
  assert.equal(adapter.inputs[0]?.cwd, cfg.agentHome);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  assert.ok(!types(t.turnId).includes('resume.failed'));
  assert.equal(computer.status().resumePending, false);

  // Waking again finds this harness's own session and ends nothing.
  const again = setup(cfg);
  await again.computer.start();
  assert.equal(again.computer.status().session, t.sessionId);
});

test('stop is idempotent and the turn ends interrupted; unknown turns are 404', async () => {
  const { computer, finished } = setup();
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'long' });
  assert.deepEqual(computer.stopTurn(t.turnId), { turnId: t.turnId, status: 'stopping' });
  await until(() => finished(t.turnId) === 'interrupted');
  assert.deepEqual(computer.stopTurn(t.turnId), { turnId: t.turnId, status: 'interrupted' });
  assert.throws(() => computer.stopTurn('t_nope'), (e: HttpError) => e.status === 404);
});

test('restart_harness: restarts after the turn, owes a continuation, and runs it only for the Controller', async () => {
  const { cfg, journal, adapter, computer, types, finished } = setup();
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'build an MCP' });
  computer.requestRestart();
  assert.equal(adapter.restarts, 0, 'not while the turn runs');
  adapter.finish();
  await until(() => adapter.restarts === 1 && computer.status().continuation !== null);
  const owed = computer.status().continuation as string;
  assert.match(owed, /^c_[0-9A-Z]{26}$/);
  assert.equal(adapter.inputs.length, 1, 'computerd starts nothing itself');
  const restarted = journal.after(0, null, 100).find((e) => e.type === 'harness.restarted');
  assert.deepEqual([restarted?.data.continuation, restarted?.data.parentTurn], [owed, t.turnId]);
  assert.ok(types().indexOf('harness.restarted') > types().indexOf('turn.finished'));

  // Survives a computerd restart (owed state comes back from the journal).
  const again = new Computer(cfg, journal, adapter, {});
  await again.start();
  assert.equal(again.status().continuation, owed);

  // Only the owed id runs; the prompt is computerd's.
  assert.equal(await status(again.submitTurn({ requestId: 'c_other', session: 'current', prompt: '', continuation: true })), 409);
  const c = await again.submitTurn({ requestId: owed, session: 'current', prompt: '', continuation: true });
  assert.match(adapter.inputs[1]?.prompt ?? '', /^a12s restarted your harness at your request/);
  assert.equal(adapter.inputs[1]?.sessionId, t.sessionId);
  await until(() => again.status().continuation === null);
  const dispatched = journal.after(0, c.turnId, 100).find((e) => e.type === 'turn.dispatched');
  assert.equal(dispatched?.data.continuation, owed, 'the flag clears in the same append as turn.dispatched');
  adapter.finish();
  await until(() => finished(c.turnId) === 'completed');
  // A replay returns the same turn; it never runs twice.
  assert.deepEqual(await again.submitTurn({ requestId: owed, session: 'current', prompt: '', continuation: true }), c);
  assert.equal(adapter.inputs.length, 2);
  assert.equal(journal.after(0, null, 100).filter((e) => e.type === 'turn.started').at(-1)?.data.resumed, true);
});

test('a continuation that fails before dispatch is abandoned, not retried', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  computer.requestRestart();
  adapter.finish();
  await until(() => computer.status().continuation !== null);
  const owed = computer.status().continuation as string;
  adapter.autoDispatch = false;
  const c = await computer.submitTurn({ requestId: owed, session: 'current', prompt: '', continuation: true });
  adapter.finish('failed');
  await until(() => finished(c.turnId) === 'failed');
  assert.equal(computer.status().continuation, null);
  assert.ok(journal.after(0, c.turnId, 100).some((e) => e.type === 'continuation.abandoned'));
  assert.equal(journal.turnSummary(c.turnId)?.dispatched, false);
});

test('turn.dispatched is journaled once, inbox is copied into turn.started, and the summary settles', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const inbox = { batch: 'b_1', pendingAfter: 0, messages: [{ id: 'm_1', seq: 1 }] };
  adapter.autoDispatch = false;
  const t = await computer.submitTurn({ requestId: 'b_1', session: 'new', prompt: 'p', inbox });
  assert.equal(journal.turnSummary(t.turnId)?.dispatched, false);
  adapter.dispatch();
  adapter.dispatch();
  await until(() => journal.turnSummary(t.turnId)?.dispatched === true);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  const evs = journal.after(0, t.turnId, 100);
  assert.equal(evs.filter((e) => e.type === 'turn.dispatched').length, 1);
  assert.deepEqual(evs.find((e) => e.type === 'turn.started')?.data.inbox, inbox);
  assert.deepEqual(journal.turnSummary(t.turnId), { turnId: t.turnId, requestId: 'b_1', dispatched: true, resumeFailed: false, finished: 'completed', error: null, session: t.sessionId });
  // A changed inbox under the same requestId is a different body.
  assert.equal(await status(computer.submitTurn({ requestId: 'b_1', session: 'new', prompt: 'p', inbox: { ...inbox, batch: 'b_2' } })), 409);
});

test('lookupOnly returns a known turn, else refuses the requestId for good', async () => {
  const { journal, adapter, computer } = setup();
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'b_1', session: 'new', prompt: 'p' });
  assert.deepEqual(await computer.submitTurn({ requestId: 'b_1', session: 'new', prompt: 'p', lookupOnly: true }), t);
  adapter.finish();
  assert.equal(await status(computer.submitTurn({ requestId: 'b_late', session: 'new', prompt: 'p', lookupOnly: true })), 404);
  assert.ok(journal.after(0, null, 100).some((e) => e.type === 'turn.refused' && e.data.requestId === 'b_late'));
  // The delayed original can never create that turn afterwards.
  assert.equal(await status(computer.submitTurn({ requestId: 'b_late', session: 'new', prompt: 'p' })), 404);
  assert.equal(adapter.inputs.length, 1);
});

test('shutdown closes admission and interrupts the active turn', async () => {
  const { computer, finished } = setup();
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'long' });
  await computer.shutdown(1000);
  assert.equal(finished(t.turnId), 'interrupted');
  assert.equal(await status(computer.submitTurn({ requestId: 'r2', session: 'new', prompt: 'x' })), 503);
});

test('acceptance is journaled before dispatch; a crash mid-turn ends it interrupted and never redispatches', async () => {
  const { cfg, journal, adapter, computer } = setup();
  await computer.start();
  let journaledBeforeDispatch = false;
  const original = adapter.startTurn.bind(adapter);
  adapter.startTurn = async (input) => {
    journaledBeforeDispatch = journal.findRequest('r1') !== undefined;
    return original(input);
  };
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'publish the release' });
  assert.ok(journaledBeforeDispatch);
  assert.equal(journal.turnInfo(t.turnId)?.session, t.sessionId, 'the new session id is recorded for idempotent replies');

  // computerd dies here: no turn.finished. A new process over the same journal:
  const fresh = new StubAdapter();
  const after = new Computer(cfg, journal, fresh, {});
  await after.start();
  assert.equal(journal.turnInfo(t.turnId)?.finished, 'interrupted');
  assert.equal(journal.after(0, t.turnId, 100).find((e) => e.type === 'turn.finished')?.data.error, 'computerd restarted');
  assert.deepEqual(await after.submitTurn({ requestId: 'r1', session: 'new', prompt: 'publish the release' }), t);
  assert.equal(fresh.inputs.length, 0, 'the retry did not reach the harness');
});

test('a damaged session record blocks session: current until session: new', async () => {
  const cfg = testConfig();
  writeFileSync(join(cfg.stateDir, 'session.json'), '{"sessionId": 42');
  const { adapter, computer, types } = setup(cfg);
  await computer.start();
  assert.deepEqual([computer.status().resumePending, computer.status().session], [true, null]);
  assert.ok(types().includes('resume.failed'));
  const t = await computer.submitTurn({ requestId: 'r1', session: 'current', prompt: 'continue the migration' });
  assert.deepEqual(types(t.turnId), ['turn.started', 'resume.failed', 'turn.finished']);
  assert.equal(adapter.inputs.length, 0, 'never started a fresh session');
  await computer.submitTurn({ requestId: 'r2', session: 'new', prompt: 'start over' });
  adapter.finish();
  assert.equal(computer.status().resumePending, false);
});

test('session record loading: missing is fresh, wrong shape is damaged', async () => {
  const { loadSessionRecord } = await import('../computer.js');
  const cfg = testConfig();
  const p = join(cfg.stateDir, 'session.json');
  assert.deepEqual(loadSessionRecord(p), { record: null, damaged: null });
  writeFileSync(p, '{"sessionId":"s","harness":"vim","cwd":"/home/agent"}');
  assert.match(loadSessionRecord(p).damaged ?? '', /damaged/);
  writeFileSync(p, '{"sessionId":"s","harness":"codex","cwd":"/home/agent"}');
  assert.deepEqual(loadSessionRecord(p), { record: { sessionId: 's', harness: 'codex', cwd: '/home/agent' }, damaged: null });
});

test('stop while the harness is still starting reaches the adapter and ends the turn interrupted', async () => {
  const { adapter, computer, finished } = setup();
  await computer.start();
  adapter.stallStart = true;
  const reply = computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  await until(() => computer.status().activeTurn !== null);
  computer.stopTurn(String(computer.status().activeTurn));
  const t = await reply;
  assert.equal(finished(t.turnId), 'interrupted');
  assert.equal(computer.status().phase, 'ready');
});

test('credential generation is acknowledged only once applied; a busy turn defers it to the idle boundary', async () => {
  const cfg = testConfig();
  writeFileSync(join(cfg.secretsDir, '.generation'), '1\n');
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const adapter = new StubAdapter();
  const computer = new Computer(cfg, journal, adapter, {}, 20);
  await computer.start();
  assert.equal(computer.status().credentialGeneration, 1);

  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'long' });
  writeFileSync(join(cfg.secretsDir, '.generation'), '2\n');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(computer.status().credentialGeneration, 1, 'not while the harness still runs on the old credentials');
  assert.equal(adapter.restarts, 0);
  adapter.finish();
  await until(() => computer.status().credentialGeneration === 2);
  assert.equal(adapter.restarts, 1);
  assert.equal(journal.turnInfo(t.turnId)?.finished, 'completed');

  writeFileSync(join(cfg.secretsDir, '.generation'), '3\n');
  await until(() => computer.status().credentialGeneration === 3);
  assert.equal(adapter.restarts, 2, 'idle: restarted then acknowledged');
  await computer.shutdown(100);
});

test('a stop that lands during the pre-dispatch credential restart cancels without dispatching', async () => {
  const cfg = testConfig();
  writeFileSync(join(cfg.secretsDir, '.generation'), '1\n');
  const { adapter, computer, finished } = setup(cfg);
  await computer.start();
  writeFileSync(join(cfg.secretsDir, '.generation'), '2\n');
  let release!: () => void;
  adapter.restartGate = new Promise((r) => (release = r));
  const reply = computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'publish' });
  await until(() => adapter.restarts === 1);
  computer.stopTurn(String(computer.status().activeTurn));
  release();
  const t = await reply;
  assert.equal(finished(t.turnId), 'interrupted');
  assert.equal(adapter.inputs.length, 0, 'the prompt never reached the harness');
});

test('failed credential wiring never advances the acknowledged generation', async () => {
  const cfg = testConfig({ credentials: ['github'] });
  writeFileSync(join(cfg.secretsDir, 'github'), 'ghp_1');
  writeFileSync(join(cfg.secretsDir, '.generation'), '1\n');
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const adapter = new StubAdapter();
  const computer = new Computer(cfg, journal, adapter, {}, 20);
  await computer.start();
  assert.equal(computer.status().credentialGeneration, 1);

  // Generation 2 arrives without the declared credential: idle apply, prompt-time and startup all keep 1.
  rmSync(join(cfg.secretsDir, 'github'));
  writeFileSync(join(cfg.secretsDir, '.generation'), '2\n');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(computer.status().credentialGeneration, 1);
  assert.equal(adapter.restarts, 0);
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  adapter.finish();
  await until(() => journal.turnInfo(t.turnId)?.finished === 'completed');
  assert.equal(computer.status().credentialGeneration, 1);
  assert.ok(journal.after(0, null, 1000).some((e) => e.type === 'diagnostic' && e.data.message === 'credential wiring failed'));
  await computer.shutdown(100);

  const again = new Computer(cfg, journal, new StubAdapter(), {}, 20);
  await again.start();
  assert.equal(again.status().credentialGeneration, null, 'startup keeps the previous (none)');

  writeFileSync(join(cfg.secretsDir, 'github'), 'ghp_2');
  writeFileSync(join(cfg.secretsDir, '.generation'), '3\n');
  await until(() => again.status().credentialGeneration === 3);
  await again.shutdown(100);
});

test('a continuation accepted but not dispatched before a crash is abandoned at startup, never owed forever', async () => {
  const { cfg, journal, adapter, computer } = setup();
  await computer.start();
  await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  computer.requestRestart();
  adapter.finish();
  await until(() => computer.status().continuation !== null);
  const owed = computer.status().continuation as string;
  // The Controller starts it; the harness never receives it; computerd dies.
  const slow = new StubAdapter();
  slow.autoDispatch = false;
  for (const id of adapter.sessions) slow.sessions.add(id);
  const crashing = new Computer(cfg, journal, slow, {});
  await crashing.start();
  await crashing.submitTurn({ requestId: owed, session: 'current', prompt: '', continuation: true });
  assert.equal(crashing.status().continuation, owed, 'accepted, not dispatched: still owed');
  const after = new Computer(cfg, journal, new StubAdapter(), {});
  await after.start();
  assert.equal(after.status().continuation, null);
  const ab = journal.after(0, null, 200).filter((e) => e.type === 'continuation.abandoned');
  assert.equal(ab.at(-1)?.data.continuation, owed);
  // And `inbox resume --new` can cancel an owed one outright.
  const { computer: c2, adapter: a2 } = setup();
  await c2.start();
  await c2.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  c2.requestRestart();
  a2.finish();
  await until(() => c2.status().continuation !== null);
  const id = c2.status().continuation;
  assert.equal(c2.cancelContinuation('cancelled by a12s inbox resume --new'), id);
  assert.equal(c2.status().continuation, null);
  assert.equal(c2.cancelContinuation('again'), null);
});

test('background: a turn the harness starts by itself is journaled with reason background and holds admission', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'launch a sub-agent' });
  adapter.task('a1', true);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  const bgStatus = computer.status().background as { tasks: number; items: { id: string }[] };
  assert.deepEqual([computer.status().phase, bgStatus.tasks, bgStatus.items.map((i) => i.id)], ['ready', 1, ['a1']], 'background work alone leaves it ready');

  adapter.task('a1', false);
  adapter.backgroundTurn();
  const bg = String(computer.status().activeTurn);
  assert.notEqual(bg, t.turnId);
  assert.equal(computer.status().phase, 'busy');
  assert.equal(await status(computer.submitTurn({ requestId: 'r2', session: 'current', prompt: 'x' })), 409, 'a Message waits for the background turn');
  adapter.finishBackground();
  await until(() => finished(bg) === 'completed');
  const evs = journal.after(0, null, 100);
  const started = evs.find((e) => e.type === 'turn.started' && e.turn === bg);
  assert.deepEqual([started?.data.reason, started?.data.inbox, started?.data.requestId, started?.data.prompt, started?.session], ['background', undefined, undefined, '', t.sessionId]);
  assert.deepEqual(evs.filter((e) => e.turn === bg).map((e) => e.type), ['turn.started', 'text.delta', 'turn.finished']);
  assert.deepEqual(evs.filter((e) => e.type.startsWith('task.')).map((e) => [e.type, e.turn]), [['task.started', t.turnId], ['task.finished', null]]);
  assert.equal(computer.status().phase, 'ready');
  const next = await computer.submitTurn({ requestId: 'r3', session: 'current', prompt: 'x' });
  assert.equal(next.sessionId, t.sessionId);
  adapter.finish();
  await until(() => finished(next.turnId) === 'completed');

  // an adapter that writes the background turn's prompt (Codex) gets it journaled
  adapter.backgroundTurn('<background-result …>');
  const bg2 = String(computer.status().activeTurn);
  adapter.finishBackground();
  await until(() => finished(bg2) === 'completed');
  assert.equal(journal.after(0, null, 200).find((e) => e.type === 'turn.started' && e.turn === bg2)?.data.prompt, '<background-result …>');
});

test('background: stop ends a turn and the background work; stopAll ends background work alone', async () => {
  const { adapter, computer, finished } = setup();
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  adapter.task('a1', true);
  computer.stopTurn(t.turnId);
  await until(() => finished(t.turnId) === 'interrupted');
  assert.deepEqual(computer.status().background, { tasks: 0, items: [] });
  const u = await computer.submitTurn({ requestId: 'r2', session: 'current', prompt: 'x' });
  adapter.task('a2', true);
  adapter.finish();
  await until(() => finished(u.turnId) === 'completed');
  assert.deepEqual(computer.stopAll(), { turns: [], background: 1 });
  assert.deepEqual(computer.status().background, { tasks: 0, items: [] });
});

test('background: restart_harness from a background turn waits for it; credentials wait for background work', async () => {
  const cfg = testConfig();
  writeFileSync(join(cfg.secretsDir, '.generation'), '1\n');
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const adapter = new StubAdapter();
  const computer = new Computer(cfg, journal, adapter, {}, 20);
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  adapter.task('a1', true);
  adapter.finish();
  await until(() => journal.turnInfo(t.turnId)?.finished === 'completed');
  writeFileSync(join(cfg.secretsDir, '.generation'), '2\n');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual([computer.status().credentialGeneration, adapter.restarts], [1, 0], 'a restart would end the background work');

  adapter.task('a1', false);
  await until(() => computer.status().credentialGeneration === 2);
  adapter.backgroundTurn();
  computer.requestRestart();
  assert.equal(adapter.restarts, 1, 'not during the background turn');
  adapter.finishBackground();
  await until(() => adapter.restarts === 2);
  await computer.shutdown(100);
});

test('background: a background turn that starts while a Message is admitted blocks the credential restart and shows as active', async () => {
  const cfg = testConfig();
  writeFileSync(join(cfg.secretsDir, '.generation'), '1\n');
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const adapter = new StubAdapter();
  const computer = new Computer(cfg, journal, adapter, {}, 60_000);
  await computer.start();
  const first = await computer.submitTurn({ requestId: 'r0', session: 'new', prompt: 'x' });
  adapter.finish();
  await until(() => journal.turnInfo(first.turnId)?.finished === 'completed');
  writeFileSync(join(cfg.secretsDir, '.generation'), '2\n');
  // The harness starts a turn by itself right after the Message's Turn is accepted, before its credential check.
  const accept = journal.acceptTurn.bind(journal);
  journal.acceptTurn = (...args) => {
    const ev = accept(...args);
    if (args[0] === 'r1') adapter.backgroundTurn();
    return ev;
  };
  const t = await computer.submitTurn({ requestId: 'r1', session: 'current', prompt: 'y' });
  assert.equal(adapter.restarts, 0, 'the restart would have killed the background turn');
  assert.equal(computer.status().credentialGeneration, 1);
  const bg = String(computer.status().activeTurn);
  assert.notEqual(bg, t.turnId, 'activeTurn is the background turn the harness is running');
  adapter.finishBackground();
  await until(() => journal.turnInfo(bg)?.finished === 'completed');
  assert.equal(computer.status().activeTurn, t.turnId);
  adapter.finish();
  await until(() => computer.status().credentialGeneration === 2);
  assert.equal(adapter.restarts, 1, 'applied at the idle boundary');
  await computer.shutdown(100);
});

const taskEnds = (journal: Journal) => journal.after(0, null, 1000).filter((e) => e.type === 'task.finished').map((e) => e.data);

test('time limit: a background task is stopped at its limit and its end says so', async () => {
  const { journal, adapter, computer, finished } = setup(testConfig(), { defaultMs: 150, maxMs: 3600_000, graceMs: 5_000 });
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  adapter.task('loop', true);
  adapter.task('quick', true);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  const items = (computer.status().background as { items: { id: string; startedAt: string; deadline: string }[] }).items;
  assert.deepEqual(items.map((i) => i.id), ['loop', 'quick']);
  assert.equal(Date.parse(items[0]!.deadline) - Date.parse(items[0]!.startedAt), 150);
  adapter.task('quick', false);
  await until(() => adapter.tasks.size === 0);
  assert.deepEqual(adapter.stoppedTasks, ['loop']);
  assert.deepEqual(taskEnds(journal), [
    { id: 'quick', kind: 'local_agent', description: 'quick', status: 'completed' },
    { id: 'loop', kind: 'local_agent', description: 'loop', status: 'stopped', timeLimit: 1 },
  ]);
  assert.deepEqual(computer.status().background, { tasks: 0, items: [] });
  assert.equal(adapter.restarts, 0, 'only the task stopped, not the session');
});

test('time limit: the agent gives a task more time with background_tasks, within the maximum', async () => {
  const { adapter, computer } = setup(testConfig(), { defaultMs: 200, maxMs: 3600_000, graceMs: 5_000 });
  await computer.start();
  adapter.task('server', true);
  assert.equal(await status(Promise.resolve().then(() => computer.backgroundTasksTool('server', 2))), 400, 'over the maximum');
  assert.equal(await status(Promise.resolve().then(() => computer.backgroundTasksTool('server', 0))), 400);
  assert.equal(await status(Promise.resolve().then(() => computer.backgroundTasksTool('nope', 0.5))), 404);
  const r = computer.backgroundTasksTool('server', 1);
  assert.match(String(r.message), /^server may now run until /);
  const deadline = Date.parse(r.tasks[0]!.deadline);
  assert.ok(Math.abs(deadline - (Date.now() + 3600_000)) < 1000);
  await new Promise((res) => setTimeout(res, 400));
  assert.deepEqual(adapter.stoppedTasks, [], 'extended past the default');
  assert.deepEqual(computer.backgroundTasksTool().tasks.map((x) => x.id), ['server']);
});

test('time limit: a task that outlives its stop ends the session once no turn runs', async () => {
  const { journal, adapter, computer, finished } = setup(testConfig(), { defaultMs: 50, maxMs: 3600_000, graceMs: 100 });
  adapter.honourStopTask = false;
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  adapter.task('stuck', true);
  await until(() => adapter.stoppedTasks.length === 1);
  await new Promise((res) => setTimeout(res, 250));
  assert.equal(adapter.restarts, 0, 'never in the middle of a turn');
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  await until(() => adapter.restarts === 1);
  assert.deepEqual(taskEnds(journal), [{ id: 'stuck', kind: 'local_agent', description: 'stuck', status: 'stopped', timeLimit: 1 }]);
});

/** A process table the test edits: the harness is computerd's child; what it detached hangs off pid 1. */
class FakeProcesses implements ProcessTable {
  readonly procs: Proc[] = [{ pid: 100, ppid: process.pid, start: '1', marked: true, command: 'claude', output: null }];
  readonly signals: [number, string][] = [];
  list(): Proc[] {
    return [...this.procs];
  }
  kill(pid: number, signal: NodeJS.Signals): void {
    this.signals.push([pid, signal]);
    this.exit(pid);
  }
  readonly killedFirst: number[] = [];
  killFirst(pid: number): void {
    this.killedFirst.push(pid);
  }
  detach(pid: number, command: string, output: string | null = null): void {
    this.procs.push({ pid, ppid: 1, start: String(pid), marked: true, command, output });
  }
  exit(pid: number): void {
    const i = this.procs.findIndex((p) => p.pid === pid);
    if (i >= 0) this.procs.splice(i, 1);
  }
}

const turnStarts = (journal: Journal) => journal.after(0, null, 1000).filter((e) => e.type === 'turn.started').map((e) => e.data);
const background = (computer: Computer) => computer.status().background as { tasks: number; items: { id: string; kind: string }[] };

test('detached: a nohup process holds the computer awake and its exit starts a turn with its output', async () => {
  const cfg = testConfig();
  const procs = new FakeProcesses();
  const { journal, adapter, computer, finished } = setup(cfg, undefined, procs);
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'train the model' });
  const out = join(cfg.agentHome, 'nohup.out');
  writeFileSync(out, 'epoch 1\nepoch 2\nsaved model.pt\n');
  procs.detach(4242, 'python train.py', out);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  await until(() => background(computer).tasks === 1);
  assert.deepEqual(background(computer).items.map((i) => [i.id, i.kind]), [['process-4242', 'process']]);
  assert.equal(computer.status().phase, 'ready', 'Messages are still delivered');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adapter.inputs.length, 1, 'no turn while it runs');

  procs.exit(4242);
  await until(() => adapter.inputs.length === 2);
  const prompt = adapter.inputs[1]!.prompt;
  assert.match(prompt, /<background-result kind="process" command="python train.py" pid="4242" output="[^"]*nohup.out">\nepoch 1\nepoch 2\nsaved model.pt\n<\/background-result>/);
  assert.equal(adapter.inputs[1]!.sessionId, t.sessionId, 'in the same session');
  const started = turnStarts(journal)[1]!;
  assert.equal(started.reason, 'background');
  assert.equal(started.requestId, undefined);
  const end = taskEnds(journal).find((d) => d.id === 'process-4242');
  assert.equal(end?.status, 'completed');
  assert.match(String(end?.result), /saved model.pt/);
  assert.equal(background(computer).tasks, 0);
  assert.equal(computer.status().phase, 'busy');
  adapter.finish();
  await until(() => computer.status().phase === 'ready');
  await computer.shutdown(100);
});

test('status: a background sub-agent item carries the tool call that launched it, a detached process item has none', async () => {
  const procs = new FakeProcesses();
  const { adapter, computer, finished } = setup(testConfig(), undefined, procs);
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  adapter.task('task_1', true, 'completed', 'toolu_1');
  procs.detach(4242, 'python train.py');
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  await until(() => background(computer).tasks === 2);
  const items = (computer.status().background as { items: { id: string; toolUseId?: string }[] }).items;
  assert.deepEqual(items.map((i) => [i.id, i.toolUseId]), [['task_1', 'toolu_1'], ['process-4242', undefined]]);
  assert.ok(!('toolUseId' in items[1]!));
  await computer.shutdown(100);
});

test('out of memory: what the harness started goes before the harness, each process told once', async () => {
  const procs = new FakeProcesses();
  procs.procs.push({ pid: 200, ppid: 100, start: '2', marked: true, command: 'python sim.py', output: null });
  const { computer } = setup(testConfig(), undefined, procs);
  await computer.start();
  await until(() => procs.killedFirst.length > 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(procs.killedFirst, [200]);
  await computer.shutdown(100);
});

test('background: work cut off by the agent computer going down ends as lost; work the agent computer was told to stop does not', async () => {
  const cfg = testConfig();
  const first = setup(cfg);
  await first.computer.start();
  const t = await first.computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  first.adapter.task('stopped', true);
  first.computer.stopAll();
  await until(() => first.finished(t.turnId) === 'interrupted');
  first.adapter.task('shut-down', true);
  await until(() => background(first.computer).tasks === 1);
  await first.computer.shutdown(100);
  const ends = (j: Journal) => taskEnds(j).map((d) => [d.id, d.status, d.lost]);
  assert.deepEqual(ends(first.journal), [['stopped', 'killed', undefined], ['shut-down', 'killed', true]]);
  first.journal.close();

  // Killed outright: nothing could be journaled until the next start.
  const second = setup(cfg);
  await second.computer.start();
  second.adapter.task('killed-outright', true);
  await until(() => background(second.computer).tasks === 1);
  const third = setup(cfg);
  await third.computer.start();
  assert.deepEqual(ends(third.journal).slice(2), [['killed-outright', 'killed', true]]);
  await third.computer.shutdown(100);
});

test('detached: the time limit kills the process tree and the inbox, not a turn, reports it', async () => {
  const procs = new FakeProcesses();
  const { journal, adapter, computer, finished } = setup(testConfig(), { defaultMs: 150, maxMs: 3600_000, graceMs: 5_000 }, procs);
  await computer.start();
  const t = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  procs.detach(500, 'node server.js');
  procs.procs.push({ pid: 501, ppid: 500, start: '501', marked: false, command: 'worker', output: null });
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  await until(() => taskEnds(journal).length === 1);
  assert.deepEqual(taskEnds(journal), [{ id: 'process-500', kind: 'process', description: 'node server.js', status: 'stopped', timeLimit: 1 }]);
  assert.deepEqual(procs.signals.map(([pid, sig]) => `${pid}:${sig}`).sort(), ['500:SIGTERM', '501:SIGTERM']);
  assert.equal(background(computer).tasks, 0);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adapter.inputs.length, 1, 'no report turn: the time-limit Message tells the agent');
  assert.equal(adapter.restarts, 0, 'the session runs on');
  await computer.shutdown(100);
});

test('detached: work from an earlier turn is reported once; ended in its own turn or with the session, never', async () => {
  const procs = new FakeProcesses();
  const { journal, adapter, computer, finished } = setup(testConfig(), undefined, procs);
  await computer.start();
  const t1 = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'x' });
  procs.detach(10, 'quick');
  await until(() => background(computer).tasks === 1);
  procs.exit(10);
  await until(() => background(computer).tasks === 0);
  procs.detach(11, 'long job');
  adapter.finish();
  await until(() => finished(t1.turnId) === 'completed');
  await until(() => background(computer).tasks === 1);
  procs.exit(11);
  await until(() => adapter.inputs.length === 2);
  assert.doesNotMatch(adapter.inputs[1]!.prompt, /quick/, 'ended inside the turn that started it');
  assert.match(adapter.inputs[1]!.prompt, /long job/);
  adapter.finish();
  await until(() => computer.status().phase === 'ready');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adapter.inputs.length, 2, 'reported once');

  // The pid comes back as another process: a new task, and a stop ends it with the session, unreported.
  procs.detach(11, 'dev server');
  await until(() => background(computer).tasks === 1);
  computer.stopAll();
  await until(() => background(computer).tasks === 0);
  assert.deepEqual(procs.signals, [[11, 'SIGTERM']]);
  assert.equal(taskEnds(journal).at(-1)?.status, 'killed');
  const t3 = await computer.submitTurn({ requestId: 'r3', session: 'current', prompt: 'y' });
  adapter.finish();
  await until(() => finished(t3.turnId) === 'completed');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(adapter.inputs.length, 3, 'no report for the killed process');
  assert.equal(background(computer).tasks, 0);
  await computer.shutdown(100);
});

const batch = (id: string) => ({ batch: id, pendingAfter: 0, messages: [{ id: `m_${id}`, seq: 1, sender: 'local', via: 'local', createdAt: '2026-01-01T00:00:00Z', bytes: 1 }] });

/** A Turn carrying an inbox Batch, received by the harness. */
async function batchTurn(computer: Computer, journal: Journal, id = 'b_1') {
  const t = await computer.submitTurn({ requestId: id, session: 'new', prompt: 'work', inbox: batch(id) });
  await until(() => journal.turnSummary(t.turnId)?.dispatched === true);
  return t;
}

test('inbox during a turn: joined Messages are journaled as turn.steered under that turn, once', async () => {
  const { journal, adapter, computer, types, finished } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  assert.equal(computer.status().steerTurn, t.turnId);
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  assert.deepEqual(computer.deliverToTurn(t.turnId, req), { requestId: 'b_2', turnId: t.turnId, outcome: 'pending' });
  assert.equal(computer.status().steerTurn, null, 'one delivery at a time');
  assert.equal(computer.status().phase, 'busy');
  assert.deepEqual(computer.deliverToTurn(t.turnId, req), { requestId: 'b_2', turnId: t.turnId, outcome: 'pending' }, 'a replay reads the record');
  assert.equal(adapter.steered.length, 1, 'handed over once');
  assert.equal(adapter.steered[0]?.prompt, 'more');
  adapter.steered[0]?.resolve('joined');
  await until(() => types(t.turnId).includes('turn.steered'));
  const steered = journal.after(0, t.turnId, 100).find((e) => e.type === 'turn.steered');
  assert.deepEqual(steered?.data, { requestId: 'b_2', inbox: batch('b_2') });
  assert.equal(computer.deliverToTurn(t.turnId, req).outcome, 'joined');
  assert.throws(() => computer.deliverToTurn(t.turnId, { ...req, prompt: 'other' }), (e: HttpError) => e.status === 409);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  assert.equal(computer.status().phase, 'ready');
  assert.equal(computer.deliverToTurn(t.turnId, req).outcome, 'joined', 'still readable after the turn');
});

test('inbox during a turn: a turn that ends first runs the Messages as a turn of its own, after it is journaled finished', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  computer.deliverToTurn(t.turnId, { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') });
  adapter.finish();
  adapter.steered[0]?.resolve('own');
  await until(() => computer.deliverToTurn(t.turnId, { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') }).outcome === 'started');
  const reply = computer.deliverToTurn(t.turnId, { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') });
  const own = reply.startedTurn!;
  assert.ok(own && own !== t.turnId);
  const all = journal.after(0, null, 1000);
  const endOld = all.findIndex((e) => e.turn === t.turnId && e.type === 'turn.finished');
  const startNew = all.findIndex((e) => e.turn === own && e.type === 'turn.started');
  assert.ok(endOld >= 0 && endOld < startNew, 'the old turn is finished before the new one starts');
  assert.deepEqual(all[startNew]?.data.inbox, batch('b_2'));
  assert.equal(all[startNew]?.data.requestId, 'b_2');
  await until(() => journal.turnSummary(own)?.dispatched === true);
  assert.equal(journal.turnSummary(own)?.requestId, 'b_2');
  assert.equal(computer.status().activeTurn, own);
  adapter.finish();
  await until(() => finished(own) === 'completed');
  assert.equal(computer.status().phase, 'ready');
});

test('inbox during a turn: refused unless the named turn is running, received, and carries Messages', async () => {
  const { adapter, computer, finished } = setup();
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  assert.throws(() => computer.deliverToTurn('t_x', req), (e: HttpError) => e.status === 503);
  await computer.start();
  assert.throws(() => computer.deliverToTurn('t_x', req), (e: HttpError) => e.status === 409);
  // A turn started without an inbox (a client's own prompt) takes no Messages.
  const plain = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'compact' });
  assert.equal(computer.status().steerTurn, null);
  assert.throws(() => computer.deliverToTurn(plain.turnId, req), (e: HttpError) => e.status === 409);
  adapter.finish();
  await until(() => finished(plain.turnId) === 'completed');
  // Not yet received by the harness.
  adapter.autoDispatch = false;
  const t = await computer.submitTurn({ requestId: 'b_1', session: 'current', prompt: 'work', inbox: batch('b_1') });
  assert.equal(computer.status().steerTurn, null);
  assert.throws(() => computer.deliverToTurn(t.turnId, req), (e: HttpError) => e.status === 409);
  adapter.dispatch();
  await until(() => computer.status().steerTurn === t.turnId);
  // A harness that cannot steer offers no turn.
  adapter.steers = false;
  assert.equal(computer.status().steerTurn, null);
  adapter.steers = true;
  computer.stopTurn(t.turnId);
  assert.equal(computer.status().steerTurn, null, 'not a stopping turn');
  await until(() => finished(t.turnId) === 'interrupted');
  // lookupOnly refuses an unknown request for good.
  assert.throws(() => computer.deliverToTurn(t.turnId, { ...req, requestId: 'b_9', lookupOnly: true }), (e: HttpError) => e.status === 404);
  assert.throws(() => computer.deliverToTurn(t.turnId, { ...req, requestId: 'b_9' }), (e: HttpError) => e.status === 404);
  // A Turn's own requestId is not a delivery.
  assert.throws(() => computer.deliverToTurn(t.turnId, { ...req, requestId: 'b_1' }), (e: HttpError) => e.status === 409);
});

test('inbox during a turn: a harness that loses the Messages records missed, and the idle-boundary work resumes', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  computer.deliverToTurn(t.turnId, req);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  assert.equal(computer.status().phase, 'busy', 'the delivery may still become a turn');
  assert.equal(await status(computer.submitTurn({ requestId: 'r9', session: 'current', prompt: 'x' })), 409);
  adapter.steered[0]?.reject(new Error('the session ended'));
  await until(() => computer.status().phase === 'ready');
  assert.deepEqual(computer.deliverToTurn(t.turnId, req), { requestId: 'b_2', turnId: t.turnId, outcome: 'missed', reason: 'the session ended' });
});

test('inbox during a turn: a turn whose harness refused the Messages is not offered more', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  computer.deliverToTurn(t.turnId, req);
  adapter.steered[0]?.reject(new Error('the turn cannot be steered'));
  await until(() => computer.deliverToTurn(t.turnId, req).outcome === 'missed');
  assert.equal(computer.status().activeTurn, t.turnId);
  assert.equal(computer.status().steerTurn, null);
  assert.throws(() => computer.deliverToTurn(t.turnId, { requestId: 'b_3', prompt: 'more', inbox: batch('b_3') }), (e: HttpError) => e.status === 409);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  await computer.shutdown(100);
});

test('inbox during a turn: a stop before the harness runs the Messages as a turn of their own makes them missed', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  computer.deliverToTurn(t.turnId, req);
  computer.stopTurn(t.turnId);
  await until(() => finished(t.turnId) === 'interrupted');
  adapter.steered[0]?.resolve('own');
  await until(() => computer.deliverToTurn(t.turnId, req).outcome === 'missed');
  assert.equal(journal.findRequest('b_2'), undefined, 'no turn was started');
});

test('inbox during a turn: a computerd restart after acceptance makes the request missed, never handed over again', async () => {
  const { cfg, journal, computer } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  computer.deliverToTurn(t.turnId, req);
  const again = new Computer(cfg, journal, new StubAdapter(), {});
  await again.start();
  const r = again.deliverToTurn(t.turnId, req);
  assert.equal(r.outcome, 'missed');
  assert.match(r.reason ?? '', /restarted/);
});

test('inbox during a turn: a turn the harness started by itself takes Messages', async () => {
  const { adapter, computer } = setup();
  await computer.start();
  adapter.backgroundTurn();
  await until(() => computer.status().steerTurn !== null);
  const bg = computer.status().steerTurn as string;
  computer.deliverToTurn(bg, { requestId: 'b_1', prompt: 'more', inbox: batch('b_1') });
  adapter.steered[0]?.resolve('joined');
  await until(() => computer.deliverToTurn(bg, { requestId: 'b_1', prompt: 'more', inbox: batch('b_1') }).outcome === 'joined');
  adapter.finishBackground();
});

test('inbox during a turn: Messages the harness folds into a turn it started by itself after the target ended join that turn', async () => {
  const { journal, adapter, computer, finished } = setup();
  await computer.start();
  const t = await batchTurn(computer, journal);
  const req = { requestId: 'b_2', prompt: 'more', inbox: batch('b_2') };
  computer.deliverToTurn(t.turnId, req);
  adapter.finish();
  await until(() => finished(t.turnId) === 'completed');
  adapter.backgroundTurn();
  await until(() => computer.status().activeTurn !== null);
  const bg = computer.status().activeTurn as string;
  adapter.steered[0]?.resolve('joined');
  await until(() => computer.deliverToTurn(t.turnId, req).outcome === 'joined');
  assert.equal(computer.deliverToTurn(t.turnId, req).turnId, bg);
  assert.ok(journal.after(0, bg, 100).some((e) => e.type === 'turn.steered'));
  adapter.finishBackground();
  await until(() => computer.status().phase === 'ready');
});

function diskSetup(usage: { u: DiskUsage | null }) {
  const cfg = testConfig();
  const journal = new Journal(join(cfg.stateDir, 'journal.db'), cfg.computer);
  const adapter = new StubAdapter();
  const computer = new Computer(cfg, journal, adapter, {}, 2_000, undefined, null, 20, { usage: () => usage.u, pollMs: 3_600_000 });
  const disk = () => journal.after(0, null, 1000).filter((e) => e.type === 'disk.usage').map((e) => e.data.level);
  return { cfg, journal, adapter, computer, disk };
}

const gib = (used: number, total = 10) => ({ usedBytes: used * 2 ** 30, totalBytes: total * 2 ** 30 });

/** Fills the journal's database to its page limit, as a full home drive does. */
function fillJournal(journal: Journal): () => void {
  const db = (journal as unknown as { db: DatabaseSync }).db;
  const pages = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
  db.exec(`PRAGMA max_page_count = ${pages + 2}`);
  for (const size of [4096, 512, 64, 1]) {
    assert.throws(() => {
      for (;;) journal.append('diagnostic', { message: 'x'.repeat(size) });
    }, (err: unknown) => isDiskFull(err));
  }
  return () => db.exec('PRAGMA max_page_count = 1073741823');
}

test('disk: crossing 90% journals disk.usage once, under 80% re-arms it, and a restart remembers the level', async () => {
  const usage = { u: gib(5) as DiskUsage | null };
  const { cfg, journal, computer, disk } = diskSetup(usage);
  await computer.start();
  computer.checkDisk();
  assert.deepEqual(disk(), []);
  usage.u = gib(9.1);
  computer.checkDisk();
  usage.u = gib(9.6);
  computer.checkDisk();
  usage.u = gib(8.5);
  computer.checkDisk();
  assert.deepEqual(disk(), ['high'], 'once per crossing');
  usage.u = gib(7.9);
  computer.checkDisk();
  usage.u = gib(9.2);
  computer.checkDisk();
  assert.deepEqual(disk(), ['high', 'normal', 'high']);
  const last = journal.after(0, null, 1000).filter((e) => e.type === 'disk.usage').at(-1);
  assert.deepEqual(last?.data, { level: 'high', ...gib(9.2) });
  assert.deepEqual(computer.status().disk, gib(9.2));

  const again = new Computer(cfg, journal, new StubAdapter(), {}, 2_000, undefined, null, 20, { usage: () => gib(9.5), pollMs: 3_600_000 });
  await again.start();
  again.checkDisk();
  assert.deepEqual(disk(), ['high', 'normal', 'high'], 'a restart above 90% does not tell the agent again');
  usage.u = null;
  computer.checkDisk();
  assert.equal(computer.status().disk, null);
});

test('disk full at wake: computerd stays up as disk-full, refuses turns with 507, and starts once space returns', async () => {
  const { journal, computer } = diskSetup({ u: gib(10) });
  const free = fillJournal(journal);
  await assert.rejects(computer.start(), (err: unknown) => isDiskFull(err));
  computer.enterDiskFull();
  assert.equal(computer.status().phase, 'disk-full');
  assert.equal(await status(computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'hi' })), 507);
  computer.checkDisk();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(computer.status().phase, 'disk-full', 'still full: recovery waits');
  free();
  computer.checkDisk();
  await until(() => computer.status().phase === 'ready');
  assert.equal(await status(computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'hi' })), 200);
});

test('disk full mid-turn: the harness is stopped and the turn ends interrupted once space returns', async () => {
  const { journal, adapter, computer } = diskSetup({ u: gib(10) });
  await computer.start();
  const { turnId } = await computer.submitTurn({ requestId: 'r1', session: 'new', prompt: 'hi' });
  const free = fillJournal(journal);
  adapter.task('task-1', true);
  await until(() => computer.status().phase === 'disk-full');
  await until(() => adapter.stops > 0);
  assert.equal(await status(computer.submitTurn({ requestId: 'r2', session: 'current', prompt: 'again' })), 507);
  free();
  computer.checkDisk();
  await until(() => computer.status().phase === 'ready');
  assert.equal(journal.turnInfo(turnId)?.finished, 'interrupted');
});
