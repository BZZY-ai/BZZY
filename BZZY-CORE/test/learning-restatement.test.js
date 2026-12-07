// A learning review is shown the lessons it already wrote and proposes them
// again in new words. Every exact-match check passed, so each restatement
// became another record: the slack engagement (2026-12-03..06, 16 completed
// reviews) stored 63 memories carrying 28 distinct claims and staged 26 skill
// candidates for about 5 procedures, and the recall brief then spent its whole
// budget delivering one claim restated thirteen times.
//
// The statements below are the exact text of those records.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSession, saveSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';
import { projectIdentityForSession } from '../src/engine/project-identity.js';
import { appendEvent, listRecords, getRecord, putRecord } from '../src/engine/database.js';
import { queueLearningReview, runLearningJob, inspectLearningJob, learningMaterial } from '../src/engine/learning.js';
import { recordWorkObservation } from '../src/engine/episode.js';
import { randomUUID } from 'node:crypto';
import { restatesKnowledge } from '../src/engine/knowledge-text.js';
import { taskKnowledgeBrief } from '../src/engine/task-knowledge-brief.js';
import { remember } from '../src/engine/memory.js';
import { listSkillCandidates } from '../src/engine/skills.js';

let root, session, prior;
const names = ['BZZY_HOME', 'BZZY_CODEX_HOME'];
test.beforeEach(() => {
  prior = Object.fromEntries(names.map(name => [name, process.env[name]]));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-restatement-')));
  process.env.BZZY_HOME = path.join(root, 'private');
  process.env.BZZY_CODEX_HOME = path.join(root, 'fixture-auth'); fs.mkdirSync(process.env.BZZY_CODEX_HOME, { mode: 0o700 });
  fs.writeFileSync(path.join(process.env.BZZY_CODEX_HOME, 'auth.json'), '{}', { mode: 0o600 });
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  session = createSession(getProvider('codex'), cwd, 'offline-review-model'); session.projectRoot = cwd;
  projectIdentityForSession(session, { create: true }); saveSession(session);
  // Default policy: new procedures stage as inert candidates for owner review,
  // exactly as the engagement that produced 26 synonyms ran.
});
test.afterEach(() => { for (const name of names) if (prior[name] === undefined) delete process.env[name]; else process.env[name] = prior[name]; fs.rmSync(root, { recursive: true, force: true }); });

// Exact recorded statements, in the order the engagement stored them.
const budgetLesson = [
  'Interactive challenge loops should have a small fixed round or time budget; when the budget is exhausted without a verified completion signal, record the surface as blocked and pursue only an owner-approved access route.',
  'Repeated rounds of an interactive challenge should be bounded by a small round or time budget; when that budget ends without a verified completion signal, record the access surface as blocked and wait for an owner-approved access route.',
  'Repeated attempts at an interactive anti-automation challenge should use a small fixed round or time budget; if the budget ends without a verified completion signal, record the access surface as blocked and wait for an owner-approved access route.',
  'Give repeated interactive challenge attempts a small round or time budget; when it expires without a verified completion signal, record the path as blocked and require an approved access route.',
  'Bound interactive challenge attempts with a small fixed round or elapsed-time budget; if the budget ends without a verified completion signal, stop and record the surface as blocked pending an owner-approved access route.',
];
const severityLesson = [
  'When a project defines success as one new high- or critical-severity finding, log qualifying medium findings with their required evidence but continue testing toward a high or critical result; a medium does not satisfy the completion condition.',
  'When a project defines success as finding a new high- or critical-severity issue, record qualifying medium findings in the required location but continue testing; a medium finding does not satisfy the completion condition.',
  'When the stated success condition is a new high or critical severity finding, log qualifying medium findings with their required evidence but continue testing; a medium finding does not satisfy completion.',
];
// Genuinely different claims the gate must keep apart.
const distinct = [
  'A successful response from a state-changing authorization endpoint is insufficient evidence of unauthorized persistence; require an independent state read or a demonstrated privilege effect before reporting it.',
  'For privacy or sharing controls, a changed or hidden setting is evidence of configuration only; effective enforcement should be checked through the behavior observed by the affected actor before accepting or refuting the security claim.',
  'Before declaring a security-finding task complete, reconcile the current owner’s acceptance criterion instead of choosing between records that name different severity thresholds.',
  'Offline client evidence establishes the Fn010N wire step as a title value, an interactivity value and a fields value carrying elements and required names.',
];

