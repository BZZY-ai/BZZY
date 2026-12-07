import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSession, saveSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';
import { projectIdentityForSession } from '../src/engine/project-identity.js';
import { appendEvent, getRecord, putRecord, listRecords } from '../src/engine/database.js';
import { artifact } from '../src/engine/evidence.js';
import { recordWorkObservation } from '../src/engine/episode.js';
import { queueLearningReview, learningMaterial, runLearningJob, inspectLearningJob } from '../src/engine/learning.js';

// A review used to be all-or-nothing: one proposal that failed any clause, a
// Markdown fence, or an extra lesson discarded every valid lesson in a response
// that had already been paid for. These pin the per-proposal contract and the
// gates it must not weaken.
let root, prior, session;
test.beforeEach(() => {
  prior = process.env.BZZY_HOME; root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-learning-output-')));
  process.env.BZZY_HOME = path.join(root, 'private');
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  session = createSession(getProvider('codex'), cwd, 'offline-review-model'); session.projectRoot = cwd;
  projectIdentityForSession(session, { create: true }); saveSession(session);
});
test.afterEach(() => { if (prior === undefined) delete process.env.BZZY_HOME; else process.env.BZZY_HOME = prior; fs.rmSync(root, { recursive: true, force: true }); });

const message = (text = 'Compare owner and anonymous baselines; keep missing proof inconclusive.') => appendEvent(session.id, 'message.user', { text });
function queued() {
  const source = message();
  return { source, job: queueLearningReview(session, { reason: 'explicit', sourceId: source.id }) };
}
// Each proposal states a different claim. Reusing one sentence would make
// every lesson a restatement of the last, which the host now folds into the
// record it already holds -- these tests are about citations and limits, so
// their proposals have to be genuinely distinct knowledge.
const claims = [
  'Compare a controlled baseline before classifying an authorization response.',
  'Record the exact request headers that produced a cache hit on a shared edge.',
  'Enumerate pagination cursors to detect records outside the current tenant.',
  'Capture the signed download expiry before treating a link as durable.',
  'Verify that a websocket upgrade retains the original session identity.',
  'Measure name resolution separately from the proxy when a fetch fails.',
  'Confirm an invitation message arrives before calling the guest path reachable.',
  'Inspect the redirect allowlist for wildcard subdomain acceptance.',
];
const procedures = [
  'Record the authorized baseline, repeat the request without access, and stop when the control is unavailable.',
  'Capture both cache keys, replay the static-looking path anonymously, and stop when no shared cache answers.',
  'Page every cursor to its end, compare tenant identifiers, and stop when an identifier cannot be attributed.',
];
let claimIndex = 0, procedureIndex = 0;
const lesson = (sourceIds, changes = {}) => ({ kind: 'hypothesis', statement: claims[claimIndex++ % claims.length],
  rationale: 'The recorded comparison was the decisive check.', evidence: [], sourceIds, ...changes });
const skill = (sourceIds, changes = {}) => ({ name: `baseline-check-${randomUUID().slice(0, 8)}`, description: 'When an authorization result needs a control.',
  instructions: procedures[procedureIndex++ % procedures.length], sourceIds, ...changes });
const review = (job, output, tokens = 200) => runLearningJob(job.id, { runReview: async () => ({ text: typeof output === 'string' ? output : JSON.stringify(output), tokens }) });
const lessons = () => listRecords('memory').filter(record => record.provenance?.kind === 'learning');

test('a Markdown fence or surrounding prose around the proposal object is accepted', async () => {
  const fenced = queued();
  const first = await review(fenced.job, '```json\n' + JSON.stringify({ lessons: [lesson([fenced.source.id])], skills: [] }) + '\n```');
  assert.equal(first.state, 'completed'); assert.equal(first.result.lessonIds.length, 1); assert.equal(first.outputDiagnostics.envelope, 'fenced');
  const wrapped = queued();
  const second = await review(wrapped.job, `Here is the review {as requested}:\n${JSON.stringify({ lessons: [lesson([wrapped.source.id])], skills: [] })}\nNo other change is supported.`);
  assert.equal(second.state, 'completed'); assert.equal(second.result.lessonIds.length, 1); assert.equal(second.outputDiagnostics.envelope, 'extracted');
  const bare = queued();
  assert.equal((await review(bare.job, { lessons: [lesson([bare.source.id])], skills: [] })).outputDiagnostics.envelope, 'json');
  assert.equal(lessons().length, 3);
});

