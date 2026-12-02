import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSession, saveSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';
import { initializeProject } from '../src/engine/project.js';
import { database, putRecord, appendEvent, digest } from '../src/engine/database.js';
import { knowledgeDatabase } from '../src/engine/knowledge-index.js';
import { createSkill, setSkillEnabled, importSkill } from '../src/engine/skills.js';
import { exportFullSessionDebug, exportFullSessionDebugInWorker } from '../src/engine/session-full-debug.js';
import { exportSessionDebug } from '../src/engine/session-debug.js';

let directory, previous, parent;
test.beforeEach(() => {
  previous = { BZZY_HOME: process.env.BZZY_HOME, FULL_DEBUG_TOKEN: process.env.FULL_DEBUG_TOKEN };
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-full-debug-')));
  process.env.BZZY_HOME = path.join(directory, 'private'); delete process.env.FULL_DEBUG_TOKEN;
  const project = path.join(directory, 'project'); fs.mkdirSync(project);
  parent = createSession(getProvider('deepseek'), project, 'offline-deepseek', 'complete-session');
  initializeProject(parent); parent.executionState = 'running'; saveSession(parent);
});
test.afterEach(() => {
  for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(directory, { recursive: true, force: true });
});
function contents(file) {
  const result = spawnSync('python3', ['-c', 'import sys,json,zipfile,base64\nwith zipfile.ZipFile(sys.argv[1]) as z: print(json.dumps({n:base64.b64encode(z.read(n)).decode() for n in z.namelist()}))', file], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(Object.entries(JSON.parse(result.stdout)).map(([name, data]) => [name, Buffer.from(data, 'base64')]));
}
const rows = buffer => buffer.toString().trim().split('\n').filter(Boolean).map(JSON.parse);
const state = () => ({ records: database().prepare('SELECT * FROM records ORDER BY kind,id').all(), events: database().prepare('SELECT * FROM events ORDER BY seq').all() });

test('full and regular reports count native completions, scope receipts and Core outcomes at their own cutoff', async () => {
  const emit = (type, data) => appendEvent(parent.id, type, data);
  emit('diagnostic.run', { runId: 'old' });
  emit('diagnostic.run', { runId: 'pending', programScopeRequired: true });
  emit('diagnostic.run', { runId: 'scoped', programScopeRequired: true });
  emit('diagnostic.backend', { runId: 'scoped', method: 'program-scope-profile', outcome: 'acknowledged' });
  emit('diagnostic.run', { runId: 'legacy' });
  const params = { item: { id: 'view', type: 'imageView', path: 'input.png' } };
  emit('backend', { runId: 'old', method: 'item/started', params });
  for (let i = 0; i < 2; i++) {
    emit('backend', { runId: 'old', method: 'item/completed', params });
    emit('diagnostic.tool', { runId: 'legacy', callId: 'tool', name: 'get_task_state', outcome: 'returned',
      contextResult: { programScope: { state: 'legacy-unversioned', enrolled: false } } });
  }
  emit('backend', { runId: 'scoped', method: 'item/completed', params });
  emit('backend', { runId: 'old', method: 'item/completed', params: { item: { id: 'cmd', type: 'commandExecution', command: 'echo chromium', durationMs: 12 } } });
  emit('command.observed', { runId: 'old', callId: 'cmd', command: 'echo chromium', phase: 'completed', durationMs: 12 });
  emit('network.response', { status: 200, provenance: 'proxy-observed', responseHeaders: { 'cf-ray': 'present' } });
  emit('network.response', { status: 429, provenance: 'proxy-observed', responseHeaders: { 'cf-mitigated': 'challenge' } });
  emit('network.error', { provenance: 'proxy-observed', message: 'tlsv1 alert certificate unknown' });
  const activity = { sessionId: parent.id, id: 'timing', category: 'browser-setup', provenance: 'agent-reported' };
  emit('activity', { ...activity, status: 'running' });
  emit('activity', { ...activity, status: 'completed' });
  const files = contents((await exportFullSessionDebug(parent.id, { cwd: directory })).outputPath);
  const full = JSON.parse(files['manifest.json']).observations;
  const summary = files['overview.md'].toString().split('\n').find(line => line.startsWith('{"kind":"summary",'));
  assert.deepEqual(JSON.parse(summary).observations, full);
  assert.deepEqual(full.providerToolCalls, { finished: 3, commands: 1, imageViews: 2 });
  assert.equal(full.coreToolResults.taskStateReads, 1);
  assert.deepEqual(full.programScopeRuns, { enforced: 1, unscoped: 1, requiredUnconfirmed: 1, unknown: 1 });
  assert.equal(full.commandTiming.mentioningBrowserMs, 12);
  assert.equal(full.reportedBrowserIntervals['browser-setup'].completedIntervals, 1);
  assert.equal(full.reportedBrowserIntervals['browser-navigation'].elapsedMs, null);
  assert.equal(full.traffic.challengeResponses, 1);
  assert.equal(full.traffic.certificateUnknownEvents, 1);
  assert.equal(full.documentedAssessments, 0);
});

test('full and compact exports retain scoped memory-delivery counters and learning failure outcomes', async () => {
  const other = createSession(getProvider('deepseek'), parent.cwd, 'offline-other', 'foreign-session'); saveSession(other);
  const counters = { totalReads: 36, notModifiedReads: 22, deliveredKnowledgeItems: 14, emptyBriefReads: 3,
    repeatedReads: 2, responseSha256: 'a'.repeat(64), bytes: 1700, contextGeneration: 'generation-3', revision: 4 };
  putRecord('core.task-state.read', parent.id, { sessionId: parent.id, ...counters });
  putRecord('core.task-state.detail-read', parent.id + ':knowledgeBrief', { sessionId: parent.id, section: 'knowledgeBrief', reads: 7 });
  putRecord('core.learning.job', 'scoped-review', { id: 'scoped-review', sessionId: parent.id, state: 'budget_limited',
    failureKind: 'timeout', requestOutcome: 'uncertain' });
  putRecord('core.task-state.detail-read', other.id + ':knowledgeBrief', { sessionId: other.id, section: 'FOREIGN_DETAIL_COUNTER', reads: 999 });
  putRecord('core.learning.route-health', 'global-route-health', { consecutiveFailures: 3, failureKind: 'GLOBAL_ROUTE_HEALTH_NOT_SCOPED' });
  // Exact support for the detail-read kind must not broaden the capture policy.
  putRecord('core.task-state.detail-read.private', 'not-allowlisted', { sessionId: parent.id, details: 'UNALLOWLISTED_DETAIL_RECORD' });
  const before = state();
  const compact = exportSessionDebug(parent.id);
  const compactRows = fs.readFileSync(compact.outputPath, 'utf8').split('\n').filter(line => line.startsWith('{')).map(JSON.parse);
  const files = contents((await exportFullSessionDebug(parent.id)).outputPath), fullRows = rows(files['session/records.jsonl']);
  for (const exported of [compactRows, fullRows]) {
    const reads = exported.find(row => row.kind === 'core.task-state.read').data;
    for (const [key, value] of Object.entries(counters)) assert.equal(reads[key], value, key);
    const details = exported.filter(row => row.kind === 'core.task-state.detail-read');
    assert.equal(details.length, 1); assert.equal(details[0].data.sessionId, parent.id);
    assert.equal(details[0].data.section, 'knowledgeBrief'); assert.equal(details[0].data.reads, 7);
    const job = exported.find(row => row.kind === 'core.learning.job').data;
    assert.equal(job.failureKind, 'timeout'); assert.equal(job.requestOutcome, 'uncertain');
    assert.ok(!exported.some(row => row.kind === 'core.learning.route-health'));
    assert.doesNotMatch(JSON.stringify(exported), /FOREIGN_DETAIL_COUNTER|GLOBAL_ROUTE_HEALTH_NOT_SCOPED|UNALLOWLISTED_DETAIL_RECORD/);
  }
  assert.deepEqual(state(), before, 'Diagnostic export leaves durable delivery counters untouched.');
});

test('worker export reports safe real progress while the caller remains responsive during capture', async () => {
  for (let index = 0; index < 500; index++) appendEvent(parent.id, 'diagnostic.fixture', { index, text: 'Offline capture fixture. '.repeat(600) });
  fs.writeFileSync(path.join(parent.cwd, 'private-looking-file-name.txt'), 'Retained fixture file.');
  const before = state(), updates = [], timerPhases = []; let phase, callbackThrew = false;
  const timer = setInterval(() => { if (phase) timerPhases.push(phase); }, 1);
  let result;
  try {
    result = await exportFullSessionDebugInWorker(parent.id, { at: new Date(2026, 9, 26), onProgress: value => {
      updates.push(value); phase = value.phase;
      if (phase === 'workspace' && !callbackThrew) { callbackThrew = true; throw new Error('UI display failed; capture must continue.'); }
    } });
  } finally { clearInterval(timer); }
  assert.ok(timerPhases.some(value => ['overview', 'history', 'workspace', 'resources'].includes(value)), 'Caller timers must run during synchronous source capture, not just ZIP packaging.');
  assert.equal(callbackThrew, true);
  assert.equal(updates.at(-1).phase, 'complete');
  assert.equal(updates.at(-1).records, result.records); assert.equal(updates.at(-1).events, result.savedEvents);
  assert.equal(updates.at(-1).files, result.files); assert.equal(updates.at(-1).exclusions, result.exclusions);
  assert.ok(updates.at(-1).packagedFiles > 0); assert.ok(updates.at(-1).packagedBytes > 0);
  assert.ok(updates.some(value => value.phase === 'history' && value.records > 0));
  assert.ok(updates.some(value => value.phase === 'packaging' && value.packagedBytes > 0));
  const fields = new Set(['phase', 'elapsedMs', 'records', 'events', 'files', 'bytes', 'exclusions', 'packagedFiles', 'packagedBytes', 'inspectedBytes']);
  for (const update of updates) {
    assert.ok(Object.keys(update).every(key => fields.has(key)));
    for (const [key, value] of Object.entries(update)) if (key !== 'phase') assert.ok(Number.isSafeInteger(value) && value >= 0);
  }
  assert.doesNotMatch(JSON.stringify(updates), /private-looking-file-name|Offline capture fixture|project|sessionId/);
  assert.deepEqual(state(), before);
  const files = contents(result.outputPath); assert.equal(rows(files['session/events.jsonl']).filter(row => row.type === 'diagnostic.fixture').length, 500);
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('worker export failures keep safe phase diagnostics and never publish a completed result', async () => {
  const updates = [];
  await assert.rejects(exportFullSessionDebugInWorker(parent.id, { output: 'private-token=DO_NOT_SHOW/debug.zip', onProgress: value => updates.push(value) }),
    error => error.code === 'SESSION_DEBUG_MISSING' && error.exportPhase === 'packaging' && !error.message.includes('DO_NOT_SHOW'));
  assert.ok(updates.some(value => value.phase === 'packaging'));
  assert.ok(!updates.some(value => value.phase === 'complete'));
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
  await assert.rejects(exportFullSessionDebugInWorker(randomUUID()), error => error.code === 'SESSION_DEBUG_SESSION' && error.exportPhase === 'session');
});

test('full ZIP preserves long chat, memory, learning, notes, ledgers, evidence and derived sessions without changing the running session', async () => {
  const long = 'x'.repeat(90000) + 'END_OF_COMPLETE_DATA';
  fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'NOTES.md'), long);
  fs.mkdirSync(path.join(parent.cwd, '.bzzy', 'ledger')); fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'ledger', 'day.jsonl'), JSON.stringify({ sessionId: parent.id, record: { details: long } }) + '\n');
  fs.writeFileSync(path.join(parent.cwd, 'script.sh'), '#!/bin/sh\ntouch SHOULD_NEVER_EXECUTE\n');
  putRecord('core.session.memory.node', 'node-full', { id: 'node-full', sessionId: parent.id, summary: long, fields: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`field${i}`, i])) });
  putRecord('core.session.compactor.job', 'node-full', { id: 'node-full', sessionId: parent.id, state: 'paused', reason: 'foreground_work' });
  const jobId = randomUUID();
  putRecord('core.learning.job', jobId, { id: jobId, sessionId: parent.id, projectId: parent.projectId, state: 'complete', sourceId: `${parent.id}:1` });
  for (const kind of ['core.learning.packet', 'core.episode', 'core.episode.progress', 'core.skill.feedback', 'core.skill.outcome', 'core.skill.update', 'core.resolution', 'core.retrieval.metric']) {
    putRecord(kind, 'capture-' + kind, { id: 'capture-' + kind, sessionId: parent.id, projectId: parent.projectId,
      jobId, details: 'NEW_MEMORY_LOOP_DIAGNOSTIC', coverage: { sourceCutoff: 123, omittedItems: 2 } });
  }
  for (const kind of ['core.project.facts', 'core.retrieval.settings']) {
    putRecord(kind, parent.projectId, { projectId: parent.projectId, revision: 1, details: 'CURRENT_PROJECT_PROJECTION' });
    putRecord(kind, 'unrelated-project', { projectId: 'unrelated-project', details: 'FOREIGN_PROJECT_PROJECTION' });
  }
  putRecord('core.learning.output', jobId, { jobId, material: long, proposals: Array.from({ length: 300 }, (_, i) => `proposal${i}`) });
  putRecord('core.learning.reservation', 'reservation', { jobId, day: '2026-10-26', tokensUsed: 12 });
  putRecord('core.learning.usage', '2026-10-26', { day: '2026-10-26', tokensUsed: 900 });
  const review = createSession(getProvider('codex'), parent.cwd, 'offline-compactor');
  review.documentSourceSessionId = parent.id; review.role = 'learning-review'; review.purpose = 'document'; saveSession(review);
  appendEvent(review.id, 'text', { text: 'COMPACTOR_REVIEW_OUTPUT' });
  const other = createSession(getProvider('deepseek'), parent.cwd, 'other'); appendEvent(other.id, 'text', { text: 'UNRELATED_RAW_CHAT' });
  appendEvent(parent.id, 'message.user', { text: 'ORIGINAL_USER_INSTRUCTIONS' });
  appendEvent(parent.id, 'text', { text: long.slice(0, 45000) }); appendEvent(parent.id, 'text', { text: long.slice(45000) });
  appendEvent(parent.id, 'custom.future.event', { customDiagnostic: long });
  const evidence = path.join(process.env.BZZY_HOME, 'artifacts', 'evidence.bin'); fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(evidence, Buffer.from([137, 80, 78, 71, 0, 255, 100]));
  putRecord('artifact', 'evidence', { id: 'evidence', sessionId: parent.id, path: evidence, sha256: digest(fs.readFileSync(evidence)) });
  let method = createSkill({ name: 'full-method', description: 'Inspect the local supplied fixture.', instructions: 'FULL_METHOD_INSTRUCTIONS' }, { scope: 'global' });
  method = setSkillEnabled(method.name, true, method.revision, { scope: 'global' });
  const skillSource = path.join(directory, 'binary-skill'); fs.mkdirSync(skillSource); fs.mkdirSync(path.join(skillSource, 'assets'));
  fs.writeFileSync(path.join(skillSource, 'SKILL.md'), '---\nname: image-method\ndescription: Inspect the supplied diagram.\n---\nUse assets/diagram.png as reference.');
  fs.writeFileSync(path.join(skillSource, 'assets', 'diagram.png'), Buffer.from([137, 80, 78, 71, 0, 255, 200]));
  importSkill(skillSource, { scope: 'global' });
  const index = knowledgeDatabase(); index.prepare('INSERT INTO knowledge_documents VALUES (?,?,?,?,?,?,?,?)').run('key', parent.projectId, parent.id, 'memory', 'source', long, JSON.stringify({ statement: long }), new Date().toISOString());
  const before = state(), result = await exportFullSessionDebug(parent.id, { at: new Date(2026, 9, 26) });
  assert.equal(path.basename(result.outputPath), 'complete-session_full_debug_26102026.zip'); assert.equal(result.full, true); assert.deepEqual(state(), before);
  const files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.complete, true); assert.ok(manifest.sessionIds.includes(review.id)); assert.ok(!manifest.sessionIds.includes(other.id));
  assert.equal(files['workspace/script.sh'], undefined, 'Project files outside .bzzy are not diagnostic data.');
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace' && row.reason === 'project_files_not_captured' && row.subtree === true));
  assert.ok(manifest.fileScope.notCaptured.some(text => /outside \.bzzy/.test(text))); assert.match(manifest.scope, /not captured/);
  assert.equal(files['workspace/.bzzy/NOTES.md'].toString(), long);
  assert.equal(JSON.parse(files['workspace/.bzzy/ledger/day.jsonl']).record.details, long);
  const records = rows(files['session/records.jsonl']);
  assert.equal(records.find(row => row.kind === 'core.session.memory.node').data.summary, long);
  assert.equal(Object.keys(records.find(row => row.kind === 'core.session.memory.node').data.fields).length, 300);
  assert.equal(records.find(row => row.kind === 'core.learning.output').data.proposals.length, 300);
  assert.equal(records.find(row => row.kind === 'core.learning.output').data.material, long);
  assert.ok(records.some(row => row.kind === 'core.learning.usage' && row.data.tokensUsed === 900));
  for (const kind of ['core.learning.packet', 'core.episode', 'core.episode.progress', 'core.skill.feedback', 'core.skill.outcome', 'core.skill.update', 'core.resolution', 'core.retrieval.metric']) {
    assert.ok(records.some(row => row.kind === kind && row.data.details === 'NEW_MEMORY_LOOP_DIAGNOSTIC'), kind);
  }
  assert.ok(records.some(row => row.kind === 'core.project.facts' && row.data.projectId === parent.projectId));
  assert.ok(records.some(row => row.kind === 'core.retrieval.settings' && row.data.projectId === parent.projectId));
  assert.doesNotMatch(JSON.stringify(records), /FOREIGN_PROJECT_PROJECTION/);
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === long));
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'COMPACTOR_REVIEW_OUTPUT'));
  assert.ok(rows(files['session/events.jsonl']).some(row => row.type === 'custom.future.event' && row.data.customDiagnostic === long));
  assert.ok(rows(files['memory/knowledge-index.jsonl']).some(row => row.body === long));
  assert.ok(Object.keys(files).some(name => name.includes('execution-files/artifacts/evidence.bin')));
  assert.ok(Object.entries(files).some(([name, bytes]) => name.startsWith('library/skills/') && name.endsWith('/SKILL.md') && bytes.toString().includes('FULL_METHOD_INSTRUCTIONS')));
  assert.ok(Object.entries(files).some(([name, bytes]) => name.startsWith('library/skills/') && name.endsWith('/assets/diagram.png') && bytes.equals(Buffer.from([137, 80, 78, 71, 0, 255, 200]))));
  assert.ok(files['GUIDE_TO_BZZY_DEBUGGER.txt'].toString().includes('DEBUG LEARNING AND SKILL PUBLICATION'));
  assert.ok(!Buffer.concat(Object.values(files)).toString().includes('UNRELATED_RAW_CHAT'));
  assert.equal(fs.existsSync(path.join(parent.cwd, 'SHOULD_NEVER_EXECUTE')), false);
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('full streams scrub split credentials, private envelopes, HAR headers, auth files and escaping links', async () => {
  const synthetic = 'synthetic_full_debug_binding_1234567890'; process.env.FULL_DEBUG_TOKEN = synthetic;
  appendEvent(parent.id, 'text', { text: 'SAFE_PREFIX ' + synthetic.slice(0, 15) }); appendEvent(parent.id, 'text', { text: synthetic.slice(15) + ' SAFE_SUFFIX' });
  appendEvent(parent.id, 'backend', { method: 'turn/completed', params: { turn: { id: 't', status: 'completed', items: [{ type: 'reasoning', text: 'PRIVATE_REASONING_VALUE' }] } } });
  appendEvent(parent.id, 'backend', { method: 'item/completed', params: { item: { type: 'commandExecution', command: 'cat ~/.aws/credentials', aggregatedOutput: 'BARE_AUTH_FILE_OUTPUT' } } });
  putRecord('core.binding', 'owner', { sessionId: parent.id, token: 'OWNER_BINDING_PRIVATE' });
  // The project root is never read. Captured .bzzy files keep every privacy check.
  const external = path.join(directory, 'outside.txt'); fs.writeFileSync(external, 'ESCAPING_LINK_VALUE');
  for (const base of [parent.cwd, path.join(parent.cwd, '.bzzy')]) {
    fs.writeFileSync(path.join(base, '.env'), 'PRIVATE_ENV_VALUE');
    fs.writeFileSync(path.join(base, 'relay credentials'), 'PRIVATE_RELAY_BINDING_FIXTURE');
    fs.writeFileSync(path.join(base, 'credentials.json'), '{"secret":"PRIVATE_AUTH_STORE"}');
    fs.writeFileSync(path.join(base, 'capture.har'), JSON.stringify({ headers: [{ name: 'Cookie', value: 'PRIVATE_HAR_COOKIE' }] }));
    fs.writeFileSync(path.join(base, 'packet.bin'), Buffer.concat([Buffer.from([255, 0]), Buffer.from('Cookie: sid=PRIVATE_BINARY_COOKIE')]));
    fs.symlinkSync(external, path.join(base, 'escape'));
  }
  const files = contents((await exportFullSessionDebug(parent.id)).outputPath), text = Buffer.concat(Object.values(files)).toString();
  for (const value of [synthetic, synthetic.slice(0, 15), synthetic.slice(15), 'PRIVATE_REASONING_VALUE', 'BARE_AUTH_FILE_OUTPUT', 'OWNER_BINDING_PRIVATE', 'PRIVATE_ENV_VALUE', 'PRIVATE_RELAY_BINDING_FIXTURE', 'PRIVATE_AUTH_STORE', 'PRIVATE_HAR_COOKIE', 'PRIVATE_BINARY_COOKIE', 'ESCAPING_LINK_VALUE']) assert.ok(!text.includes(value), value);
  const messages = rows(files['session/messages.jsonl']); assert.ok(messages.some(row => row.text.includes('SAFE_PREFIX') && row.text.includes('SAFE_SUFFIX') && row.text.includes('[redacted]')));
  const manifest = JSON.parse(files['manifest.json']);
  for (const [name, reason] of [['.env', 'private_opaque_or_generated_path'], ['relay credentials', 'private_opaque_or_generated_path'], ['credentials.json', 'private_opaque_or_generated_path'],
    ['packet.bin', 'credential_in_binary'], ['escape', 'link_or_special_file']]) {
    assert.ok(manifest.exclusions.some(row => row.path === `workspace/.bzzy/${name}` && row.reason === reason), name);
  }
  assert.ok(JSON.parse(files['workspace/.bzzy/capture.har']).headers[0].value !== 'PRIVATE_HAR_COOKIE');
  assert.ok(!Object.keys(files).some(name => name.startsWith('workspace/') && !name.startsWith('workspace/.bzzy/')));
});

