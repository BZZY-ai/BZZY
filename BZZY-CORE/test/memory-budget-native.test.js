import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createSession, saveSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';
import { appendEvent, getRecord, listRecords } from '../src/engine/database.js';
import { projectIdentityForSession } from '../src/engine/project-identity.js';
import { CoreAssistant } from '../src/assistant.js';
import { queueSessionCompaction, processSessionCompactions, sessionCompactionUsage } from '../src/engine/session-compactor.js';
import { readSessionMemory, sessionMemoryStatus } from '../src/engine/session-memory.js';
import { queueLearningReview, runLearningJob, configureLearning, learningUsage } from '../src/engine/learning.js';

// End to end through the real Codex adapter and its stdio protocol, against the
// offline app-server fixture. The fixture reports the token usage of a real
// request: the adapter's own usage handler is what interrupted every summary
// when its ceiling was the reservation, so nothing here replaces that code.
const names = ['BZZY_HOME', 'BZZY_CODEX_HOME', 'BZZY_CODEX_BIN', 'BZZY_ENV_ALLOW', 'BZZY_TEST_LEARNING_LOG', 'BZZY_TEST_LEARNING_USAGE', 'BZZY_TEST_LEARNING_OUTPUT'];
const summaryText = 'Objective: compare authorization controls. Events retain inconclusive observations; ownership verification is unresolved.';
let directory, previous, session;
test.beforeEach(() => {
  previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-memory-budget-')));
  Object.assign(process.env, { BZZY_HOME: path.join(directory, 'private'), BZZY_CODEX_HOME: path.join(directory, 'auth'),
    BZZY_CODEX_BIN: fileURLToPath(new URL('./fixtures/learning-codex.mjs', import.meta.url)),
    BZZY_TEST_LEARNING_LOG: path.join(directory, 'calls.jsonl'),
    BZZY_ENV_ALLOW: 'BZZY_TEST_LEARNING_LOG,BZZY_TEST_LEARNING_USAGE,BZZY_TEST_LEARNING_OUTPUT' });
  delete process.env.BZZY_TEST_LEARNING_USAGE; delete process.env.BZZY_TEST_LEARNING_OUTPUT;
  const cwd = path.join(directory, 'project'); fs.mkdirSync(cwd); fs.mkdirSync(process.env.BZZY_CODEX_HOME);
  fs.writeFileSync(path.join(process.env.BZZY_CODEX_HOME, 'auth.json'), '{}', { mode: 0o600 });
  session = createSession(getProvider('codex'), cwd, 'offline-review-model', 'fixture'); session.projectRoot = cwd;
  projectIdentityForSession(session, { create: true }); saveSession(session);
  new CoreAssistant().configure({ source: 'core', provider: 'codex', model: 'offline-review-model', effort: 'low' },
    { expectedRevision: 0, requestId: randomUUID() });
});
test.afterEach(() => {
  for (const name of names) if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
  fs.rmSync(directory, { recursive: true, force: true });
});
const calls = () => fs.existsSync(process.env.BZZY_TEST_LEARNING_LOG)
  ? fs.readFileSync(process.env.BZZY_TEST_LEARNING_LOG, 'utf8').trim().split('\n').map(JSON.parse) : [];
const turns = () => calls().filter(call => call.method === 'turn/start').length;
function queueSummary() {
  for (let index = 0; index < 8; index++) appendEvent(session.id, index % 2 ? 'text' : 'message.user', {
    text: `Observation ${index}: ${'A controlled baseline and unresolved response must remain inconclusive. '.repeat(7)}` });
  queueSessionCompaction(session, { force: true });
}
const review = () => queueLearningReview(session, { reason: 'explicit',
  sourceId: appendEvent(session.id, 'message.user', { text: 'Preserve controlled observations and required uncertainty.' }).id });

test('the real adapter publishes a summary whose measured usage exceeds its reservation', { timeout: 30000 }, async () => {
  Object.assign(process.env, { BZZY_TEST_LEARNING_USAGE: '11500', BZZY_TEST_LEARNING_OUTPUT: summaryText });
  queueSummary();
  const [result] = await processSessionCompactions();
  assert.equal(result.state, 'completed', JSON.stringify(result.lastError || null)); assert.equal(turns(), 1);
  assert.ok(result.reservedTokens < 11500 && result.attemptBudget.tokenBudget === 20000);
  assert.deepEqual(result.usage, { tokens: 11500, available: true, chargedTokens: 11500, conservative: false });
  assert.equal(sessionMemoryStatus(session).modelSummaries, 1);
  assert.ok(readSessionMemory(session).items.some(item => item.summary === summaryText));
  assert.equal(sessionCompactionUsage().tokensUsed, 11500); assert.equal(sessionCompactionUsage().reservedTokens, 0);
  assert.equal(calls().some(call => call.method === 'turn/interrupt'), false, 'the adapter must not interrupt a request inside its job budget');
});

test('the real adapter reports a stop at the job budget as measured usage, not an uncertain request', { timeout: 30000 }, async () => {
  Object.assign(process.env, { BZZY_TEST_LEARNING_USAGE: '21000', BZZY_TEST_LEARNING_OUTPUT: summaryText });
  queueSummary();
  const [result] = await processSessionCompactions();
  assert.equal(result.state, 'budget_limited'); assert.equal(result.error, 'COMPACTOR_BUDGET'); assert.equal(result.reasonPaused, 'job_budget');
  assert.equal(result.lastError.code, 'DOCUMENT_BUDGET');
  assert.deepEqual(result.usage, { tokens: 21000, available: true, chargedTokens: 21000, conservative: false });
  assert.equal(sessionCompactionUsage().tokensUsed, 21000); assert.equal(sessionMemoryStatus(session).modelSummaries, 0);
});

test('the real adapter completes a review that costs more than the remainder of the day', { timeout: 30000 }, async () => {
  configureLearning({ dailyTokenBudget: 30000 }, { expectedRevision: 0 });
  process.env.BZZY_TEST_LEARNING_USAGE = '35000';
  const job = review(), result = await runLearningJob(job.id);
  assert.equal(result.state, 'completed', String(result.error)); assert.equal(result.result.noChange, true); assert.equal(turns(), 1);
  assert.equal(result.attemptBudget.tokenBudget, 48000); assert.equal(result.tokensUsed, 35000);
  assert.equal(getRecord('core.learning.reservation', result.reservationId).conservative, false);
  assert.equal(learningUsage().tokensUsed, 35000); assert.equal(learningUsage().reservedTokens, 0);
});

test('a day that cannot fund a review starts no native turn at all', { timeout: 30000 }, async () => {
  configureLearning({ dailyTokenBudget: 9000 }, { expectedRevision: 0 });
  process.env.BZZY_TEST_LEARNING_USAGE = '20000';
  const job = review(), result = await runLearningJob(job.id);
  assert.equal(result.state, 'paused'); assert.equal(result.reasonPaused, 'daily_budget');
  assert.equal(turns(), 0); assert.equal(calls().length, 0, 'no backend process is started for a review the day cannot fund');
  assert.equal(learningUsage().tokensUsed, 0); assert.equal(listRecords('core.learning.reservation').length, 0);
});