test('one invalid proposal no longer discards the valid ones, and the receipt names each rejected clause', async () => {
  const { source, job } = queued(), id = source.id;
  const kept = [lesson([id]), lesson([id], { kind: 'failed_approach' })];
  const result = await review(job, { lessons: [kept[0], lesson([id], { kind: 'observation' }), lesson(['not-an-inspected-record']),
    lesson([id], { rationale: '' }), lesson([id], { truth: 'confirmed' }), kept[1]], skills: [] });
  assert.equal(result.state, 'completed'); assert.equal(result.error, undefined);
  assert.deepEqual(result.outputDiagnostics.proposed, { lessons: 6, skills: 0, profiles: 0, resolutions: 0, skillUpdates: 0 });
  assert.equal(result.outputDiagnostics.accepted.lessons, 2);
  assert.deepEqual(result.outputDiagnostics.rejected, { lessons: { kind: 1, source_ids: 1, text_bounds: 1, asserted_truth: 1 } });
  const stored = lessons();
  assert.deepEqual(stored.map(record => record.statement).sort(), kept.map(item => item.statement).sort());
  assert.ok(stored.every(record => record.truth === 'hypothesis' && record.claimedTruth === 'hypothesis'), 'a learned lesson is only ever a hypothesis');
  assert.deepEqual(getRecord('core.learning.output', job.id).parsed.lessons, kept);
});

test('proposals beyond the limits are dropped while the first valid ones are kept', async () => {
  const { source, job } = queued(), id = source.id;
  const result = await review(job, { lessons: Array.from({ length: 6 }, () => lesson([id])), skills: Array.from({ length: 3 }, () => skill([id])) });
  assert.equal(result.state, 'completed'); assert.equal(result.result.lessonIds.length, 4); assert.equal(result.result.skillPublications.length, 2);
  assert.deepEqual(result.outputDiagnostics.rejected, { lessons: { over_limit: 2 }, skills: { over_limit: 1 } });
});

test('uninspected citations are removed, never stored, and a proposal with no inspected source is dropped', async () => {
  session.goal = { id: randomUUID(), objective: 'Check the controlled authorization baseline.', status: 'active' }; saveSession(session);
  const runId = randomUUID(); putRecord('run', session.id, { id: runId, sessionId: session.id, state: 'running', goalMode: true, goalId: session.goal.id });
  recordWorkObservation(session, { runId, itemId: 'attempt-1', command: 'node fixture.js', name: 'exec_command', kind: 'command_execution',
    output: 'baseline differs', failed: true, exitCode: 1, status: 'completed' });
  const saved = artifact(session, 'Recorded baseline comparison.', 'baseline');
  const { source, job } = queued(), material = learningMaterial(job).material;
  const episode = material.find(item => item.type === 'episode'), goalId = `goal:${session.goal.id}`;
  assert.ok(episode?.attempts?.[0]?.id, 'the packet nests an attempt ID inside its episode record');
  assert.ok(material.some(item => item.sourceId === saved.id && item.type === 'artifact'));
  let prompt;
  const result = await runLearningJob(job.id, { runReview: async input => { prompt = input.prompt; return { tokens: 200, text: JSON.stringify({ skills: [], lessons: [
    lesson([source.id, 'foreign-record-0001'], { evidence: [saved.id, 'missing-artifact-0001'] }),
    lesson([session.goal.id, source.id]), lesson([episode.attempts[0].id, episode.sourceId]),
    lesson(['foreign-record-0002'], { evidence: [saved.id] }),
    // The objective alone is the task, not something learned from doing it.
    lesson([session.goal.id])] }) }; } });
  assert.match(prompt, /SOURCE ID RULES/);
  assert.ok(prompt.includes(JSON.stringify(material.map(item => item.sourceId))), 'the reviewer is told exactly which source IDs exist');
  assert.ok(prompt.includes(JSON.stringify([saved.id])), 'and which of them are evidence artifacts');
  assert.equal(result.state, 'completed'); assert.equal(result.result.lessonIds.length, 3);
  assert.deepEqual(result.outputDiagnostics.filtered, { sourceIds: 2, aliasedSourceIds: 3, evidence: 1 });
  assert.deepEqual(result.outputDiagnostics.rejected, { lessons: { source_ids: 1, no_observation: 1 } });
  const parsed = getRecord('core.learning.output', job.id).parsed.lessons;
  assert.deepEqual(parsed.map(item => item.sourceIds), [[source.id], [goalId, source.id], [episode.sourceId]]);
  assert.deepEqual(parsed.map(item => item.evidence), [[saved.id], [], []]);
  const inspected = new Set(material.map(item => item.sourceId));
  for (const record of lessons()) {
    assert.ok(record.provenance.sourceIds.every(id => inspected.has(id)), 'every stored source ID was inspected in this packet');
    assert.ok(record.evidence.every(id => id === saved.id));
  }
  assert.doesNotMatch(JSON.stringify(lessons()), /foreign-record|missing-artifact/);
});

test('credential-like text drops only the proposal that carries it', async () => {
  const { source, job } = queued(), id = source.id, safe = lesson([id]);
  const result = await review(job, { lessons: [lesson([id], { statement: 'Sign in with password=fixture-private-value before the comparison.' }), safe],
    skills: [skill([id], { instructions: 'Send Authorization: Bearer fixture-private-token with the baseline request.' })] });
  assert.equal(result.state, 'completed'); assert.equal(result.result.lessonIds.length, 1); assert.equal(result.result.skillPublications.length, 0);
  assert.deepEqual(result.outputDiagnostics.rejected, { lessons: { credentials: 1 }, skills: { credentials: 1 } });
  assert.deepEqual(lessons().map(record => record.statement), [safe.statement]);
  for (const kind of ['memory', 'core.learning.output', 'core.learning.job', 'core.skill.candidate']) {
    assert.doesNotMatch(JSON.stringify(listRecords(kind)), /fixture-private-(?:value|token)/, `${kind} must not retain rejected credential text`);
  }
});