test('full ZIP never lists or reads project files or workspace copies, keeping chat, memory, evidence and skills', async t => {
  // A HUNTR-style program: bulk recon output in the project and copies of it in
  // snapshot, worker, external peer and imported-bundle workspaces.
  const recon = path.join(parent.cwd, 'recon', 'executions', 'cycle-1'); fs.mkdirSync(recon, { recursive: true });
  fs.writeFileSync(path.join(recon, 'waymore.urls.txt'), 'https://target.example/RECON_URL_NOT_DIAGNOSTIC\n'.repeat(20000));
  const snapshot = path.join(process.env.BZZY_HOME, 'snapshots', 'snapshot-copy'), worker = path.join(process.env.BZZY_HOME, 'workers', 'worker-copy');
  const external = path.join(directory, 'external-peer'), imported = path.join(parent.cwd, '.bzzy', 'imports', 'bundle', 'private');
  for (const copy of [snapshot, worker, external, path.join(imported, 'snapshots', 'old')]) {
    fs.mkdirSync(path.join(copy, 'recon'), { recursive: true }); fs.writeFileSync(path.join(copy, 'recon', 'urls.txt'), 'WORKSPACE_COPY_NOT_DIAGNOSTIC');
  }
  fs.mkdirSync(path.join(imported, 'artifacts', 'old'), { recursive: true }); fs.writeFileSync(path.join(imported, 'artifacts', 'old', 'proof.txt'), 'IMPORTED_EVIDENCE_RETAINED');
  putRecord('snapshot', 'snapshot-copy', { id: 'snapshot-copy', sessionId: parent.id, directory: snapshot, manifest: { 'recon/urls.txt': { size: 29, sha256: 'a'.repeat(64) } } });
  const executor = createSession(getProvider('deepseek'), worker, 'offline-worker'); executor.parentSessionId = parent.id; executor.role = 'executor'; saveSession(executor);
  putRecord('assignment', 'assignment-copy', { id: 'assignment-copy', sessionId: parent.id, workerSessionId: executor.id, workspace: worker });
  const peer = createSession(getProvider('deepseek'), external, 'offline-peer'); peer.parentSessionId = parent.id; peer.role = 'peer'; saveSession(peer);
  appendEvent(parent.id, 'message.user', { text: 'RUN_RECON_AND_TEST' }); appendEvent(parent.id, 'text', { text: 'RECON_CHAT_RETAINED' });
  appendEvent(executor.id, 'text', { text: 'WORKER_CHAT_RETAINED' });
  putRecord('core.session.memory.node', 'recon-node', { sessionId: parent.id, summary: 'MEMORY_RETAINED' });
  fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'NOTES.md'), 'NOTES_RETAINED');
  const evidence = path.join(process.env.BZZY_HOME, 'artifacts', parent.id, 'evidence.txt'); fs.mkdirSync(path.dirname(evidence), { recursive: true });
  fs.writeFileSync(evidence, 'EVIDENCE_RETAINED'); putRecord('artifact', 'evidence-copy', { id: 'evidence-copy', sessionId: parent.id, path: evidence, sha256: digest('EVIDENCE_RETAINED') });
  const skill = createSkill({ name: 'recon-method', description: 'Inspect supplied recon.', instructions: 'SKILL_RETAINED' }, { scope: 'global' });
  setSkillEnabled(skill.name, true, skill.revision, { scope: 'global' });
  const forbidden = [path.join(parent.cwd, 'recon'), snapshot, worker, external, path.join(imported, 'snapshots')], touched = [];
  for (const method of ['readdirSync', 'opendirSync', 'openSync', 'readFileSync', 'createReadStream', 'copyFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function (file, ...args) {
      if (typeof file === 'string' && forbidden.some(root => file === root || file.startsWith(root + path.sep))) touched.push(`${method} ${path.relative(directory, file)}`);
      return original.call(this, file, ...args);
    });
  }
  const before = state(), result = await exportFullSessionDebug(parent.id); t.mock.restoreAll();
  assert.deepEqual(touched, [], 'Project trees and workspace copies are never listed, opened or read.');
  assert.deepEqual(state(), before); assert.equal(result.contextLimited, false);
  const files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']), names = Object.keys(files);
  assert.ok(!names.some(name => name.startsWith('workspace/') && !name.startsWith('workspace/.bzzy/')));
  assert.ok(!names.some(name => /^(?:execution-files\/(?:snapshots|workers|besties|parallel)|workers)\//.test(name) || name.includes('/private/snapshots/')));
  const text = Buffer.concat(Object.values(files)).toString();
  for (const value of ['RECON_URL_NOT_DIAGNOSTIC', 'WORKSPACE_COPY_NOT_DIAGNOSTIC']) assert.ok(!text.includes(value), value);
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'RECON_CHAT_RETAINED'));
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'WORKER_CHAT_RETAINED'));
  assert.ok(rows(files['session/events.jsonl']).some(row => row.type === 'message.user' && row.data.text === 'RUN_RECON_AND_TEST'));
  const records = rows(files['session/records.jsonl']);
  assert.ok(records.some(row => row.kind === 'core.session.memory.node' && row.data.summary === 'MEMORY_RETAINED'));
  assert.ok(records.some(row => row.kind === 'snapshot' && row.data.manifest['recon/urls.txt']), 'Snapshot file manifests remain in saved records.');
  assert.equal(files['workspace/.bzzy/NOTES.md'].toString(), 'NOTES_RETAINED');
  assert.ok(Object.entries(files).some(([name, data]) => name.startsWith('execution-files/artifacts/') && data.toString() === 'EVIDENCE_RETAINED'));
  assert.equal(files['workspace/.bzzy/imports/bundle/private/artifacts/old/proof.txt'].toString(), 'IMPORTED_EVIDENCE_RETAINED');
  assert.ok(Object.entries(files).some(([name, data]) => name.startsWith('library/skills/') && name.endsWith('/SKILL.md') && data.toString().includes('SKILL_RETAINED')));
  assert.ok(manifest.sessionIds.includes(executor.id) && manifest.sessionIds.includes(peer.id), 'Worker and peer chats remain in scope.');
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace' && row.reason === 'project_files_not_captured' && row.subtree));
  assert.equal(manifest.exclusions.find(row => row.path === 'execution-files' && row.reason === 'workspace_copies_not_captured')?.references, 3);
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace/.bzzy/imports/bundle/private/snapshots' && row.reason === 'workspace_copies_not_captured' && row.subtree));
});

