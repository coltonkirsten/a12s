import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ResumeError, type AdapterEvent, type RunningTurn, type TaskEvent, type ToolEvent, type TurnInput } from '../adapters/adapter.js';
import { ClaudeAdapter } from '../adapters/claude.js';
import { BASE_INSTRUCTIONS } from '../instructions.js';
import type { Config } from '../config.js';
import { collect, fixtures, testConfig, until } from './helpers.js';

const fake = join(fixtures, 'fake-claude.js');
const adapters: ClaudeAdapter[] = [];
after(() => Promise.all(adapters.map((a) => a.close())));

function setup(mode: string, timing = { termAfterMs: 10_000, killAfterMs: 5_000 }, env: Record<string, string> = {}, overrides: Partial<Config> = {}) {
  const cfg = testConfig(overrides);
  const argsFile = join(cfg.runDir, 'args.jsonl');
  const controlFile = join(cfg.runDir, 'control.jsonl');
  const adapter = new ClaudeAdapter({ cfg, credentialEnv: () => ({ FAKE_MODE: mode, FAKE_ARGS_FILE: argsFile, FAKE_CONTROL_FILE: controlFile, ...env }), mcpServers: {} }, fake, timing);
  adapters.push(adapter);
  const background: RunningTurn[] = [];
  const tasks: (TaskEvent | ToolEvent)[] = [];
  adapter.listen({ backgroundTurn: (run) => background.push(run), taskEvent: (ev) => tasks.push(ev) });
  const input: TurnInput = {
    prompt: 'reply with pong',
    sessionId: null,
    cwd: cfg.agentHome,
    model: null,
    mcpServers: { a12s: { command: '/bin/true', args: ['x'], alwaysLoad: true } },
  };
  const spawns = () => readFileSync(argsFile, 'utf8').trim().split('\n').length;
  const args = () => JSON.parse(readFileSync(argsFile, 'utf8').trim().split('\n').at(-1) ?? '[]') as string[];
  const transcript = (id: string) => {
    const dir = join(cfg.claudeConfigDir, 'projects', '-home-agent');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), '{"type":"user"}\n');
  };
  const controls = () => (existsSync(controlFile) ? readFileSync(controlFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { subtype: string; model?: string }) : []);
  return { cfg, adapter, input, args, spawns, transcript, background, tasks, controls };
}

const types = (evs: AdapterEvent[]) => evs.map((e) => e.type);
const text = (evs: AdapterEvent[]) => evs.map((e) => (e.type === 'text.delta' ? e.data.text : '')).join('');
const finished = (evs: AdapterEvent[]) => (evs.at(-1) as Extract<AdapterEvent, { type: 'turn.finished' }>).data;

test('claude: maps thinking, deltas, composing, tools and the result; passes the pinned flags', async () => {
  const { adapter, input, args, controls } = setup('normal');
  const run = await adapter.startTurn(input);
  const evs = await collect(run.events);
  // The sub-agent's composing call is not the agent's own, so it maps to nothing.
  assert.deepEqual(types(evs), ['turn.dispatched', 'thinking', 'text.delta', 'text.delta', 'tool.composing', 'tool.started', 'tool.finished', 'turn.finished']);
  assert.equal(evs.filter((e) => e.type === 'text.delta').map((e) => (e.data as { text: string }).text).join(''), 'pong');
  assert.deepEqual(evs[4]?.data, { id: 'toolu_1', name: 'Bash' });
  assert.deepEqual(evs[5]?.data, { id: 'toolu_1', name: 'Bash', input: { command: 'echo hi' } });
  assert.deepEqual(evs[6]?.data, { id: 'toolu_1', name: 'Bash', isError: false, output: 'hi' });
  const fin = evs.at(-1) as Extract<AdapterEvent, { type: 'turn.finished' }>;
  assert.equal(fin.data.status, 'completed');
  assert.equal(fin.data.usage?.outputTokens, 2);
  const a = args();
  assert.match(run.sessionId, /^[0-9a-f-]{36}$/);
  for (const f of [`--session-id=${run.sessionId}`, '--setting-sources=user,project,local', '--include-partial-messages', '--allow-dangerously-skip-permissions', '--replay-user-messages']) {
    assert.ok(a.includes(f), f);
  }
  assert.ok(!a.includes('--strict-mcp-config'));
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.ok(a[a.indexOf('--mcp-config') + 1]?.includes('"a12s"'));
  assert.ok(a[a.indexOf('--mcp-config') + 1]?.includes('"alwaysLoad":true'), 'the system tools are never deferred');
  const init = controls().find((c) => c.subtype === 'initialize') as { systemPrompt?: string[] } | undefined;
  assert.deepEqual(init?.systemPrompt, [BASE_INSTRUCTIONS]);
});