test('an invalid optional proposal does not discard valid lessons', async () => {
  const { source, job } = queued(), id = source.id;
  const result = await review(job, { lessons: [lesson([id])], skills: [],
    profiles: [{ target: 'user', text: 'Prefers reports hosted at https://example.invalid/reports.', reason: 'The user asked for it.', sourceId: id }],
    resolutions: [{ signatureHash: 'f'.repeat(64), symptom: 'The fixture exits non-zero.', fixSteps: ['Guard the missing value.'], sourceIds: [id] }],
    skillUpdates: [{ skillId: 'absent-skill', baseVersion: '1', baseRevision: 1, rationale: 'Tighten the stop condition.', sourceIds: [id],
      ops: [{ op: 'replace_text', find: 'stop', replace: 'stop and report' }] }] });
  assert.equal(result.state, 'completed'); assert.equal(result.result.lessonIds.length, 1);
  assert.deepEqual(result.result.profileProposalIds, []); assert.deepEqual(result.result.resolutionIds, []); assert.deepEqual(result.result.skillUpdateIds, []);
  assert.deepEqual(result.outputDiagnostics.rejected, { profiles: { profile_private: 1 }, resolutions: { resolution_signature: 1 }, skillUpdates: { update_base: 1 } });
});

test('a review with no usable proposal still fails, records its clause and publishes nothing', async () => {
  const marker = 'SYNTHETIC_MODEL_TEXT_THAT_MUST_NOT_BE_RETAINED';
  const prose = queued(), failedJson = await review(prose.job, `I could not review these records. ${marker}`);
  assert.equal(failedJson.state, 'failed'); assert.equal(failedJson.error, 'INVALID_LEARNING_OUTPUT'); assert.equal(failedJson.failureKind, 'invalid_output');
  assert.equal(failedJson.requestOutcome, 'known'); assert.equal(failedJson.outputDiagnostics.clause, 'json'); assert.equal(failedJson.outputDiagnostics.envelope, 'invalid');
  const shape = queued(), failedShape = await review(shape.job, { result: marker });
  assert.equal(failedShape.state, 'failed'); assert.equal(failedShape.outputDiagnostics.clause, 'shape');
  const invalid = queued(), failedAll = await review(invalid.job, { lessons: [lesson([invalid.source.id], { kind: 'conclusion', statement: marker }), lesson(['foreign-record-0003'])],
    skills: [skill([invalid.source.id], { name: 'Not A Valid Name' })] });
  assert.equal(failedAll.state, 'failed'); assert.equal(failedAll.error, 'INVALID_LEARNING_OUTPUT');
  assert.equal(failedAll.outputDiagnostics.clause, 'no_valid_proposal');
  assert.deepEqual(failedAll.outputDiagnostics.rejected, { lessons: { kind: 1, source_ids: 1 }, skills: { skill_name: 1 } });
  assert.equal(lessons().length, 0); assert.equal(listRecords('core.learning.output').length, 0); assert.equal(listRecords('core.skill.candidate').length, 0);
  for (const job of [prose.job, shape.job, invalid.job]) assert.doesNotMatch(JSON.stringify(inspectLearningJob(job.id)), new RegExp(marker), 'the receipt holds clause names and counts, never model text');
});

test('empty proposals complete as no change and unknown top-level fields are ignored', async () => {
  for (const output of ['{}', '{"lessons":[]}', '{"lessons":[],"skills":[],"notes":"nothing reusable"}', '{"lessons":null,"skills":null}']) {
    const { job } = queued(), result = await review(job, output);
    assert.equal(result.state, 'completed', output); assert.equal(result.result.noChange, true, output);
    assert.equal(result.outputDiagnostics.ignoredFields, output.includes('notes') ? 1 : 0);
  }
  assert.equal(lessons().length, 0);
});

test('a fully valid output is stored exactly as the reviewer returned it', async () => {
  const { source, job } = queued(), id = source.id;
  const output = { lessons: [lesson([id]), lesson([id, id], { kind: 'decision' })], skills: [skill([id], { domain: 'general' })],
    profiles: [{ target: 'user', text: 'Prefer concise reports with explicit uncertainty.', reason: 'The user explicitly requested this style.', sourceId: id }] };
  const result = await review(job, output);
  assert.equal(result.state, 'completed'); assert.deepEqual(result.outputDiagnostics.rejected, {});
  assert.deepEqual(result.outputDiagnostics.filtered, { sourceIds: 0, aliasedSourceIds: 0, evidence: 0 }); assert.equal(result.outputDiagnostics.ignoredFields, 0);
  assert.deepEqual(getRecord('core.learning.output', job.id).parsed, { ...output, resolutions: [], skillUpdates: [] });
});