test('full ZIP default collisions are numbered and explicit destinations/symlinks are never overwritten', async () => {
  const current = path.join(directory, 'current'); fs.mkdirSync(current); const at = new Date(2026, 9, 26);
  const first = await exportFullSessionDebug(parent.id, { cwd: current, at }), original = fs.readFileSync(first.outputPath);
  const second = await exportFullSessionDebug(parent.id, { cwd: current, at }); assert.match(second.outputPath, /_26102026_2\.zip$/);
  await assert.rejects(exportFullSessionDebug(parent.id, { cwd: current, output: path.basename(first.outputPath) }), /already exists/);
  fs.symlinkSync(first.outputPath, path.join(current, 'link.zip')); await assert.rejects(exportFullSessionDebug(parent.id, { cwd: current, output: 'link.zip' }), /already exists/);
  assert.deepEqual(fs.readFileSync(first.outputPath), original);
  await assert.rejects(exportFullSessionDebug(parent.id, { cwd: current, output: 'bad.md' }), /\.zip/);
});

test('valid multibyte aliases keep export filenames within filesystem byte limits', async () => {
  parent.alias = '名'.repeat(80); saveSession(parent);
  const before = state(), regular = exportSessionDebug(parent.id), full = await exportFullSessionDebug(parent.id);
  for (const result of [regular, full]) {
    assert.ok(Buffer.byteLength(path.basename(result.outputPath)) <= 255);
    assert.ok(fs.statSync(result.outputPath).isFile());
  }
  assert.deepEqual(state(), before);
});

