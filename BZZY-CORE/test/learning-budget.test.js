import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSession, saveSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';
import { projectIdentityForSession } from '../src/engine/project-identity.js';
import { appendEvent, getRecord, putRecord, listRecords, digest } from '../src/engine/database.js';
import { queueLearningReview, runLearningJob, processLearningReviews, inspectLearningJob, configureLearning, learningUsage,
  learningSettings, runRestrictedLearningModel } from '../src/engine/learning.js';

// Regression: a review's backend token ceiling was whatever remained of the
// day. With less left than a review really costs, the review was dispatched,
// stopped itself at that ceiling after the model had answered, charged for
// nothing and marked finished. A review deferred for the day was also never
// retried. These pin the separated ceiling, the day gate and the retry.
let root, prior, session;
test.beforeEach(() => {
  prior = process.env.BZZY_HOME; root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-learning-budget-')));
  process.env.BZZY_HOME = path.join(root, 'private');
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  session = createSession(getProvider('codex'), cwd, 'offline-review-model'); session.projectRoot = cwd;
  projectIdentityForSession(session, { create: true }); saveSession(session);
});
test.afterEach(() => { if (prior === undefined) delete process.env.BZZY_HOME; else process.env.BZZY_HOME = prior; fs.rmSync(root, { recursive: true, force: true }); });

const message = () => appendEvent(session.id, 'message.user', { text: 'Compare owner and anonymous baselines; keep missing proof inconclusive.' });
const explicit = () => queueLearningReview(session, { reason: 'explicit', sourceId: message().id });
const automatic = () => queueLearningReview(session, { reason: 'recorded_lesson', sourceId: message().id });
const noChange = tokens => async () => ({ text: '{"lessons":[],"skills":[]}', tokens });
const configure = input => configureLearning(input, { expectedRevision: learningSettings().revision });
const reservation = job => getRecord('core.learning.reservation', inspectLearningJob(job.id).reservationId);

test('the backend ceiling of a review is its job budget, never the remainder of the day', async () => {
  configure({ dailyTokenBudget: 30000 });
  const job = explicit(); let ceiling;
  const result = await runLearningJob(job.id, { runReview: async ({ budget }) => { ceiling = budget.tokenBudget; return noChange(35000)(); } });
  assert.equal(ceiling, 48000, 'the review may use its whole job budget');
  assert.equal(result.state, 'completed'); assert.equal(result.attemptBudget.tokenBudget, 48000);
  // The reservation is the expected cost of one review (half the job budget
  // until the route has been measured), not the ceiling and not the whole
  // remainder of the day: an unknown outcome is charged this, so sizing it at
  // the ceiling spent 48000 on reviews that measurably cost about 20000.
  assert.equal(result.reservedTokens, 24000, 'the reservation is the expected cost of one review');
  assert.equal(reservation(job).tokensUsed, 35000); assert.equal(reservation(job).conservative, false);
  assert.equal(learningUsage().tokensUsed, 35000, 'a reported overage is charged'); assert.equal(learningUsage().reservedTokens, 0);
});

test('a day that cannot fund a realistic review defers it without a request and resumes it when the day can', async () => {
  configure({ dailyTokenBudget: 20000 });
  const job = automatic();
  const [deferred] = await processLearningReviews({ runReview: () => assert.fail('A review that cannot finish must not be dispatched') });
  assert.equal(deferred.id, job.id); assert.equal(deferred.state, 'paused'); assert.equal(deferred.reasonPaused, 'daily_budget');
  assert.equal(deferred.reviewStarted, undefined); assert.equal(deferred.reservationId, undefined);
  assert.equal(learningUsage().tokensUsed, 0); assert.equal(listRecords('core.learning.reservation').length, 0);

  // A later trigger for the same scope joins the deferred review instead of piling up another job.
  const joined = automatic();
  assert.equal(joined.id, job.id); assert.equal(joined.triggerCount, 2); assert.equal(joined.state, 'paused'); assert.equal(joined.reasonPaused, 'daily_budget');
  assert.equal(listRecords('core.learning.job').length, 1);

  // Polling an unaffordable deferral neither dispatches nor rewrites it.
  const before = getRecord('core.learning.job', job.id);
  assert.deepEqual(await processLearningReviews({ runReview: () => assert.fail('The day still cannot fund the review') }), []);
  assert.deepEqual(getRecord('core.learning.job', job.id), before);

  configure({ dailyTokenBudget: 100000 });
  const [completed] = await processLearningReviews({ runReview: noChange(20000) });
  assert.equal(completed.id, job.id); assert.equal(completed.state, 'completed'); assert.equal(learningUsage().tokensUsed, 20000);
});