test('claude: harness settings go to the CLI as --settings; the result reports speed and fast mode', async () => {
  const { adapter, input, args } = setup('normal', undefined, { FAKE_FAST: 'on' }, { harnessSettings: { fastMode: true } });
  const fin = finished(await collect((await adapter.startTurn(input)).events));
  const a = args();
  assert.deepEqual(JSON.parse(a[a.indexOf('--settings') + 1] ?? 'null'), { fastMode: true });
  assert.equal(fin.usage?.speed, 'fast');
  assert.deepEqual(fin.fastMode, { state: 'on' });
});

test('claude: no settings, no --settings; a disabled fast mode carries its reason', async () => {
  const { adapter, input, args } = setup('normal', undefined, { FAKE_FAST: 'extra_usage_disabled' });
  const fin = finished(await collect((await adapter.startTurn(input)).events));
  assert.ok(!args().includes('--settings'));
  assert.deepEqual(fin.fastMode, { state: 'off', disabledReason: 'extra_usage_disabled' });
});

test('claude: a result without fast mode fields has no fastMode', async () => {
  const { adapter, input } = setup('normal');
  const fin = finished(await collect((await adapter.startTurn(input)).events));
  assert.ok(!('fastMode' in fin));
  assert.ok(!('speed' in (fin.usage ?? {})));
});

test('claude: the result reports usage by model, sub-agents included; none when the CLI gives none', async () => {
  const byModel = {
    'claude-opus-5-5': { inputTokens: 4, outputTokens: 164, cacheReadInputTokens: 37823, cacheCreationInputTokens: 11812, webSearchRequests: 0, costUSD: 0.12, contextWindow: 200000, maxOutputTokens: 64000 },
    'claude-sonnet-5-5': { inputTokens: 2, outputTokens: 5, cacheReadInputTokens: 17292, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.04, contextWindow: 200000, maxOutputTokens: 64000 },
  };
  const withModels = setup('normal', undefined, { FAKE_MODEL_USAGE: JSON.stringify(byModel) });
  assert.deepEqual(finished(await collect((await withModels.adapter.startTurn(withModels.input)).events)).usage?.modelUsage, byModel);
  const without = setup('normal');
  assert.ok(!('modelUsage' in (finished(await collect((await without.adapter.startTurn(without.input)).events)).usage ?? {})));
});

test('claude: the result names the models that served the agent; a session-wide refusal fallback is undone when the Turn ends', async () => {
  const { adapter, input, controls } = setup('normal');
  const configured = { ...input, model: 'claude-opus-5-5' };
  const run = await adapter.startTurn({ ...configured, prompt: 'refuse' });
  const fell = finished(await collect(run.events));
  assert.deepEqual(fell.models, ['claude-opus-5-5', 'fake-fallback']);
  assert.deepEqual(fell.refusals, [{ model: 'claude-opus-5-5', category: 'example-category', fallbackModel: 'fake-fallback', scope: 'session' }]);
  await until(() => controls().some((c) => c.subtype === 'set_model'));
  assert.deepEqual(controls().filter((c) => c.subtype === 'set_model'), [{ subtype: 'set_model', model: 'claude-opus-5-5' }]);
  const next = finished(await collect((await adapter.startTurn({ ...configured, sessionId: run.sessionId })).events));
  assert.deepEqual(next.models, ['claude-opus-5-5']);
  assert.ok(!('refusals' in next));
});

test('claude: a sub-agent fallback or a refusal without one is recorded and leaves the model alone', async () => {
  const { adapter, input, controls } = setup('normal');
  const run = await adapter.startTurn({ ...input, prompt: 'refuse local' });
  const local = finished(await collect(run.events));
  assert.deepEqual(local.models, ['fake-model']);
  assert.deepEqual(local.refusals, [{ model: 'fake-model', category: 'example-category', fallbackModel: 'fake-fallback', scope: 'local' }]);
  const none = finished(await collect((await adapter.startTurn({ ...input, sessionId: run.sessionId, prompt: 'refuse none' })).events));
  assert.ok(!('models' in none), 'a message the CLI made up itself names no model');
  assert.deepEqual(none.refusals, [{ model: 'fake-model', category: 'example-category' }]);
  assert.ok(!controls().some((c) => c.subtype === 'set_model'));
});