test('bounded capture lists oversized .bzzy files as omissions while complete history remains exportable', async () => {
  const large = path.join(parent.cwd, '.bzzy', 'large.bin'); fs.closeSync(fs.openSync(large, 'wx')); fs.truncateSync(large, 65 * 1024 * 1024);
  fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'small.txt'), 'SMALL_INPUT_RETAINED');
  appendEvent(parent.id, 'text', { text: 'COMPLETE_SAVED_HISTORY' }); const before = state();
  const result = await exportFullSessionDebug(parent.id, { captureMode: 'bounded' }), files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.complete, true);
  assert.equal(files['workspace/.bzzy/large.bin'], undefined);
  assert.equal(files['workspace/.bzzy/small.txt'].toString(), 'SMALL_INPUT_RETAINED');
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'COMPLETE_SAVED_HISTORY'));
  assert.deepEqual(manifest.exclusions.find(row => row.path === 'workspace/.bzzy/large.bin'),
    { path: 'workspace/.bzzy/large.bin', reason: 'source_file_size_limit', sourceBytes: 65 * 1024 * 1024, limitBytes: 64 * 1024 * 1024 });
  assert.equal(fs.statSync(large).size, 65 * 1024 * 1024); assert.deepEqual(state(), before);
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
  assert.deepEqual(fs.readFileSync(fileURLToPath(new URL('../../GUIDE_TO_BZZY_DEBUGGER.txt', import.meta.url))), fs.readFileSync(fileURLToPath(new URL('../docs/GUIDE_TO_BZZY_DEBUGGER.txt', import.meta.url))));
});

