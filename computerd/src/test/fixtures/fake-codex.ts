#!/usr/bin/env node
// A stand-in for `codex app-server`: newline-delimited JSON-RPC on stdio. Mode comes from FAKE_MODE.
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_MODE ?? 'normal';
const log = (m: unknown) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(m)}\n`);
log({ argv: process.argv.slice(2) });
const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const notify = (method: string, params: unknown) => send({ method, params });
let threads = 0;
let current: { threadId: string; turnId: string } | null = null;
/** Background terminals and sub-agents still running, by process id and by sub-agent thread. */
const terminals = new Map<string, () => void>();
const children = new Map<string, () => void>();

function runTurn(threadId: string, turnId: string, prompt: string): void {
  notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } });
  if (mode === 'hang' || mode === 'ignore-interrupt') return;
  if (mode === 'refresh') {
    // Like a real token refresh: write a temp file and rename it over the credentials symlink, mid-turn.
    const file = `${process.env.CODEX_HOME}/auth.json`;
    writeFileSync(`${file}.tmp`, '{"tokens":"refreshed"}');
    renameSync(`${file}.tmp`, file);
    return void setTimeout(() => {
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', items: [] } });
      current = null;
    }, Number(process.env.FAKE_HOLD_MS));
  }
  if (prompt === 'bg') {
    // A command still running when the turn ends stays a background terminal; its completion names the old turn.
    const processId = `proc_${turnId}`;
    const item = { type: 'commandExecution', id: `item_bg_${turnId}`, command: 'sleep 1; make', cwd: '/', processId, status: 'inProgress', aggregatedOutput: '' };
    notify('item/started', { threadId, turnId, item });
    notify('turn/completed', { threadId, turn: { id: turnId, status: process.env.FAKE_BG_STATUS ?? 'completed', items: [] } });
    current = null;
    const done = setTimeout(() => notify('item/completed', { threadId, turnId, item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: 'built' } }), Number(process.env.FAKE_BG_MS ?? 200));
    terminals.set(processId, () => {
      clearTimeout(done);
      notify('item/completed', { threadId, turnId, item: { ...item, status: 'failed', exitCode: 143, aggregatedOutput: 'Terminated' } });
    });
    return;
  }
  if (prompt === 'spawn' || prompt === 'spawn-wait') {
    // A sub-agent runs in a thread of its own; the spawning thread hears subAgentActivity started and completed.
    const child = `thr_child_${turnId}`;
    const childTurn = `turn_child_${turnId}`;
    const activity = (kind: string) => ({ type: 'subAgentActivity', id: `act_${kind}_${turnId}`, kind, agentThreadId: child, agentPath: '/root/panel', model: 'gpt-mini' });
    notify('item/started', { threadId, turnId, item: activity('started') });
    notify('item/completed', { threadId, turnId, item: activity('started') });
    notify('turn/started', { threadId: child, turn: { id: childTurn, status: 'inProgress', items: [] } });
    const childDone = () => {
      notify('item/completed', { threadId: child, turnId: childTurn, item: { type: 'agentMessage', id: 'cm', text: 'rendered panel-1', phase: 'final_answer' } });
      notify('turn/completed', { threadId: child, turn: { id: childTurn, status: process.env.FAKE_CHILD_STATUS ?? 'completed', items: [] } });
      notify('item/completed', { threadId, turnId, item: activity('completed') });
    };
    if (prompt === 'spawn-wait') childDone();
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', items: [] } });
    current = null;
    if (prompt === 'spawn') {
      const done = setTimeout(childDone, Number(process.env.FAKE_BG_MS ?? 200));
      children.set(child, () => {
        clearTimeout(done);
        notify('turn/completed', { threadId: child, turn: { id: childTurn, status: 'interrupted', items: [] } });
        notify('item/completed', { threadId, turnId, item: activity('interrupted') });
      });
    }
    return;
  }
  notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'item_1', command: 'ls', cwd: '/', status: 'inProgress' } });
  send({ id: 'srv_1', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'item_1', command: 'ls', cwd: '/' } });
}

function finishTurn(threadId: string, turnId: string): void {
  notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: 'item_1', command: 'ls', cwd: '/', status: 'declined', exitCode: null } });
  for (const delta of ['po', 'ng']) notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg_1', delta });
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { totalTokens: 5 }, total: { totalTokens: 9 } } });
  notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', items: [] } });
  current = null;
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, any>; result?: unknown };
  log(m);
  if (m.method === undefined) {
    if (m.id === 'srv_1' && current) finishTurn(current.threadId, current.turnId);
    return;
  }
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { userAgent: 'fake' } });
    case 'initialized':
      return;
    case 'thread/start':
      return send({ id: m.id, result: { thread: { id: `thr_${++threads}` } } });
    case 'thread/resume':
      if (m.params?.threadId === 'thr_missing') return send({ id: m.id, error: { code: -32600, message: 'no rollout found for thread id thr_missing' } });
      return send({ id: m.id, result: { thread: { id: m.params?.threadId } } });
    case 'turn/start': {
      if (mode === 'stall') return; // never answers
      const turnId = `turn_${Date.now()}`;
      current = { threadId: String(m.params?.threadId), turnId };
      send({ id: m.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } });
      return runTurn(current.threadId, turnId, String(m.params?.input?.[0]?.text ?? ''));
    }
    case 'thread/backgroundTerminals/terminate': {
      const stop = terminals.get(String(m.params?.processId));
      if (!stop) return send({ id: m.id, error: { code: -32600, message: 'no such process' } });
      send({ id: m.id, result: {} });
      return stop();
    }
    case 'turn/steer':
      // Like the app-server: input joins only the active turn named by expectedTurnId; otherwise the request fails.
      if (!current || m.params?.expectedTurnId !== current.turnId) return send({ id: m.id, error: { code: -32600, message: 'no active turn to steer' } });
      return send({ id: m.id, result: { turnId: current.turnId } });
    case 'turn/interrupt':
      send({ id: m.id, result: {} });
      if (children.has(String(m.params?.threadId))) return children.get(String(m.params?.threadId))!();
      if (mode !== 'ignore-interrupt') notify('turn/completed', { threadId: m.params?.threadId, turn: { id: m.params?.turnId, status: 'interrupted', items: [] } });
      return;
  }
});
