// The Delegate hands-on meter, exercised through the real controller and the
// real Codex adapter against an offline backend.
//
// Its first version was verified only by calling the counter directly with an
// actorRole the test supplied. In production the UI attaches actorRole after the
// controller's hook has run, so every real event arrived without one and the
// meter counted nothing: a safety feature that looked installed and did nothing.
// These tests therefore never call the counter. The only way a count can appear
// here is the way it appears in production.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runSession } from '../src/engine/controller.js';
import { CodexEngine } from '../src/engine/engines/codex.js';
import { createSession, loadSession, saveSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';
import { normalizeContract } from '../src/engine/contracts.js';
import { newGoal } from '../src/engine/goals.js';
import { initializeProject } from '../src/engine/project.js';
import { snapshotWorkspace } from '../src/engine/evidence.js';
import { getRecord, putRecord } from '../src/engine/database.js';
import { ToolHost } from '../src/engine/tools.js';
import { startAssignment, reviewAssignment } from '../src/engine/delegation.js';
import { getWorkerBudgetSettings, setWorkerBudgetSettings, workerPolicyFor } from '../src/engine/worker-budget.js';
import { handsOnState, delegationUsage } from '../src/engine/delegation-usage.js';
import { processIdentity } from '../src/engine/recovery.js';

const names = ['BZZY_HOME', 'BZZY_CODEX_HOME', 'BZZY_CODEX_BIN'];
let directory, prior, notification, session;
const policy = allowance => ({ version: 1, revision: 1, mode: 'adaptive', initialTokenBudget: 20000, initialRuntimeSeconds: 300,
  maxTokenBudget: null, maxRuntimeSeconds: null, reportReserveTokens: 2000, supervisorReserveTokens: 2000,
  ...(allowance === null ? {} : { supervisorHandsOnAllowance: allowance }) });

function supervisor({ mode = 'delegate', allowance = 3 } = {}) {
  const cwd = path.join(directory, 'project'); fs.mkdirSync(cwd, { recursive: true }); fs.writeFileSync(path.join(cwd, 'offline.txt'), 'offline fixture');
  session = createSession(getProvider('codex'), cwd, 'offline-brain');
  if (mode === 'delegate') { session.mode = 'delegate'; session.executor = { provider: 'codex', model: 'offline-hands' }; }
  session.contract = normalizeContract({ context: 'Offline fixture only.', constraints: ['Offline observations only.'], limits: { maxRetries: 2 } },
    'Inspect only this offline fixture.');
  session.policy = session.contract.policy;
  session.goal = newGoal(session.contract.objective, null, { workerBudgetPolicy: policy(allowance) });
  initializeProject(session); saveSession(session);
  return session;
}

// An offline backend that starts a goal turn and runs `commands` native shell
// commands, exactly as the real one reports them, then leaves the turn open.
function backend(commands) {
  fs.writeFileSync(process.env.BZZY_CODEX_BIN, `#!${process.execPath}
import readline from 'node:readline';
if (process.argv.includes('--version')) { console.log('codex-cli 0.162.0 (offline hands-on fixture)'); process.exit(0); }
if (process.argv.includes('login')) { console.log('Logged in using ChatGPT'); process.exit(0); }
const send = value => console.log(JSON.stringify(value));
const notify = (method, params) => send({method,params:{threadId:'hands-thread',...params}});
let goal;
for await (const line of readline.createInterface({input:process.stdin})) {
  const request = JSON.parse(line); let result = {};
  if (request.method === 'thread/start') result = {thread:{id:'hands-thread'}};
  else if (request.method === 'thread/goal/get') result = {goal};
  else if (request.method === 'thread/goal/set') {
    if (request.params.status === 'paused') {
      goal = {...goal,status:'paused'}; result = {goal};
      notify('thread/goal/updated',{goal});
      notify('turn/completed',{turn:{id:'hands-turn',status:'interrupted'}});
    } else {
      goal = {id:'hands-goal',status:'active',tokensUsed:0}; result = {goal};
      setTimeout(() => {
        notify('turn/started',{turn:{id:'hands-turn'}});
        // Two cumulative reports for this thread, in the shape the backend sends.
        notify('thread/tokenUsage/updated',{tokenUsage:{total:{totalTokens:1100,inputTokens:1000,cachedInputTokens:900,cacheWriteInputTokens:0,outputTokens:100,reasoningOutputTokens:0}}});
        notify('thread/tokenUsage/updated',{tokenUsage:{total:{totalTokens:2300,inputTokens:2000,cachedInputTokens:1850,cacheWriteInputTokens:0,outputTokens:300,reasoningOutputTokens:40}}});
        for (let index = 0; index < ${commands}; index++) {
          notify('item/started',{turnId:'hands-turn',item:{id:'command-'+index,type:'commandExecution',command:'ls -la'}});
          notify('item/completed',{turnId:'hands-turn',item:{id:'command-'+index,type:'commandExecution',command:'ls -la',exitCode:0,status:'completed'}});
        }
        notify('item/completed',{turnId:'hands-turn',item:{id:'last-marker',type:'agentMessage',text:'done running commands'}});
      },10);
    }
  } else if (request.method === 'turn/interrupt') {
    notify('turn/completed',{turn:{id:'hands-turn',status:'interrupted'}});
  }
  if (request.id !== undefined) send({id:request.id,result});
}
`, { mode: 0o700 });
}
// Exactly the UI shape the controller is given by a non-persisting client: no
// actor fields are added anywhere in this test.
const ui = { interactive: false, json: true, event() {}, newline() {}, async ask() { return ''; }, async approve() { return false; } };

test.beforeEach(() => {
  prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-hands-on-')));
  Object.assign(process.env, { BZZY_HOME: path.join(directory, 'private'), BZZY_CODEX_HOME: path.join(directory, 'auth'),
    BZZY_CODEX_BIN: path.join(directory, 'offline-backend.mjs') });
  fs.mkdirSync(process.env.BZZY_CODEX_HOME); fs.writeFileSync(path.join(process.env.BZZY_CODEX_HOME, 'auth.json'), '{}', { mode: 0o600 });
  notification = CodexEngine.prototype.notification;
});
test.afterEach(() => {
  CodexEngine.prototype.notification = notification;
  for (const name of names) if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name];
  fs.rmSync(directory, { recursive: true, force: true });
});