test('complete capture includes individual .bzzy binary, text and JSONL values over 64 MiB without clipping', async () => {
  const notes = path.join(parent.cwd, '.bzzy');
  const binary = path.join(notes, 'large.bin'), text = path.join(notes, 'large.txt'), ledger = path.join(notes, 'large.jsonl');
  fs.closeSync(fs.openSync(binary, 'wx')); fs.truncateSync(binary, 65 * 1024 ** 2);
  const block = Buffer.alloc(1024 ** 2, 120);
  for (const [file, prefix, suffix] of [
    [text, 'TEXT_START\n', '\npassword="PRIVATE_LARGE_TEXT"\nTEXT_END'],
    [ledger, '{"body":"', 'JSON_END","token":"PRIVATE_LARGE_JSON","headers":[{"value":"PRIVATE_HAR_COOKIE","name":"Cookie"}]}\n'],
  ]) {
    const fd = fs.openSync(file, 'wx');
    try { fs.writeSync(fd, prefix); for (let index = 0; index < 65; index++) fs.writeSync(fd, block); fs.writeSync(fd, suffix); }
    finally { fs.closeSync(fd); }
  }
  const before = state(), updates = [], result = await exportFullSessionDebugInWorker(parent.id, { onProgress: value => updates.push(value) });
  assert.equal(result.contextLimited, false); assert.ok(updates.some(row => row.inspectedBytes > 64 * 1024 ** 2));
  const verified = spawnSync('python3', ['-c', `import sys, json, zipfile, hashlib
with zipfile.ZipFile(sys.argv[1]) as archive:
    manifest = json.loads(archive.read('manifest.json'))
    for name in ('large.bin', 'large.txt', 'large.jsonl'):
        entry = next(row for row in manifest['inventory'] if row['path'] == 'workspace/.bzzy/' + name)
        assert entry['sourceBytes'] > 64 * 1024 ** 2 and entry['capture'] == 'disk-backed'
        digest, size, tail = hashlib.sha256(), 0, b''
        with archive.open(entry['path']) as value:
            while block := value.read(1024 * 1024):
                assert b'PRIVATE_' not in tail + block
                digest.update(block); size += len(block); tail = (tail + block)[-1024:]
        assert size == entry['bytes'] and digest.hexdigest() == entry['sha256']
        original = hashlib.sha256()
        with open(sys.argv[2] + '/' + name, 'rb') as source:
            while block := source.read(1024 * 1024): original.update(block)
        assert original.hexdigest() == entry['sourceSha256']
        if name == 'large.bin': assert size == 65 * 1024 ** 2 and not entry['redacted']
        elif name == 'large.txt': assert tail.endswith(b'TEXT_END')
        else:
            assert b'JSON_END' in tail and b'"[redacted]"' in tail
            with archive.open(entry['path']) as value: parsed = json.load(value)
            assert len(parsed['body']) == 65 * 1024 ** 2 + len('JSON_END')
            assert parsed['token'] == '[redacted]' and parsed['headers'][0]['value'] == '[redacted]'
    assert not any('.file-capture-' in name or name.startswith('.large-capture-') for name in archive.namelist())
print('verified')`, result.outputPath, notes], { encoding: 'utf8', maxBuffer: 4096 });
  assert.equal(verified.status, 0, verified.stderr); assert.match(verified.stdout, /verified/);
  assert.deepEqual(state(), before); assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('complete capture streams a ledger over 64 MiB with every record and matching provenance', async () => {
  const source = path.join(parent.cwd, '.bzzy', 'large-ledger.jsonl');
  const row = Buffer.from(JSON.stringify({ note: 'z'.repeat(256 * 1024), token: 'PRIVATE_LEDGER_TOKEN', type: 'note' }) + '\n');
  const fd = fs.openSync(source, 'wx');
  try { for (let index = 0; index < 260; index++) fs.writeSync(fd, row); } finally { fs.closeSync(fd); }
  assert.ok(fs.statSync(source).size > 64 * 1024 ** 2);
  const before = state(), result = await exportFullSessionDebugInWorker(parent.id);
  assert.equal(result.captureMode, 'complete'); assert.equal(result.contextLimited, false);
  assert.equal(result.contextCapture.limitBytes, null); assert.ok(result.uncompressedBytes > 64 * 1024 ** 2);
  const verified = spawnSync('python3', ['-c', `import sys, json, zipfile, hashlib
with zipfile.ZipFile(sys.argv[1]) as archive:
    manifest = json.loads(archive.read('manifest.json'))
    entry = next(row for row in manifest['inventory'] if row['path'] == 'workspace/.bzzy/large-ledger.jsonl')
    count, size, digest = 0, 0, hashlib.sha256()
    with archive.open(entry['path']) as ledger:
        for line in ledger:
            value = json.loads(line)
            assert value.pop('token') == '[redacted]'
            assert value == {'note': 'z' * (256 * 1024), 'type': 'note'}
            count += 1; size += len(line); digest.update(line)
    assert count == 260 and entry['bytes'] == size and entry['sha256'] == digest.hexdigest()
    digest = hashlib.sha256()
    with open(sys.argv[2], 'rb') as source:
        while block := source.read(1024 * 1024): digest.update(block)
    assert entry['sourceSha256'] == digest.hexdigest()
    assert not any(name.startswith('.manifest-') or name.startswith('.jsonl-capture-') for name in archive.namelist())
    assert sum(row.file_size for row in archive.infolist()) == int(sys.argv[3])
print('verified')`, result.outputPath, source, String(result.uncompressedBytes)], { encoding: 'utf8', maxBuffer: 4096 });
  assert.equal(verified.status, 0, verified.stderr); assert.match(verified.stdout, /verified/);
  assert.deepEqual(state(), before); assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('optional context exhaustion keeps memory history and prioritizes notes, artifacts and skills over bulk files', async t => {
  const note = 'PRIORITY_NOTE', evidence = 'PRIORITY_EVIDENCE';
  fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'NOTES.md'), note);
  const artifact = path.join(process.env.BZZY_HOME, 'artifacts', 'selected.txt'); fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, evidence);
  putRecord('artifact', 'priority', { id: 'priority', sessionId: parent.id, path: artifact, sha256: digest(evidence) });
  let skill = createSkill({ name: 'priority-method', description: 'Inspect supplied data.', instructions: 'PRIORITY_SKILL' }, { scope: 'global' });
  skill = setSkillEnabled(skill.name, true, skill.revision, { scope: 'global' });
  const bulk = path.join(parent.cwd, '.bzzy', 'aaa-bulk.txt'); fs.writeFileSync(bulk, 'x'.repeat(16384));
  const project = path.join(parent.cwd, 'aaa-project-bulk.txt'); fs.writeFileSync(project, 'y'.repeat(16384));
  appendEvent(parent.id, 'text', { text: 'COMPLETE_HISTORY_BEFORE_CONTEXT_LIMIT' });
  putRecord('core.session.memory.node', 'preserved-node', { sessionId: parent.id, summary: 'COMPLETE_MEMORY_BEFORE_CONTEXT_LIMIT' });
  const opened = [], open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => { opened.push(String(file)); return open(file, ...args); });
  const before = state(), result = await exportFullSessionDebug(parent.id, { maxContextBytes: 4096 });
  const files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(result.contextLimited, true); assert.equal(manifest.contextLimited, true); assert.equal(manifest.complete, true);
  assert.equal(result.contextCapture.limitBytes, 4096); assert.ok(result.contextCapture.capturedBytes <= 4096);
  assert.equal(files['workspace/.bzzy/NOTES.md'].toString(), note);
  assert.equal(files['execution-files/artifacts/selected.txt'].toString(), evidence);
  assert.ok(Object.entries(files).some(([name, data]) => name.startsWith('library/skills/') && name.endsWith('/SKILL.md') && data.toString().includes('PRIORITY_SKILL')));
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'COMPLETE_HISTORY_BEFORE_CONTEXT_LIMIT'));
  assert.ok(rows(files['session/records.jsonl']).some(row => row.kind === 'core.session.memory.node' && row.data.summary === 'COMPLETE_MEMORY_BEFORE_CONTEXT_LIMIT'));
  assert.equal(files['workspace/.bzzy/aaa-bulk.txt'], undefined); assert.ok(!opened.includes(bulk), 'Over-budget source is skipped before opening its payload.');
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace/.bzzy/aaa-bulk.txt' && row.reason === 'context_byte_budget' && row.sourceBytes === 16384));
  assert.ok(!opened.includes(project), 'Project files are outside the capture scope.');
  assert.ok(!manifest.exclusions.some(row => row.path === 'workspace/aaa-project-bulk.txt'), 'Project files are never enumerated.');
  assert.deepEqual(state(), before); assert.equal(fs.readFileSync(bulk).length, 16384);
});