test('claude: denials become permission events once each', async () => {
  const { adapter, input } = setup('deny');
  const evs = await collect((await adapter.startTurn(input)).events);
  const perms = evs.filter((e) => e.type === 'permission').map((e) => (e.data as { detail: { toolUseId: string } }).detail.toolUseId);
  assert.deepEqual(perms, ['toolu_3', 'toolu_2']);
});

test('claude: resume requires the transcript; with it the SDK gets --resume', async () => {
  const { cfg, adapter, input, args } = setup('normal');
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  await assert.rejects(adapter.startTurn({ ...input, sessionId: id }), ResumeError);
  const dir = join(cfg.claudeConfigDir, 'projects', '-home-agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), '{"type":"user"}\n');
  assert.equal(await adapter.precheck(id), null);
  const run = await adapter.startTurn({ ...input, sessionId: id });
  assert.equal(run.sessionId, id);
  await collect(run.events);
  assert.ok(args().includes(`--resume=${id}`));
});

test('claude: stop interrupts and the turn ends interrupted', async () => {
  const { adapter, input } = setup('hang');
  const run = await adapter.startTurn(input);
  setTimeout(() => void adapter.stop(), 300);
  const evs = await collect(run.events);
  assert.deepEqual((evs.at(-1) as Extract<AdapterEvent, { type: 'turn.finished' }>).data.status, 'interrupted');
});

test('claude: a harness that ignores interrupt and SIGTERM is killed, turn ends interrupted', async () => {
  const { adapter, input } = setup('ignore-term', { termAfterMs: 200, killAfterMs: 200 });
  const run = await adapter.startTurn(input);
  setTimeout(() => void adapter.stop(), 300);
  const evs = await collect(run.events);
  assert.equal((evs.at(-1) as Extract<AdapterEvent, { type: 'turn.finished' }>).data.status, 'interrupted');
});

test('claude: a resume that comes up in another session is stopped and fails with resume.failed', async () => {
  const { cfg, adapter, input } = setup('wrong-session');
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const dir = join(cfg.claudeConfigDir, 'projects', '-home-agent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.jsonl`), '{"type":"user"}\n');
  const evs = await collect((await adapter.startTurn({ ...input, sessionId: id })).events);
  assert.deepEqual(evs.map((e) => e.type), ['resume.failed', 'turn.finished'], 'a wrong-session init is a resume failure, never a receipt');
  const fin = (evs.at(-1) as Extract<AdapterEvent, { type: 'turn.finished' }>).data;
  assert.equal(fin.status, 'failed');
  assert.match(fin.error ?? '', /started session aaaaaaaa/);
});

test('claude: receipt needs the user-message echo and a passing init, in either order', async () => {
  for (const [mode, want] of [['replay-first', true], ['no-replay', false]] as const) {
    const { adapter, input } = setup(mode);
    const evs = await collect((await adapter.startTurn(input)).events);
    assert.equal(evs.filter((e) => e.type === 'turn.dispatched').length, want ? 1 : 0, mode);
    if (want) assert.equal(evs[0]?.type, 'turn.dispatched', 'before any model output');
  }
});

test('claude: one process serves consecutive turns of a session', async () => {
  const { adapter, input, spawns } = setup('normal');
  const first = await adapter.startTurn(input);
  await collect(first.events);
  const second = await adapter.startTurn({ ...input, sessionId: first.sessionId });
  assert.equal(finished(await collect(second.events)).status, 'completed');
  assert.equal(spawns(), 1, 'no new process, so background work survives');
});

test('claude: background work outlives its turn; the CLI starts a turn by itself when it ends', async () => {
  const { adapter, input, background, tasks } = setup('normal');
  const run = await adapter.startTurn({ ...input, prompt: 'bg 300' });
  const evs = await collect(run.events);
  assert.deepEqual(types(evs), ['turn.dispatched', 'tool.started', 'task.started', 'tool.finished', 'text.delta', 'turn.finished']);
  assert.deepEqual(evs[2]?.data, { id: 'task_1', kind: 'local_agent', description: 'sleep 300', toolUseId: 'toolu_task_1' });
  assert.equal(adapter.backgroundTasks(), 1, 'still running after the turn ended');
  await until(() => background.length === 1);
  const own = await collect(background[0]!.events);
  assert.equal(background[0]!.sessionId, run.sessionId);
  assert.deepEqual(types(own), ['text.delta', 'turn.finished'], 'no receipt, and no sub-agent output from between turns');
  assert.equal(text(own), 'task task_1 finished');
  assert.deepEqual(
    tasks.map((t) => ({ type: t.type, data: t.data })),
    [
      { type: 'tool.started', data: { id: 'toolu_sub_task_1', name: 'Bash', input: {}, parent: 'toolu_task_1' } },
      { type: 'tool.finished', data: { id: 'toolu_sub_task_1', name: 'Bash', isError: false, output: 'ok', parent: 'toolu_task_1' } },
      { type: 'task.finished', data: { id: 'task_1', kind: 'local_agent', description: 'sleep 300', toolUseId: 'toolu_task_1', status: 'completed', summary: 'done', result: `${'x'.repeat(2000)}…` } },
    ],
    'the background sub-agent tool calls and the task end are journaled without a turn',
  );
  assert.equal(adapter.backgroundTasks(), 0);
});

test('claude: a sub-agent tool call carries the id of the Agent call it runs under', async () => {
  const { adapter, input, tasks } = setup('normal');
  const evs = await collect((await adapter.startTurn({ ...input, prompt: 'subagent' })).events);
  const tools = evs.filter((e) => e.type === 'tool.started' || e.type === 'tool.finished').map((e) => [e.type, e.data.id, e.data.name, 'parent' in e.data ? e.data.parent : null]);
  assert.deepEqual(tools, [
    ['tool.started', 'toolu_agent', 'Agent', null],
    ['tool.started', 'toolu_inner', 'Read', 'toolu_agent'],
    ['tool.finished', 'toolu_inner', 'Read', 'toolu_agent'],
    ['tool.finished', 'toolu_agent', 'Agent', null],
  ]);
  assert.equal(text(evs), 'done', 'sub-agent text is not the agent reply');
  assert.ok(!evs.some((e) => e.type === 'task.started'), 'a foreground sub-agent is no background task');
  assert.equal(tasks.length, 0);
});

test('claude: a prompt while background work runs starts at once', async () => {
  const { adapter, input } = setup('normal');
  const run = await adapter.startTurn({ ...input, prompt: 'bg 5000' });
  await collect(run.events);
  const t0 = Date.now();
  const next = await adapter.startTurn({ ...input, sessionId: run.sessionId, prompt: 'what is 17*3' });
  const evs = await collect(next.events);
  assert.equal(finished(evs).status, 'completed');
  assert.ok(Date.now() - t0 < 2000, 'did not wait for the background task');
  assert.equal(adapter.backgroundTasks(), 1);
});

test('claude: a prompt pushed while the CLI runs its own turn waits for it, and nothing is mis-attributed', async () => {
  const { adapter, input, background } = setup('normal', undefined, { FAKE_SELF_MS: '300' });
  const run = await adapter.startTurn({ ...input, prompt: 'bg 50' });
  await collect(run.events);
  await until(() => background.length === 1);
  // computerd races the CLI: the prompt goes in while the self-started turn is still open.
  const next = await adapter.startTurn({ ...input, sessionId: run.sessionId });
  const [own, mine] = await Promise.all([collect(background[0]!.events), collect(next.events)]);
  assert.equal(text(own), 'task task_1 finished');
  assert.deepEqual(types(own), ['text.delta', 'turn.finished']);
  assert.equal(text(mine), 'pong');
  assert.equal(mine[0]?.type, 'turn.dispatched');
  assert.equal(finished(mine).status, 'completed');
});

test('claude: stop ends the turn and the session with its background work', async () => {
  const { adapter, input, tasks, spawns } = setup('normal');
  const run = await adapter.startTurn({ ...input, prompt: 'bg 10000' });
  await collect(run.events);
  assert.equal(adapter.backgroundTasks(), 1);
  await adapter.stop();
  await until(() => tasks.some((t) => t.type === 'task.finished'));
  assert.equal(adapter.backgroundTasks(), 0);
  assert.deepEqual(tasks.map((t) => [t.type, 'status' in t.data ? t.data.status : null]), [['task.finished', 'stopped']]);
  const again = await adapter.startTurn({ ...input, sessionId: run.sessionId }).catch((e: Error) => e);
  assert.ok(again instanceof ResumeError, 'the fake writes no transcript: the next turn has to resume in a new process');
  assert.equal(spawns(), 1);
});

test('claude: stop while a prompt waits behind a turn the CLI started itself stops that prompt too', async () => {
  const env: Record<string, string> = { FAKE_SELF_MS: '1000' };
  const { cfg, adapter, input, background } = setup('normal', undefined, env);
  env.FAKE_DONE_FILE = join(cfg.runDir, 'done');
  const run = await adapter.startTurn({ ...input, prompt: 'bg 50' });
  await collect(run.events);
  await until(() => background.length === 1);
  const next = await adapter.startTurn({ ...input, sessionId: run.sessionId, prompt: 'slow 1500' });
  await adapter.stop();
  assert.equal(finished(await collect(next.events)).status, 'interrupted');
  await adapter.restart();
  const completed = readFileSync(env.FAKE_DONE_FILE, 'utf8').trim().split('\n');
  assert.equal(completed.length, 1, 'only the first prompt ran to completion: the queued one never outlives the stop');
});

test('claude: a new session or a restart ends the live one and its background work', async () => {
  const { adapter, input, tasks, spawns } = setup('normal');
  const run = await adapter.startTurn({ ...input, prompt: 'bg 10000' });
  await collect(run.events);
  const fresh = await adapter.startTurn(input);
  assert.notEqual(fresh.sessionId, run.sessionId);
  await collect(fresh.events);
  assert.equal(spawns(), 2);
  assert.equal(tasks.filter((t) => t.type === 'task.finished').length, 1);
  const bg = await adapter.startTurn({ ...input, sessionId: fresh.sessionId, prompt: 'bg 10000' });
  await collect(bg.events);
  await adapter.restart();
  assert.equal(adapter.backgroundTasks(), 0);
  assert.equal(tasks.filter((t) => t.type === 'task.finished').length, 2);
});

test('claude: a crash mid-turn fails the turn and kills its tasks; the next turn resumes the session in a new process', async () => {
  const { adapter, input, args, spawns, transcript, background } = setup('normal', undefined, { FAKE_ORPHAN: '1' });
  const bg = await adapter.startTurn({ ...input, prompt: 'bg 10000' });
  await collect(bg.events);
  const run = await adapter.startTurn({ ...input, sessionId: bg.sessionId, prompt: 'crash' });
  const evs = await collect(run.events);
  assert.deepEqual(types(evs), ['turn.dispatched', 'task.finished', 'diagnostic', 'turn.finished']);
  assert.equal((evs[1] as TaskEvent).data.id, 'task_1');
  assert.equal((evs[1] as { data: { lost?: true } }).data.lost, true);
  assert.equal(finished(evs).status, 'failed');
  transcript(bg.sessionId);
  const next = await adapter.startTurn({ ...input, sessionId: bg.sessionId });
  assert.equal(finished(await collect(next.events)).status, 'completed');
  assert.equal(spawns(), 2);
  assert.ok(args().includes(`--resume=${bg.sessionId}`));
  assert.equal(background.length, 0, 'the resumed CLI reporting its orphaned task without a model call is no Turn');
});

test('claude: a CLI without lifecycle frames still delimits turns by init and result', async () => {
  const { adapter, input } = setup('no-lifecycle');
  const first = await adapter.startTurn(input);
  assert.deepEqual(types(await collect(first.events)), ['turn.dispatched', 'thinking', 'text.delta', 'text.delta', 'tool.composing', 'tool.started', 'tool.finished', 'turn.finished']);
  const second = await adapter.startTurn({ ...input, sessionId: first.sessionId });
  assert.equal(finished(await collect(second.events)).status, 'completed');
});

test('claude: the count follows the CLI live task set, so a lost end event cannot keep a task alive', async () => {
  const { adapter, input, tasks, background } = setup('normal', undefined, { FAKE_LOST_END: '1' });
  const run = await adapter.startTurn({ ...input, prompt: 'bg 100' });
  await collect(run.events);
  assert.equal(adapter.backgroundTasks(), 1);
  await until(() => background.length === 1);
  assert.equal(adapter.backgroundTasks(), 0, 'the live set dropped it, with no task_notification');
  await until(() => tasks.some((t) => t.type === 'task.finished'), 5000);
  const ends = tasks.filter((t) => t.type === 'task.finished');
  assert.deepEqual(ends.map((t) => [t.data.status, 'summary' in t.data, 'result' in t.data]), [['completed', false, true]], 'journaled after the grace period, with the sub-agent last text');
});

test('claude: without the live task set (an older CLI) start and end events count', async () => {
  const { adapter, input, background } = setup('normal', undefined, { FAKE_NO_LEVEL: '1' });
  const run = await adapter.startTurn({ ...input, prompt: 'bg 100' });
  await collect(run.events);
  assert.equal(adapter.backgroundTasks(), 1);
  await until(() => background.length === 1);
  assert.equal(adapter.backgroundTasks(), 0);
});

/** Waits until the turn has reported receipt, so a steer finds it running. */
async function runningTurn(adapter: ClaudeAdapter, input: TurnInput) {
  const run = await adapter.startTurn(input);
  const evs: AdapterEvent[] = [];
  const done = (async () => {
    for await (const ev of run.events) evs.push(ev);
  })();
  await until(() => evs.some((e) => e.type === 'turn.dispatched'));
  return { run, evs, done };
}

test('claude: a steered prompt joins the running turn at its next tool boundary', async () => {
  const { adapter, input } = setup('normal');
  const { evs, done } = await runningTurn(adapter, { ...input, prompt: 'tool 300' });
  const joined = await adapter.steer('also this');
  assert.equal(joined, 'joined');
  assert.ok(!evs.some((e) => e.type === 'turn.finished'), 'joined before the turn ended');
  await done;
  assert.equal(text(evs), 'heard also this');
  assert.equal(finished(evs).status, 'completed');
  // The session is idle again: the next turn starts normally.
  assert.equal(finished(await collect((await adapter.startTurn(input)).events)).status, 'completed');
});

test('claude: two prompts steered at once join the same turn', async () => {
  const { adapter, input } = setup('normal');
  const { evs, done } = await runningTurn(adapter, { ...input, prompt: 'tool 300' });
  assert.deepEqual(await Promise.all([adapter.steer('one'), adapter.steer('two')]), ['joined', 'joined']);
  await done;
  assert.equal(text(evs), 'heard one + two');
});

test('claude: a prompt steered into a turn that ends first runs as a turn of its own', async () => {
  const { adapter, input } = setup('normal');
  const { evs, done } = await runningTurn(adapter, { ...input, prompt: 'slow 200' });
  const own = await adapter.steer('reply with pong');
  await done;
  assert.equal(finished(evs).status, 'completed');
  assert.notEqual(own, 'joined');
  const run = own as RunningTurn;
  const ownEvs = await collect(run.events);
  assert.equal(ownEvs[0]?.type, 'turn.dispatched', 'its echo is the receipt');
  assert.equal(text(ownEvs), 'pong');
  assert.equal(finished(ownEvs).status, 'completed');
});

test('claude: a steer is refused with no turn running and while one is still being handed over', async () => {
  const { adapter, input } = setup('normal');
  await assert.rejects(adapter.steer('x'), /no turn is running/);
  await collect((await adapter.startTurn(input)).events);
  await assert.rejects(adapter.steer('x'), /no turn is running/);
  const { done } = await runningTurn(adapter, { ...input, prompt: 'tool 300' });
  const steered = adapter.steer('y');
  await assert.rejects(adapter.startTurn(input), /already running/);
  assert.equal(await steered, 'joined');
  await done;
});

test('claude: a steered prompt still queued when the session ends on purpose runs as a turn that is interrupted', async () => {
  const { adapter, input } = setup('normal');
  const { done } = await runningTurn(adapter, { ...input, prompt: 'tool 5000' });
  const steered = adapter.steer('too late');
  const restarted = adapter.restart();
  await done;
  const own = await steered;
  assert.notEqual(own, 'joined');
  assert.equal(finished(await collect((own as RunningTurn).events)).status, 'interrupted');
  await restarted;
});

test('claude: the process dying before it takes a steered prompt in rejects it', async () => {
  const { adapter, input } = setup('normal');
  const { done } = await runningTurn(adapter, { ...input, prompt: 'tool 5000' });
  const steered = adapter.steer('too late');
  (adapter as unknown as { live: { child: { kill(s: string): void } } }).live.child.kill('SIGKILL');
  await assert.rejects(steered, /session ended/);
  await done;
});