test('a Delegate supervisor that runs the commands itself is counted and stopped by the real controller', { timeout: 20000 }, async () => {
  supervisor({ allowance: 3 }); backend(5);
  const code = await runSession(getProvider('codex'), session, { pet: false }, ui, '', { goal: true });
  const saved = loadSession(session.id);
  assert.equal(saved.goal.handsOn?.supervisor, 5, 'every native command the brain ran is counted, with no actor field on the event');
  assert.equal(saved.goal.status, 'paused');
  assert.equal(saved.goal.reason, 'supervisor_hands_on_limit');
  assert.equal(code, 2, 'a bounded stop, like the other limits');
  assert.equal(saved.goal.objective, 'Inspect only this offline fixture.', 'the goal itself is retained');
  // The same run also proves the engine keeps the cache split it used to throw
  // away: 2,000 input of which 1,850 was resent, plus 300 output.
  assert.equal(saved.usage.cachedInputTokens, 1850); assert.equal(saved.usage.freshTokens, 450);
  const usage = delegationUsage(saved, { toolCounts: true });
  assert.equal(usage.supervisorFreshTokens, 450, 'the goal\u2019s fresh tokens, not its resent context');
  assert.equal(usage.handsOn.supervisor, 5); assert.equal(usage.handsOn.delegated, 0);
});

test('the same commands in a solo goal are neither counted nor stopped by this rule', { timeout: 20000 }, async () => {
  supervisor({ mode: 'solo' }); backend(5);
  // Nothing in a solo run stops on hands-on work, so end it the way the stall
  // tests do once the commands have been reported.
  CodexEngine.prototype.notification = function (method, params) {
    const result = notification.call(this, method, params);
    if (!this.fixtureStopped && method === 'item/completed' && params.item?.id === 'last-marker') { this.fixtureStopped = true; this.options.onContextStall(); }
    return result;
  };
  await runSession(getProvider('codex'), session, { pet: false }, ui, '', { goal: true });
  const saved = loadSession(session.id);
  assert.equal(saved.goal.handsOn, undefined, 'a solo session is not metered');
  assert.equal(saved.goal.reason, 'context_no_progress');
});

test('a goal admitted before the rule keeps running: counted, reported, never paused by it', { timeout: 20000 }, async () => {
  supervisor({ allowance: null }); backend(5);
  CodexEngine.prototype.notification = function (method, params) {
    const result = notification.call(this, method, params);
    if (!this.fixtureStopped && method === 'item/completed' && params.item?.id === 'last-marker') {
      this.fixtureStopped = true; setTimeout(() => this.options.onContextStall(), 400);   // several control ticks later
    }
    return result;
  };
  await runSession(getProvider('codex'), session, { pet: false }, ui, '', { goal: true });
  const saved = loadSession(session.id);
  assert.equal(saved.goal.handsOn?.supervisor, 5);
  assert.equal(saved.goal.reason, 'context_no_progress', 'an update never applies a new stop to a goal admitted without it');
});