test('redaction/formatting expansion is checked after transformation without failing the archive', async t => {
  const source = JSON.stringify(Array(1000).fill(0)), filename = path.join(parent.cwd, '.bzzy', 'expands.json'); fs.writeFileSync(filename, source);
  let opened = false; const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => { if (file === filename) opened = true; return open(file, ...args); });
  const result = await exportFullSessionDebug(parent.id, { maxContextBytes: 4096 }), files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(opened, true); assert.equal(result.contextLimited, true); assert.equal(files['workspace/.bzzy/expands.json'], undefined);
  const omitted = manifest.exclusions.find(row => row.path === 'workspace/.bzzy/expands.json');
  assert.equal(omitted.reason, 'context_byte_budget'); assert.equal(omitted.sourceBytes, Buffer.byteLength(source));
  assert.ok(omitted.exportedBytes > 4096); assert.ok(files['session/records.jsonl']);
});

test('worker forwards an empty optional budget while retaining complete scoped diagnostics and subtree omissions', async () => {
  fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'unvisited.txt'), 'OPTIONAL_SOURCE');
  appendEvent(parent.id, 'text', { text: 'MANDATORY_HISTORY' });
  const result = await exportFullSessionDebugInWorker(parent.id, { maxContextBytes: 0 }), files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(result.contextLimited, true); assert.equal(result.contextCapture.capturedBytes, 0);
  assert.equal(result.contextCapture.omittedPathsComplete, false); assert.ok(result.contextCapture.omittedSubtrees > 0);
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace/.bzzy' && row.subtree && row.remainingDescendantsOnly));
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'MANDATORY_HISTORY'));
  assert.equal(files['workspace/.bzzy/unvisited.txt'], undefined); assert.ok(files['GUIDE_TO_BZZY_DEBUGGER.txt']);
});