test('restatement detection folds reworded claims and keeps genuinely different ones apart', () => {
  for (const wording of budgetLesson.slice(1)) assert.ok(restatesKnowledge(wording, budgetLesson[0]), `must fold: ${wording.slice(0, 50)}`);
  for (const wording of severityLesson.slice(1)) assert.ok(restatesKnowledge(wording, severityLesson[0]), `must fold: ${wording.slice(0, 50)}`);
  // Across ideas, and between the two severity-shaped claims that a looser
  // threshold would merge, nothing may fold.
  for (const left of distinct) for (const right of [...distinct, budgetLesson[0], severityLesson[0]]) {
    if (left === right) continue;
    assert.ok(!restatesKnowledge(left, right), `must stay distinct:\n  ${left.slice(0, 60)}\n  ${right.slice(0, 60)}`);
  }
  assert.ok(!restatesKnowledge(severityLesson[0], budgetLesson[0]));
});

const review = statements => async () => ({ tokens: 4000, text: JSON.stringify({
  lessons: statements.map(statement => ({ kind: 'decision', statement, rationale: 'Recorded in the reviewed material.', evidence: [], sourceIds: [] })),
  skills: [], profiles: [] }) });

// Every real packet carries an episode of recorded runs, and a lesson now has
// to cite one, so these fixtures record work before reviewing it.
function recordRun(label) {
  const runId = randomUUID();
  putRecord('run', session.id, { id: runId, sessionId: session.id, state: 'running', goalMode: false, goalId: null });
  recordWorkObservation(session, { runId, itemId: label, command: `curl -s https://example.test/${label}`,
    name: 'exec_command', kind: 'command_execution', output: 'bounded retry loop ended without a completion signal',
    failed: true, exitCode: 1, status: 'completed' });
}
async function runReviewWith(statements) {
  recordRun(`attempt-${randomUUID().slice(0, 8)}`);
  const source = appendEvent(session.id, 'message.user', { text: 'Bound the retry loop and keep testing for a high severity issue.' });
  const job = queueLearningReview(session, { reason: 'explicit', sourceId: source.id });
  const episode = learningMaterial(inspectLearningJob(job.id)).material.find(item => item.type === 'episode');
  // Each proposal cites the recorded run it came from, as a real review must.
  const cited = statements.map(statement => ({ kind: 'decision', statement, rationale: 'Recorded in the reviewed material.',
    evidence: [], sourceIds: [episode.sourceId] }));
  await runLearningJob(job.id, { runReview: async () => ({ tokens: 4000, text: JSON.stringify({ lessons: cited, skills: [], profiles: [] }) }) });
  return inspectLearningJob(job.id);
}

test('a review that restates a recorded lesson reinforces it instead of storing a second copy', async () => {
  const first = await runReviewWith([budgetLesson[0]]);
  assert.equal(first.state, 'completed');
  assert.equal(first.result.lessonIds.length, 1, 'the first statement of a claim is stored');
  const stored = first.result.lessonIds[0];

  const second = await runReviewWith([budgetLesson[1], budgetLesson[2]]);
  assert.equal(second.state, 'completed');
  assert.deepEqual(second.result.lessonIds, [], 'no second record for a reworded claim');
  assert.equal(second.result.reinforcedIds.length, 2);
  assert.ok(second.result.reinforcedIds.every(id => id === stored), 'both restatements reinforce the original');
  assert.equal(second.result.noChange, true, 'a review that only restated existing knowledge changed nothing');

  const memories = listRecords('memory').map(record => record.data ?? record);
  assert.equal(memories.length, 1, 'one record per claim, not one per review');
  const record = getRecord('memory', stored);
  assert.equal(record.statement, budgetLesson[0], 'the original wording is never rewritten');
  assert.equal(record.truth, 'hypothesis', 'agreement is not verification');
  assert.equal(record.reinforcedCount, 2);

  // A genuinely new claim in the same review is still stored.
  const third = await runReviewWith([budgetLesson[3], distinct[0]]);
  assert.equal(third.result.lessonIds.length, 1);
  assert.equal(third.result.reinforcedIds.length, 1);
  assert.equal(third.result.noChange, false);
  assert.equal(listRecords('memory').length, 2);
});