test('a new UTC day resumes a budget-deferred review, but never one that was already dispatched or whose source stopped', async () => {
  configure({ dailyTokenBudget: 48000 });
  const first = explicit();
  assert.equal((await runLearningJob(first.id, { runReview: noChange(30000) })).state, 'completed');
  const waiting = explicit(), dispatched = explicit();
  for (const job of [waiting, dispatched]) {
    const paused = await runLearningJob(job.id, { runReview: () => assert.fail('18000 tokens cannot fund a 30000-token review') });
    assert.equal(paused.state, 'paused'); assert.equal(paused.reasonPaused, 'daily_budget'); assert.equal(paused.expectedTokens, 30000);
  }
  putRecord('core.learning.job', dispatched.id, { ...getRecord('core.learning.job', dispatched.id), reviewStarted: true, dispatchedAt: new Date().toISOString() });
  assert.deepEqual(await processLearningReviews({ runReview: () => assert.fail('The same day stays exhausted') }), []);
  // The ledger is keyed by UTC day: a new day starts with the whole budget.
  const today = learningUsage().day;
  putRecord('core.learning.usage', today, { day: today, tokensUsed: 0, reservedTokens: 0 });
  session.executionState = 'paused'; saveSession(session);
  assert.deepEqual(await processLearningReviews({ runReview: () => assert.fail('A stopped source is not resumed by the budget') }), []);
  assert.equal(inspectLearningJob(waiting.id).state, 'paused');
  session.executionState = 'idle'; saveSession(session);
  const [resumed] = await processLearningReviews({ runReview: noChange(30000) });
  assert.equal(resumed.id, waiting.id); assert.equal(resumed.state, 'completed');
  assert.equal(inspectLearningJob(dispatched.id).state, 'paused', 'a dispatched request is never replayed without its owner');
  assert.equal(inspectLearningJob(dispatched.id).reasonPaused, 'daily_budget');
});

test('once a route has a measured cost, a job whose budget is below it stops before any request', async () => {
  const measured = explicit();
  assert.equal((await runLearningJob(measured.id, { runReview: noChange(20000) })).state, 'completed');
  configure({ tokenBudget: 12000 });
  const small = explicit(), usage = learningUsage().tokensUsed;
  const result = await runLearningJob(small.id, { runReview: () => assert.fail('A 12000-token budget cannot finish a 20000-token review') });
  assert.equal(result.state, 'budget_limited'); assert.equal(result.error, 'LEARNING_BUDGET'); assert.equal(result.expectedTokens, 20000);
  assert.equal(result.reviewStarted, undefined); assert.equal(result.reservationId, undefined);
  assert.equal(learningUsage().tokensUsed, usage); assert.equal(listRecords('core.learning.reservation').length, 1);
  // A measurement only refuses work while it is fresh. Refused jobs produce no
  // new measurement, so a stale one lets a single attempt run and re-measure
  // instead of locking the route out indefinitely.
  const key = digest([small.providerFingerprint, small.selection, 'review']), recorded = getRecord('core.learning.route-usage', key);
  assert.equal(recorded.typicalTokens, 20000); assert.equal(recorded.samples, 1);
  putRecord('core.learning.route-usage', key, { ...recorded, updatedAt: new Date(Date.now() - 2 * 86400000).toISOString() });
  let probes = 0;
  const probed = await runLearningJob(explicit().id, { runReview: async ({ budget }) => { probes++; assert.equal(budget.tokenBudget, 12000); return noChange(9000)(); } });
  assert.equal(probes, 1); assert.equal(probed.state, 'completed');
  assert.equal(getRecord('core.learning.route-usage', key).typicalTokens, Math.round(20000 * 0.7 + 9000 * 0.3));
  // Raising the budget restores dispatch for fresh work.
  configure({ tokenBudget: 48000 });
  assert.equal((await runLearningJob(explicit().id, { runReview: noChange(20000) })).state, 'completed');
});

test('a stop at the token ceiling is settled at its measured usage, while other interruptions stay uncertain', async () => {
  const interrupted = ({ stopReason, usage }) => class {
    constructor(_provider, draft) { this.draft = draft; }
    async run() { if (usage) this.draft.usage = usage; this.interrupted = true; this.stopReason = stopReason; }
    async interrupt() {}
    async close() {}
  };
  const review = (job, fixture) => runLearningJob(job.id, { runReview: input => runRestrictedLearningModel({ ...input, Engine: interrupted(fixture) }) });
  const limited = explicit(), known = await review(limited, { stopReason: 'token_limit', usage: { tokens: 30000, available: true } });
  assert.equal(known.state, 'budget_limited'); assert.equal(known.error, 'LEARNING_BUDGET'); assert.equal(known.failureKind, 'budget_or_usage');
  assert.equal(known.requestOutcome, 'known'); assert.equal(known.tokensUsed, 30000);
  assert.equal(reservation(limited).conservative, false); assert.equal(learningUsage().tokensUsed, 30000);
  const cancelled = explicit(), unknown = await review(cancelled, { stopReason: 'learning_cancelled', usage: { tokens: 30000, available: true } });
  assert.equal(unknown.state, 'budget_limited'); assert.equal(unknown.requestOutcome, 'uncertain');
  // Charged the measured expected cost of this route (30000 + 25% margin),
  // not the job ceiling.
  assert.equal(reservation(cancelled).conservative, true); assert.equal(reservation(cancelled).tokensUsed, 37500);
  assert.equal(learningUsage().tokensUsed, 67500, '30000 measured plus the 37500 expected cost of the uncertain request');
  assert.equal(learningUsage().reservedTokens, 0);
});