test('bounded capture preserves manifest headroom and omission coverage for many empty files', async () => {
  const bulk = path.join(parent.cwd, '.bzzy', 'bulk'); fs.mkdirSync(bulk);
  for (let index = 0; index < 5000; index++) fs.writeFileSync(path.join(bulk, `${String(index).padStart(5, '0')}-${'a'.repeat(200)}.txt`), '');
  appendEvent(parent.id, 'text', { text: 'HISTORY_WITH_MANY_EMPTY_CONTEXT_FILES' });
  const result = await exportFullSessionDebug(parent.id, { captureMode: 'bounded' }), files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(result.contextLimited, true); assert.equal(result.contextCapture.metadataBytes, result.contextCapture.metadataLimitBytes);
  assert.equal(result.contextCapture.omittedPathsComplete, false);
  assert.ok(manifest.exclusions.some(row => row.path === 'optional-context' && row.reason === 'context_manifest_budget' && row.subtree));
  assert.ok(Object.keys(files).filter(name => name.startsWith('workspace/.bzzy/bulk/')).length < 5000);
  assert.ok(rows(files['session/messages.jsonl']).some(row => row.text === 'HISTORY_WITH_MANY_EMPTY_CONTEXT_FILES'));
  assert.ok(Buffer.byteLength(files['manifest.json']) < result.contextCapture.manifestReserveBytes);
});