test('the supervisor is told at the tool boundary before the limit, and a real review restores the allowance', async () => {
  supervisor({ allowance: 5 });
  // Reach 60% of the allowance the way production does: recorded tool events
  // of the running supervisor session.
  session.goal.handsOn = { supervisor: 3, sinceReview: 3 }; saveSession(session);
  const brain = new ToolHost(session, { event() {} });
  const reported = await brain.call('activity', { summary: 'Running the checks myself', details: 'Listing the fixture directory before delegating anything.' });
  assert.match(reported.handsOnNotice?.message || '', /3 commands or edits yourself.*delegate.*pauses this goal after 5 direct calls/s);
  const state = await brain.call('get_task_state', {});
  assert.equal(state.handsOnNotice, undefined, 'a byte-bounded reader is never extended');

  // The review path the supervisor actually uses.
  const snapshot = snapshotWorkspace(session);
  const job = startAssignment(session, { requestId: 'assignment-once', objective: 'Compare the offline baselines',
    context: 'Focused local comparison only.', acceptanceCriteria: ['Preserve missing proof as inconclusive.'] }, { snapshot, launch() {} });
  putRecord('round', `${job.id}:1`, { ...getRecord('round', `${job.id}:1`), state: 'failed' });
  session.goal.handsOn = { supervisor: 9, sinceReview: 9 };
  assert.equal(handsOnState(session).exceeded, true);
  reviewAssignment(session, job.id, { outcome: 'inconclusive', rationale: 'The worker failed before producing a comparison.' });
  assert.equal(handsOnState(session).sinceReview, 0, 'reviewing an assignment, whatever its outcome, restores the allowance');
  assert.equal(handsOnState(session).supervisor, 9);
});

test('the allowance is a real owner setting, and settings or goals saved before it keep working', () => {
  process.env.BZZY_HOME = path.join(directory, 'private-settings'); fs.mkdirSync(process.env.BZZY_HOME, { recursive: true, mode: 0o700 });
  assert.equal(getWorkerBudgetSettings().supervisorHandsOnAllowance, 25, 'new installations pause at the default');
  const saved = setWorkerBudgetSettings({ supervisorHandsOnAllowance: 60 }, { expectedRevision: 0 });
  assert.equal(saved.supervisorHandsOnAllowance, 60); assert.equal(getWorkerBudgetSettings().supervisorHandsOnAllowance, 60);
  assert.equal(setWorkerBudgetSettings({ supervisorHandsOnAllowance: 0 }, { expectedRevision: 1 }).supervisorHandsOnAllowance, 0, '0 observes without pausing');
  assert.throws(() => setWorkerBudgetSettings({ supervisorHandsOnAllowance: -1 }, { expectedRevision: 2 }));
  assert.throws(() => setWorkerBudgetSettings({ supervisorHandsOnRefill: 5 }, { expectedRevision: 2 }), 'unknown keys are still refused');

  // Settings written by an earlier build have no such field and must still load.
  const file = path.join(process.env.BZZY_HOME, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete config.workerBudgetSettings.supervisorHandsOnAllowance; fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  assert.equal(getWorkerBudgetSettings().supervisorHandsOnAllowance, 25);
  // A policy pinned to an existing goal has no such field either: its workers
  // must still launch, and the goal must not acquire the stop.
  const pinned = workerPolicyFor({ goal: { workerBudgetPolicy: policy(null) } }, { goalMode: true });
  assert.equal(pinned.supervisorHandsOnAllowance, undefined); assert.equal(pinned.initialTokenBudget, 20000);
});

// "A wait costs one step." Workers on the measured goal ran 270 to 490 seconds
// while a wait could last 30, so waiting for one cost the supervisor nine to
// sixteen full requests.
test('one wait covers a running worker, and ends at once when it finishes or the owner sends input', { timeout: 20000 }, async () => {
  supervisor({ allowance: 25 });
  const { taskTools } = await import('../src/engine/tools.js');
  const spec = taskTools(session).find(tool => tool.name === 'wait_assignment');
  assert.equal(spec.inputSchema.properties.timeoutSeconds.maximum, 120);

  const snapshot = snapshotWorkspace(session);
  const job = startAssignment(session, { requestId: 'long-worker', objective: 'Compare the offline baselines',
    context: 'Focused local comparison only.', acceptanceCriteria: ['Preserve missing proof as inconclusive.'] }, { snapshot, launch() {} });
  const round = () => getRecord('round', `${job.id}:1`);
  // A running round is only believed while its owning process is alive.
  const running = () => putRecord('round', `${job.id}:1`, { ...round(), state: 'running', runner: processIdentity() });
  running();
  const brain = new ToolHost(session, { event() {} });

  // No timeout given: the wait would last two minutes. The owner sends input.
  let started = Date.now();
  setTimeout(() => brain.interruptWaits(), 300);
  const interrupted = await brain.call('wait_assignment', { id: job.id });
  assert.equal(interrupted.terminal, false); assert.equal(interrupted.interrupted, true);
  assert.ok(Date.now() - started < 5000, 'owner input never sits behind a blocked wait');

  // The worker finishes while the supervisor waits: one call, one result.
  started = Date.now();
  setTimeout(() => putRecord('round', `${job.id}:1`, { ...round(), state: 'completed' }), 300);
  const finished = await brain.call('wait_assignment', { id: job.id });
  assert.equal(finished.terminal, true); assert.equal(finished.interrupted, undefined);
  assert.ok(Date.now() - started < 5000, 'the wait returns as soon as the round ends');

  // An explicit short wait is still honoured, and the bound is enforced.
  running();
  started = Date.now();
  assert.equal((await brain.call('wait_assignment', { id: job.id, timeoutSeconds: 1 })).terminal, false);
  assert.ok(Date.now() - started >= 900 && Date.now() - started < 5000);
});