test('the recall brief delivers each conclusion once instead of spending its budget on one claim', () => {
  const goal = { id: 'goal-restatement', status: 'active', objective: 'find at least a real medium severity vuln' };
  for (const statement of [...severityLesson, ...budgetLesson]) {
    remember(session, { kind: 'decision', statement, rationale: 'Recorded during the engagement.' });
  }
  remember(session, { kind: 'hypothesis', statement: distinct[1], rationale: 'Recorded during the engagement.' });
  const { brief } = taskKnowledgeBrief(session, goal, { maximumBytes: 8500 });
  const delivered = brief.items.filter(item => item.kind === 'memory');
  const severityCopies = delivered.filter(item => severityLesson.some(statement => restatesKnowledge(item.statement, statement)));
  assert.ok(severityCopies.length <= 1, `one wording of a claim reaches the model, got ${severityCopies.length}`);
  assert.ok(delivered.length < severityLesson.length + budgetLesson.length, 'restatements are not all delivered');
  assert.ok(brief.omitted > 0, 'dropped restatements stay visible as omissions');
  // Every record remains in storage and searchable; only delivery is bounded.
  assert.equal(listRecords('memory').length, severityLesson.length + budgetLesson.length + 1);
});

test('a reworded procedure reuses its pending candidate instead of staging a synonym', async () => {
  appendEvent(session.id, 'message.user', { text: 'Bound the interactive challenge retries.' });
  const procedure = {
    description: 'When an authorized review repeats an interactive anti-automation challenge without a verified completion signal.',
    instructions: 'Set a small fixed round or elapsed-time budget before the first attempt. Define the verified completion signal in advance. When the budget ends without that signal, stop, record the access surface as blocked, and wait for an owner-approved access route. Never treat repeated rounds as progress.',
  };
  const reworded = {
    description: 'When an authorized assessment repeats an interactive anti-automation challenge and no verified completion signal appears.',
    instructions: 'Decide a small fixed round or elapsed-time budget before the first attempt, and define the verified completion signal in advance. Once the budget ends without that signal, stop, record the access surface as blocked, and wait for an owner-approved access route. Repeated rounds are never progress.',
  };
  const stage = async (name, body) => {
    recordRun(`skill-${randomUUID().slice(0, 8)}`);
    const job = queueLearningReview(session, { reason: 'explicit', sourceId: appendEvent(session.id, 'message.user', { text: 'Another bounded retry turn.' }).id });
    const cite = [learningMaterial(inspectLearningJob(job.id)).material.find(item => item.type === 'episode').sourceId];
    await runLearningJob(job.id, { runReview: async () => ({ tokens: 4000, text: JSON.stringify({
      lessons: [], profiles: [], skills: [{ name, domain: 'security', ...body, sourceIds: cite }] }) }) });
    return inspectLearningJob(job.id);
  };
  const first = await stage('budgeted-interactive-challenge-handling', procedure);
  assert.equal(first.result.skillCounts.staged, 1);
  const second = await stage('bound-security-retry-escalation', reworded);
  assert.equal(second.result.skillCounts.staged, 0, 'a reworded procedure does not stage a synonym');
  assert.equal(second.result.skillCounts.reused, 1);
  const { candidates } = listSkillCandidates({ session });
  assert.equal(candidates.length, 1, 'the owner triages one candidate, not a queue of synonyms');
  assert.equal(candidates[0].enabled, false, 'reuse never changes an owner enable decision');
});

test('a superseded or contradicted claim is not reinforced; the proposal becomes its own record', async () => {
  const original = remember(session, { kind: 'decision', statement: budgetLesson[0], rationale: 'Recorded during the engagement.' });
  // The engagement moved past it: a newer record supersedes the original.
  remember(session, { kind: 'decision', statement: 'The interactive challenge is solvable with the approved solver, so bounded retries are no longer the stopping rule.',
    rationale: 'A later owner-approved access route changed the conclusion.', supersedes: original.id, expectedRevision: 1 });
  const job = await runReviewWith([budgetLesson[1]]);
  assert.equal(job.state, 'completed');
  assert.deepEqual(job.result.reinforcedIds, [], 'knowledge already moved past is never quietly restored');
  assert.equal(job.result.lessonIds.length, 1, 'the restatement is kept as its own record for review');
  assert.equal(getRecord('memory', original.id).reinforcedCount, undefined);
});

test('a status code or version is never read as the same claim, and each scope keeps its own record', () => {
  // Digits carry the whole distinction in a security lesson.
  assert.ok(!restatesKnowledge('The endpoint answered HTTP 401 for the anonymous role on every probe.',
    'The endpoint answered HTTP 403 for the anonymous role on every probe.'));
  assert.ok(!restatesKnowledge('The listener on port 8080 accepted the upgrade without the original identity.',
    'The listener on port 8443 accepted the upgrade without the original identity.'));
  assert.ok(restatesKnowledge('The endpoint answered HTTP 401 for the anonymous role on every probe.',
    'On every probe the endpoint answered HTTP 401 for the anonymous role.'));
});