test('complete capture keeps a large inventory without the bounded metadata ceiling', async () => {
  const bulk = path.join(parent.cwd, '.bzzy', 'bulk'); fs.mkdirSync(bulk);
  for (let index = 0; index < 5000; index++) fs.writeFileSync(path.join(bulk, `${String(index).padStart(5, '0')}-${'a'.repeat(200)}.txt`), '');
  const result = await exportFullSessionDebug(parent.id), files = contents(result.outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.equal(result.contextLimited, false); assert.equal(result.contextCapture.metadataLimitBytes, null);
  assert.ok(result.contextCapture.metadataBytes > 4 * 1024 ** 2);
  assert.equal(Object.keys(files).filter(name => name.startsWith('workspace/.bzzy/bulk/')).length, 5000);
  assert.equal(manifest.inventory.filter(row => row.path.startsWith('workspace/.bzzy/bulk/')).length, 5000);
  assert.ok(!manifest.exclusions.some(row => /budget|headroom/.test(row.reason)));
  assert.ok(!Object.keys(files).some(name => name.startsWith('.manifest-')));
});

test('future events and incomplete records retain their valid JSON payloads without crashing or mutating history', async () => {
  for (const data of [null, false, 17, 'visible diagnostic', ['first', 'second']]) appendEvent(parent.id, 'custom.future.event', data);
  appendEvent(parent.id, 'backend', null); appendEvent(parent.id, 'text', null);
  putRecord('checkpoint', parent.id, null); putRecord('future.private.kind', 'irrelevant', null);
  const before = state(), files = contents((await exportFullSessionDebug(parent.id)).outputPath);
  assert.deepEqual(rows(files['session/events.jsonl']).filter(row => row.type === 'custom.future.event').map(row => row.data),
    [null, false, 17, 'visible diagnostic', ['first', 'second']]);
  assert.ok(rows(files['session/events.jsonl']).some(row => row.type === 'backend' && row.data === null));
  assert.ok(rows(files['session/records.jsonl']).some(row => row.kind === 'checkpoint' && row.id === parent.id && row.data === null));
  assert.deepEqual(state(), before);
});

test('unreadable and disappearing optional directories are omitted without inventing their contents', async t => {
  const blocked = path.join(parent.cwd, '.bzzy', 'unreadable'), vanished = path.join(parent.cwd, '.bzzy', 'vanished');
  fs.mkdirSync(blocked); fs.mkdirSync(vanished); fs.writeFileSync(path.join(blocked, 'hidden.txt'), 'UNREAD_CAPTURE');
  const readdir = fs.readdirSync, realpath = fs.realpathSync;
  t.mock.method(fs, 'readdirSync', (file, ...args) => {
    if (file === blocked) throw Object.assign(new Error('private source detail'), { code: 'EACCES' });
    return readdir(file, ...args);
  });
  t.mock.method(fs, 'realpathSync', (file, ...args) => {
    if (file === vanished) throw Object.assign(new Error('private vanished detail'), { code: 'ENOENT' });
    return realpath(file, ...args);
  });
  const files = contents((await exportFullSessionDebug(parent.id)).outputPath), manifest = JSON.parse(files['manifest.json']);
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace/.bzzy/unreadable' && row.reason === 'unreadable_source'));
  assert.ok(manifest.exclusions.some(row => row.path === 'workspace/.bzzy/vanished' && row.reason === 'missing_source'));
  assert.doesNotMatch(Buffer.concat(Object.values(files)).toString(), /UNREAD_CAPTURE|private source detail|private vanished detail/);
});

test('mandatory history size limits publish no clipped ZIP and retain the saved original message', async () => {
  appendEvent(parent.id, 'text', { text: 'x'.repeat(64 * 1024 * 1024 + 1) });
  await assert.rejects(exportFullSessionDebug(parent.id), error => error.code === 'SESSION_DEBUG_SIZE' && error.exportPhase === 'history');
  assert.ok(!fs.readdirSync(parent.cwd).some(name => name.endsWith('.zip')));
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
  assert.ok(database().prepare("SELECT length(data) AS bytes FROM events WHERE session_id=? AND type='text'").get(parent.id).bytes > 64 * 1024 * 1024);
});

test('staging disk failures remain fatal during optional capture and manifest writing without exposing private details', async t => {
  fs.writeFileSync(path.join(parent.cwd, '.bzzy', 'small.txt'), 'saved source'); const before = state();
  for (const [suffix, phase] of [[path.join('workspace', '.bzzy', 'small.txt'), 'workspace'], ['manifest.json', 'manifest']]) {
    const write = fs.writeFileSync, open = fs.openSync;
    t.mock.method(fs, 'writeFileSync', (file, ...args) => {
      if (String(file).endsWith(path.sep + suffix)) throw Object.assign(new Error('private-token=DO_NOT_DISPLAY'), { code: 'ENOSPC' });
      return write(file, ...args);
    });
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (suffix === 'manifest.json' && String(file).endsWith(path.sep + suffix)) throw Object.assign(new Error('private-token=DO_NOT_DISPLAY'), { code: 'ENOSPC' });
      return open(file, ...args);
    });
    await assert.rejects(exportFullSessionDebug(parent.id), error => error.code === 'SESSION_DEBUG_SPACE' && error.exportPhase === phase && !error.message.includes('DO_NOT_DISPLAY'));
    t.mock.restoreAll();
    assert.ok(!fs.readdirSync(parent.cwd).some(name => name.endsWith('.zip')));
    assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
    assert.deepEqual(state(), before);
  }
});

test('missing Python is distinguished from output permissions without exposing subprocess details', async () => {
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = path.join(directory, 'missing-tools');
    await assert.rejects(exportFullSessionDebug(parent.id), error => error.code === 'SESSION_DEBUG_PYTHON' && error.exportPhase === 'packaging');
  } finally { process.env.PATH = previousPath; }
  assert.ok(!fs.readdirSync(parent.cwd).some(name => name.endsWith('.zip')));
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('ZIP destination failures retain a safe phase and cause without publishing subprocess stderr', async () => {
  await assert.rejects(exportFullSessionDebug(parent.id, { output: 'private-token=DO_NOT_SHOW/debug.zip' }),
    error => error.code === 'SESSION_DEBUG_MISSING' && error.exportPhase === 'packaging' && !error.message.includes('DO_NOT_SHOW'));
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('a stream flush failure closes its descriptor and removes private incomplete staging', async t => {
  const open = fs.openSync, flush = fs.fsyncSync, close = fs.closeSync; let target, closed = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const descriptor = open(file, ...args);
    if (String(file).endsWith(path.join('session', 'records.jsonl'))) target = descriptor;
    return descriptor;
  });
  t.mock.method(fs, 'fsyncSync', descriptor => {
    if (descriptor === target) throw Object.assign(new Error('private flush detail'), { code: 'ENOSPC' });
    return flush(descriptor);
  });
  t.mock.method(fs, 'closeSync', descriptor => { if (descriptor === target) closed = true; return close(descriptor); });
  await assert.rejects(exportFullSessionDebug(parent.id), error => error.code === 'SESSION_DEBUG_SPACE' && error.exportPhase === 'history');
  assert.equal(closed, true);
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});

test('a later stream-open failure closes the stream already opened for the history capture', async t => {
  const open = fs.openSync, close = fs.closeSync; let target, closed = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (String(file).endsWith(path.join('session', 'messages.jsonl'))) throw Object.assign(new Error('private open detail'), { code: 'EMFILE' });
    const descriptor = open(file, ...args);
    if (String(file).endsWith(path.join('session', 'events.jsonl'))) target = descriptor;
    return descriptor;
  });
  t.mock.method(fs, 'closeSync', descriptor => { if (descriptor === target) closed = true; return close(descriptor); });
  await assert.rejects(exportFullSessionDebug(parent.id), error => error.code === 'SESSION_DEBUG_OPEN_FILES' && error.exportPhase === 'history');
  assert.equal(closed, true);
  assert.deepEqual(fs.readdirSync(path.join(process.env.BZZY_HOME, 'debug-exports')), []);
});