// "An agent may only learn from evidence, never from its own opinion."
// 62 of the 63 lessons a measured engagement stored cited only the objective
// and a chat message, and read back as the objective reworded — with no
// evidence at all, so no later run could ever contradict them.
test('a lesson must rest on something observed, not on the task text or the agent’s own account', async () => {
  session.goal = { id: randomUUID(), objective: 'Find a real medium severity vulnerability.', status: 'active' };
  saveSession(session);
  const runId = randomUUID();
  putRecord('run', session.id, { id: runId, sessionId: session.id, state: 'running', goalMode: true, goalId: session.goal.id });
  recordWorkObservation(session, { runId, itemId: 'attempt-1', command: 'curl -s https://example.test/api/v1/users',
    name: 'exec_command', kind: 'command_execution', output: 'HTTP 401 for the anonymous role', failed: true, exitCode: 1, status: 'completed' });

  const source = appendEvent(session.id, 'message.user', { text: 'Find a real medium severity vulnerability.' });
  const job = queueLearningReview(session, { reason: 'explicit', sourceId: source.id });
  const material = learningMaterial(job).material;
  const episode = material.find(item => item.type === 'episode');
  assert.ok(episode?.attempts?.[0]?.id, 'the packet carries the recorded runs to learn from');
  const goalSource = material.find(item => item.type === 'goal');

  const result = await runLearningJob(job.id, { runReview: async () => ({ tokens: 4000, text: JSON.stringify({ skills: [], profiles: [], lessons: [
    // The shape that filled memory: grounded only in the task's own wording.
    { kind: 'decision', statement: 'When the objective names medium severity, a medium finding satisfies completion.',
      rationale: 'The objective says so.', evidence: [], sourceIds: [goalSource.sourceId] },
    // Grounded in a command that actually ran.
    { kind: 'hypothesis', statement: 'The users endpoint answered HTTP 401 for the anonymous role, so it is not reachable unauthenticated.',
      rationale: 'The recorded request returned 401.', evidence: [], sourceIds: [episode.attempts[0].id] },
  ] }) }) });
  assert.equal(result.state, 'completed');
  assert.equal(result.result.lessonIds.length, 1, 'only the observed lesson is stored');
  assert.deepEqual(result.outputDiagnostics.rejected, { lessons: { no_observation: 1 } });
  const stored = listRecords('memory').map(r => r.data ?? r).filter(r => r.provenance?.kind === 'learning');
  assert.equal(stored.length, 1);
  assert.match(stored[0].statement, /HTTP 401/);
  assert.ok(stored[0].provenance.sourceIds.includes(episode.sourceId), 'the lesson keeps the run it came from');
});

test('a review queued by work cannot learn from the task text, and having nothing observed is no change rather than a failure', async () => {
  recordRun('work-triggered');
  const source = appendEvent(session.id, 'message.user', { text: 'Find a real medium severity vulnerability.' });
  const restated = { kind: 'decision', statement: 'When the objective names medium severity, a medium finding satisfies completion.',
    rationale: 'The message says so.', evidence: [], sourceIds: [source.id] };
  // Queued because work happened: the first message is the task, not a lesson.
  const job = queueLearningReview(session, { reason: 'recorded_lesson', sourceId: source.id });
  const result = await runLearningJob(job.id, { runReview: async () => ({ tokens: 4000, text: JSON.stringify({ lessons: [restated], skills: [], profiles: [] }) }) });
  assert.equal(result.state, 'completed', 'a reviewer with nothing observed to learn from has not failed');
  assert.equal(result.error, undefined); assert.equal(result.result.noChange, true);
  assert.deepEqual(result.outputDiagnostics.rejected, { lessons: { no_observation: 1 } }, 'the dropped proposal is still on the receipt');
  assert.equal(listRecords('memory').length, 0);

  // The owner correcting the agent is neither observation nor the agent's own
  // opinion: a review queued for those words may rest a lesson on them.
  const correction = appendEvent(session.id, 'message.user', { text: 'No. Rate limiting on the login form is out of scope here; never report it.' });
  const corrected = queueLearningReview(session, { reason: 'user_correction', sourceId: correction.id });
  const kept = await runLearningJob(corrected.id, { runReview: async () => ({ tokens: 4000, text: JSON.stringify({ skills: [], profiles: [], lessons: [
    { kind: 'decision', statement: 'Rate limiting on the login form is out of scope for this program and is never reported.',
      rationale: 'The owner said so directly.', evidence: [], sourceIds: [correction.id] }] }) }) });
  assert.equal(kept.state, 'completed'); assert.equal(kept.result.lessonIds.length, 1);
  assert.match(getRecord('memory', kept.result.lessonIds[0]).statement, /out of scope/);
});
