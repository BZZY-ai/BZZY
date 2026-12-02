import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { DebugObservations } from './debug-observations.js';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { transaction, getRecord, digest, now } from './database.js';
import { home, privateDir } from './files.js';
import { sessionMetricsFamily } from './session-metrics.js';
import { exportSessionDebug, sessionDebugFilename, diagnosticPrivateOperation } from './session-debug.js';
import { diagnosticRedactor } from './diagnostic-redaction.js';
import { sharedSecrets, assertShareText } from './share-bundle-policy.js';
import { privateWorkspacePath } from './private-paths.js';
import { skillVersionForDiagnostics } from './skills.js';
import { debugExportFailure, wrapDebugExportFailure } from './debug-export-errors.js';
import { createDebugContextBudget } from './debug-export-budget.js';
import { createDebugManifestLog } from './debug-export-manifest.js';
import { captureDebugJsonl } from './debug-jsonl-capture.js';
import { captureDebugFile } from './debug-file-capture.js';

const within = (root, value) => value === root || value.startsWith(root + path.sep);
const fileLimit = 64 * 1024 * 1024;
// Core's workspace-copy stores. An imported project bundle keeps the source
// host's copies under .bzzy/imports/<bundle>/private/<store>; they stay out too.
const workspaceCopyStores = new Set(['snapshots', 'workers', 'besties', 'parallel']);
const kinds = new Set(['session', 'goal-history', 'goal-event', 'checkpoint', 'issue', 'memory', 'activity', 'artifact', 'artifact-read', 'artifact-import',
  'snapshot', 'run', 'execution', 'operation', 'acceptance', 'assessment', 'assignment', 'round', 'worker-report', 'review', 'recovery', 'coordination-history',
  'parallel', 'parallel-result', 'besties', 'besties-result', 'conversation-debate', 'peer-message', 'peer-review', 'peer-cursor', 'question', 'control',
  'assignment-control', 'assignment-context', 'assignment-context-answer', 'assignment-apply', 'subagent-invocation', 'native-compaction', 'core.usage', 'core.mission.context',
  'core.task-state.detail-read']);
const kindPrefix = /^core\.(?:session\.(?:memory|compactor)|learning|episode|resolution|project\.facts|retrieval|memory\.revision|issue\.revision|checkpoint\.(?:revision|scope|request)|conversation\.(?:source|pending)|history\.maintenance|task-state\.read|knowledge\.cursor|workflow\.(?:binding|goal-binding|work-unit|consultation)|skill\.(?:candidate|history|deleted|archived|usage|feedback|outcome|update|evolution|curation))(?:\.|$)/;
const settings = new Set(['core.learning.settings', 'core.session.compactor.settings', 'core.background-model', 'core.skill.evolution.settings']);
const relation = /^(?:sessionId|parentSessionId|sourceSessionId|rootSessionId|workerSessionId|reviewSessionId|documentSourceSessionId|learningSourceSessionId|jobId|learningJobId|documentTaskId|assignmentId|goalId|sourceGoalId|missionContextId|nodeId|candidateId|evaluationId|reservationId|skillId)$/;
const projectKinds = /^(?:memory|issue|checkpoint|core\.(?:memory|issue|checkpoint|knowledge|project\.facts|retrieval\.settings|resolution|skill\.candidate))/;
const safeKind = kind => kinds.has(kind) || /^debate(?:-|$)/.test(kind) || kindPrefix.test(kind) || settings.has(kind);
const progressPhases = new Set(['session', 'destination', 'staging', 'overview', 'history', 'workspace', 'resources', 'manifest', 'packaging', 'complete']);
const progressFields = ['records', 'events', 'files', 'bytes', 'exclusions', 'packagedFiles', 'packagedBytes', 'inspectedBytes'];
function progressReporter(onProgress) {
  const started = Date.now(), counts = Object.fromEntries(progressFields.map(key => [key, 0]));
  let phase = 'session', lastSent = 0;
  const emit = force => {
    const clock = Date.now(); if (!force && clock - lastSent < 250) return;
    lastSent = clock;
    try { onProgress?.({ phase, elapsedMs: Math.max(0, clock - started), ...counts }); } catch { /* Display must never fail or replay capture. */ }
  };
  emit(true);
  return { get phase() { return phase; }, set phase(value) { if (progressPhases.has(value)) { phase = value; emit(true); } },
    update(values = {}, force = false) {
      for (const key of progressFields) if (Number.isSafeInteger(values[key]) && values[key] >= 0) counts[key] = values[key];
      emit(force);
    } };
}
const references = (value, found = []) => {
  if (!value || typeof value !== 'object') return found;
  for (const [key, child] of Object.entries(value)) {
    if (relation.test(key) && typeof child === 'string') found.push(child);
    else if (child && typeof child === 'object') references(child, found);
  }
  return found;
};

function readFile(file) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error('unsafe_file');
    if (before.size > BigInt(fileLimit)) throw new Error('file_limit');
    const data = fs.readFileSync(descriptor), after = fs.fstatSync(descriptor, { bigint: true });
    if (BigInt(data.length) !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw new Error('changed_during_capture');
    return data;
  } finally { fs.closeSync(descriptor); }
}

function zip(source, destination, progress) {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-I', fileURLToPath(new URL('./debug-archive.py', import.meta.url))], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', error = '', result, malformed = false;
    child.stdout.on('data', data => {
      output += data;
      let newline;
      while ((newline = output.indexOf('\n')) >= 0) {
        const line = output.slice(0, newline); output = output.slice(newline + 1);
        if (line.length > 4096) { malformed = true; continue; }
        try {
          const value = JSON.parse(line);
          if (value.type === 'progress') progress.update({ packagedFiles: value.files, packagedBytes: value.bytes });
          else if (value.type === 'complete' && Number.isSafeInteger(value.bytes) && value.bytes >= 0) result = { bytes: value.bytes };
          else malformed = true;
        } catch { malformed = true; }
      }
      if (output.length > 4096) { malformed = true; output = ''; }
    }); child.stderr.on('data', data => { error = (error + data).slice(-2000); });
    child.once('error', cause => reject(debugExportFailure(cause.code === 'ENOENT' ? 'SESSION_DEBUG_PYTHON' : 'SESSION_DEBUG_PACKAGE')));
    child.stdin.on('error', () => {});
    child.once('close', code => {
      if (code) reject(debugExportFailure(/FileExistsError/.test(error) ? 'SESSION_DEBUG_EXISTS' : /ENOSPC|No space left|Disk quota exceeded/.test(error) ? 'SESSION_DEBUG_SPACE'
        : /PermissionError/.test(error) ? 'SESSION_DEBUG_ACCESS' : /FileNotFoundError/.test(error) ? 'SESSION_DEBUG_MISSING' : 'SESSION_DEBUG_PACKAGE'));
      else if (result && !malformed && !output.trim()) { progress.update({}, true); resolve(result); }
      else reject(debugExportFailure('SESSION_DEBUG_PACKAGE'));
    });
    child.stdin.end(JSON.stringify({ source, destination }));
  });
}

function eventData(type, original) {
  const data = structuredClone(original);
  if (type === 'backend' && data && typeof data === 'object') {
    if (/reasoning|thinking|analysis/i.test(data.method || '')) return { omitted: 'private-reasoning' };
    const params = data.params || {}, item = params.item;
    if (/outputDelta|agentMessage\/delta/i.test(data.method || '')) return { method: data.method, params: { itemId: params.itemId, turnId: params.turnId,
      deltaCharacters: typeof params.delta === 'string' ? params.delta.length : null, content: '[see completed tool output or conversation messages; unsafe split credential fragments are not copied]' } };
    if (item && diagnosticPrivateOperation(item.command || item.arguments)) {
      for (const field of ['aggregatedOutput', 'result', 'contentItems', 'output']) if (field in item) item[field] = '[omitted: private operation]';
    }
    if (item?.type === 'fileChange') item.changes = (item.changes || []).map(change => diagnosticPrivateOperation(change.path) ? { path: '[private path]', diff: '[omitted: private operation]' } : change);
  }
  return data;
}

// A deliberately separate owner-local diagnostic artifact, not an importable
// project backup. It captures all scoped saved records without report field
// clipping, plus BZZY's own files: project .bzzy notes/ledgers, referenced
// evidence and skill resources, with explicit omissions. Project files and
// workspace copies (recon output, source trees, worker snapshots) are never read.
export async function exportFullSessionDebug(sessionId, { cwd, output, at = new Date(), onProgress, maxContextBytes, captureMode } = {}) {
  const progress = progressReporter(onProgress);
  try { const result = await captureFullSessionDebug(sessionId, { cwd, output, at, maxContextBytes, captureMode }, progress); progress.phase = 'complete'; return result; }
  catch (error) { throw wrapDebugExportFailure(error, progress.phase); }
}

// The CLI uses this Core-owned worker so synchronous SQLite, redaction and file
// capture cannot freeze its event loop. The inline API remains available to
// trusted local callers and fault-injection tests; both use the same capture.
export function exportFullSessionDebugInWorker(sessionId, { cwd, output, at = new Date(), onProgress, maxContextBytes, captureMode } = {}) {
  return new Promise((resolve, reject) => {
    let worker, result, failure, phase = 'session';
    try {
      worker = new Worker(new URL('./session-full-debug-worker.js', import.meta.url), {
        workerData: { sessionId, options: { cwd, output, at, maxContextBytes, captureMode } }, execArgv: [], stdout: true, stderr: true });
    } catch (error) { reject(wrapDebugExportFailure(error, phase)); return; }
    // Never forward module warnings or raw worker exceptions to the terminal.
    worker.stdout.resume(); worker.stderr.resume();
    worker.on('message', message => {
      if (message?.type === 'progress' && progressPhases.has(message.value?.phase)) {
        phase = message.value.phase;
        const value = { phase, elapsedMs: Number.isSafeInteger(message.value.elapsedMs) && message.value.elapsedMs >= 0 ? message.value.elapsedMs : 0 };
        for (const key of progressFields) if (Number.isSafeInteger(message.value[key]) && message.value[key] >= 0) value[key] = message.value[key];
        try { onProgress?.(value); } catch { /* Progress cannot change the archive result. */ }
      } else if (message?.type === 'result') result = message.value;
      else if (message?.type === 'error') failure = wrapDebugExportFailure(message.value, message.value?.exportPhase || phase);
    });
    worker.once('error', error => { failure = wrapDebugExportFailure(error, phase); });
    worker.once('exit', code => {
      if (failure) reject(failure);
      else if (code !== 0 || !result) reject(wrapDebugExportFailure(debugExportFailure('SESSION_DEBUG_FAILED'), phase));
      else resolve(result);
    });
  });
}

async function captureFullSessionDebug(sessionId, { cwd, output, at, maxContextBytes, captureMode }, progress) {
  let contextBudget;
  try { contextBudget = createDebugContextBudget({ captureMode, limitBytes: maxContextBytes }); }
  catch { throw debugExportFailure('SESSION_DEBUG_CAPTURE_MODE'); }
  captureMode = contextBudget.captureMode;
  const root = getRecord('session', sessionId);
  if (!root || typeof root !== 'object' || Array.isArray(root) || root.parentSessionId || root.purpose && root.purpose !== 'terminal' || getRecord('session-deletion', sessionId)) throw debugExportFailure('SESSION_DEBUG_SESSION');
  if (output !== undefined && (typeof output !== 'string' || !/\.zip$/i.test(output))) throw debugExportFailure('SESSION_DEBUG_OUTPUT');
  progress.phase = 'destination';
  const destinationRoot = fs.realpathSync(cwd || root.cwd), defaultName = sessionDebugFilename(root.alias || root.id.slice(0, 8), at).replace('_debug_', '_full_debug_').replace(/\.md$/, '.zip');
  progress.phase = 'staging';
  const stageRoot = path.join(home(), 'debug-exports'); privateDir(stageRoot);
  if (fs.lstatSync(stageRoot).isSymbolicLink()) throw debugExportFailure('SESSION_DEBUG_STAGING');
  const secrets = sharedSecrets(), projectRoot = root.projectRoot || root.cwd;
  const { scrub, stats } = diagnosticRedactor({ roots: [projectRoot, root.cwd, home()], secrets, maxString: Infinity, maxItems: Infinity, maxDepth: Infinity, maxFields: Infinity });
  const stage = fs.mkdtempSync(path.join(stageRoot, '.full-')); fs.chmodSync(stage, 0o700);
  const manifestLog = createDebugManifestLog(stage);
  const manifest = { format: 'bzzy-full-session-debug', version: 1, sessionId, exportedAt: now(), captureMode,
    scope: 'Complete scoped saved records/events/messages for the selected terminal and linked workers/reviews, plus BZZY memory, project .bzzy notes/ledgers, referenced evidence files and skill resources'
      + (captureMode === 'bounded' ? ' within explicit capture budgets.' : ' without aggregate capture size limits.') + ' Project files outside .bzzy and workspace copies are not captured.',
    fileScope: {
      captured: ['workspace/.bzzy: project BZZY notes, memory, ledgers, goals, checkpoints, issues and evidence copies',
        'execution-files: exact evidence files referenced by saved artifact records', 'library/skills: resources of skill versions referenced by recorded loads, catalogs or discovery'],
      notCaptured: ['Project files outside .bzzy, such as recon output, source trees and tool results', 'Worker, snapshot, Parallel and Besties workspace copies'],
      note: 'Saved tool calls, outputs and file-change events remain in session/events.jsonl. Snapshot records retain file names, sizes and hashes.',
    },
    safety: 'Credentials, private authentication stores, host account bindings and private provider reasoning are excluded. This is private execution data; review before sharing.',
    capture: 'Database streams share one read-only cutoff. Files are individually checked after that cutoff; a live filesystem is not an atomic workspace snapshot.',
    transformations: ['Conversation text events reference complete scrubbed logical messages to prevent split credential leakage.',
      'Native streamed deltas retain metadata; their text is represented by completed output/messages when recorded.', 'JSON/JSONL files are structurally scrubbed. Source and exported hashes differ after redaction.',
      'Large files use checked disk snapshots and disk-backed redaction. Per-file redacted flags and hashes cover those transformations; redactedValues counts the buffered scrubber only.'] };
  let total = 0, metadataOmissionRecorded = false;
  // Flat inventory/exclusion entries have fixed fields. Include ample room for
  // indentation in the final pretty-printed manifest, without repeatedly
  // serializing the growing manifest on every file.
  const metadataCost = entry => Buffer.byteLength(JSON.stringify(scrub(entry))) + 512;
  const metadataOmission = () => {
    if (metadataOmissionRecorded) return;
    metadataOmissionRecorded = true;
    manifestLog.append('exclusions', { path: 'optional-context', reason: 'context_manifest_budget', subtree: true,
      scope: 'Remaining optional paths under workspace/.bzzy/, execution-files/ and library/skills/ are not individually listed; unvisited subtrees may not have been enumerated. Inventory entries remain captured.' });
    progress.update({ exclusions: manifestLog.count('exclusions') });
  };
  const omit = (name, reason, detail = {}, counted = false) => {
    const entry = { path: scrub(name), reason, ...detail };
    if (!contextBudget.metadata(metadataCost(entry))) {
      if (counted) contextBudget.unlisted(); else contextBudget.omit({ subtree: detail.subtree === true, unlisted: true });
      metadataOmission(); return;
    }
    manifestLog.append('exclusions', scrub(entry)); progress.update({ exclusions: manifestLog.count('exclusions') });
  };
  const omitBudget = (name, reason, detail = {}) => {
    contextBudget.omit({ subtree: detail.subtree === true });
    omit(name, reason, { ...detail, limitBytes: contextBudget.snapshot().limitBytes }, true);
  };
  const admitContext = (name, bytes, detail = {}) => {
    const reason = contextBudget.reason(bytes, total);
    if (reason) { omitBudget(name, reason, { sourceBytes: bytes, ...detail }); return false; }
    return true;
  };
  const validateArchivePath = name => {
    if (path.posix.isAbsolute(name) || name.split('/').some(part => part === '..' || !part)) throw new Error('Unsafe debug archive path.');
  };
  const write = (name, data, source = {}, optional = false) => {
    validateArchivePath(name);
    const entry = { path: name, bytes: data.length, sha256: digest(data), ...source };
    if (optional && !admitContext(name, data.length, { sourceBytes: source.sourceBytes, exportedBytes: data.length })) return false;
    if (optional && !contextBudget.metadata(metadataCost(entry))) {
      contextBudget.omit({ unlisted: true }); metadataOmission(); return false;
    }
    if (!contextBudget.withinStageLimit(total + data.length)) throw debugExportFailure('SESSION_DEBUG_SIZE');
    const file = path.join(stage, name); privateDir(path.dirname(file)); fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
    total += data.length; if (optional) contextBudget.capture(data.length);
    manifestLog.append('inventory', scrub(entry));
    progress.update({ files: manifestLog.count('inventory'), bytes: total });
  };
  const encode = value => Buffer.from(JSON.stringify(scrub(value)) + '\n');
  const captureBytes = (name, data) => {
    const sourceSha256 = digest(data), sourceBytes = data.length;
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); if (text.includes('\0')) text = undefined; } catch { /* Preserve safe binary resources as bytes. */ }
    if (text === undefined) {
      if (data.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4])) || data.subarray(0, 2).equals(Buffer.from([31, 139])) || data.subarray(0, 16).toString() === 'SQLite format 3\0') { omit(name, 'opaque_archive_or_database'); return; }
      const visible = data.toString('latin1');
      try { assertShareText(visible, secrets); } catch { omit(name, 'credential_in_binary'); return; }
      if (/\b(?:authorization|set-cookie|cookie|password|passwd|api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret)\s*[:=]|\bAKIA[A-Z0-9]{16}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/i.test(visible)) { omit(name, 'credential_in_binary'); return; }
      write(name, data, { sourceSha256, sourceBytes, encoding: 'binary' }, true); return;
    }
    let cleaned;
    if (/\.jsonl$/i.test(name)) cleaned = text.split('\n').map(line => line.trim() ? JSON.stringify(scrub(JSON.parse(line))) : '').join('\n');
    else if (/^\s*[{[]/.test(text) || /\.(?:json|har)$/i.test(name)) {
      let parsed, valid = false;
      try { parsed = JSON.parse(text); valid = true; } catch { if (/\.(?:json|har)$/i.test(name)) throw new Error('unparseable_structured_data'); }
      cleaned = valid ? JSON.stringify(scrub(parsed), null, 2) + '\n' : scrub(text);
    } else cleaned = scrub(text);
    assertShareText(cleaned, secrets);
    write(name, Buffer.from(cleaned), { sourceSha256, sourceBytes, encoding: 'utf8', redacted: cleaned !== text }, true);
  };
  const stream = name => {
    const file = path.join(stage, name); privateDir(path.dirname(file)); const fd = fs.openSync(file, 'wx', 0o600), hash = createHash('sha256'); let bytes = 0;
    return { row(value) { const data = encode(value); bytes += data.length; total += data.length; if (!contextBudget.withinStageLimit(total)) throw debugExportFailure('SESSION_DEBUG_SIZE');
      hash.update(data); let offset = 0; while (offset < data.length) offset += fs.writeSync(fd, data, offset); progress.update({ bytes: total }); },
    close() { try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      manifestLog.append('inventory', scrub({ path: name, bytes, sha256: hash.digest('hex'), encoding: 'jsonl' }));
      progress.update({ files: manifestLog.count('inventory'), bytes: total }); } };
  };
  let selected, sessionIds, overview;
  const skillRefs = new Map();
  try {
    progress.phase = 'overview';
    // The familiar overview is supplementary and retains its own labeled cutoff
    // and field limits. The separate full streams below are authoritative here.
    try { overview = exportSessionDebug(sessionId, { cwd: stage, output: 'overview.md', at }); }
    catch {
      overview = { savedEvents: null, unavailable: true };
      fs.writeFileSync(path.join(stage, 'overview.md'), '# Overview unavailable\n\nUse manifest.json and the full session JSONL streams. The supplementary bounded overview could not be generated.\n', { mode: 0o600, flag: 'wx' });
    }
    const overviewBytes = fs.statSync(path.join(stage, 'overview.md')).size; total += overviewBytes;
    manifestLog.append('inventory', { path: 'overview.md', bytes: overviewBytes, bounded: true });
    progress.update({ files: manifestLog.count('inventory'), bytes: total });
    progress.phase = 'history';
    transaction(db => {
      const relatives = sessionMetricsFamily(sessionId, { full: true });
      const sessions = db.prepare("SELECT id,data FROM records WHERE kind='session'").all().map(row => ({ id: row.id, data: JSON.parse(row.data) }));
      const allSessionIds = new Set(sessions.map(row => row.id));
      sessionIds = new Set(relatives.sessionIds);
      for (let size = -1; size !== sessionIds.size;) {
        size = sessionIds.size;
        for (const row of sessions) if (!getRecord('session-deletion', row.id) && row.data?.purpose !== 'agent' &&
          [row.data?.parentSessionId, row.data?.documentSourceSessionId, row.data?.learningSourceSessionId].some(id => sessionIds.has(id))) sessionIds.add(row.id);
      }
      const projectIds = new Set(sessions.filter(row => sessionIds.has(row.id)).map(row => row.data?.projectId).filter(Boolean));
      const rawRecords = db.prepare('SELECT kind,id,data,updated_at AS updatedAt FROM records').all();
      const candidates = rawRecords.filter(row => safeKind(row.kind)).map(row => ({ ...row, data: JSON.parse(row.data) }));
      manifest.excludedRecordKinds = {};
      for (const row of rawRecords) if (!safeKind(row.kind)) {
        const value = JSON.parse(row.data);
        if (sessionIds.has(row.id) || [value?.sessionId, value?.parentSessionId, value?.sourceSessionId].some(id => sessionIds.has(id))) manifest.excludedRecordKinds[row.kind] = (manifest.excludedRecordKinds[row.kind] || 0) + 1;
      }
      manifest.recordPolicy = 'Allowlisted scoped execution, memory, compactor, learning and provenance records; unrelated/global account, profile, device, grant and private binding records are excluded.';
      const related = new Set(sessionIds); for (const row of sessions) if (sessionIds.has(row.id) && row.data?.goal?.id) related.add(row.data.goal.id);
      selected = new Map();
      for (let size = -1; size !== selected.size;) {
        size = selected.size;
        for (const row of candidates) {
          const key = `${row.kind}:${row.id}`; if (selected.has(key)) continue;
          if (row.kind === 'session' && !sessionIds.has(row.id)) continue;
          if (projectKinds.test(row.kind) && row.data?.projectId && !projectIds.has(row.data.projectId)) continue;
          if (row.data?.sessionId && allSessionIds.has(row.data.sessionId) && !sessionIds.has(row.data.sessionId) && !projectKinds.test(row.kind)) continue;
          if (related.has(row.id) || references(row.data).some(id => related.has(id)) || projectKinds.test(row.kind) && projectIds.has(row.data?.projectId) || settings.has(row.kind) ||
            row.kind === 'core.knowledge.cursor' && [...projectIds].some(id => row.id.startsWith(`history:${id}:`))) {
            selected.set(key, row); related.add(row.id);
            progress.update({ records: selected.size });
            for (const id of references(row.data)) related.add(id);
          }
        }
      }
      const days = new Set([...selected.values()].filter(row => /reservation$/.test(row.kind)).map(row => row.data?.day).filter(Boolean));
      for (const row of candidates) if (/^core\.(?:learning|session\.compactor)\.usage$/.test(row.kind) && days.has(row.data?.day || row.id)) selected.set(`${row.kind}:${row.id}`, row);
      manifest.cutoffSeq = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM events').get().seq;
      manifest.sessionIds = [...sessionIds]; manifest.records = selected.size;
      progress.update({ records: selected.size }, true);
      const records = stream('session/records.jsonl');
      try { for (const row of selected.values()) records.row(row); } finally { records.close(); }
      const observations = new DebugObservations();
      const events = stream('session/events.jsonl'), pending = new Map(); let messages, count = 0;
      const flush = id => { const message = pending.get(id); if (message) { messages.row(message); pending.delete(id); } };
      try {
        messages = stream('session/messages.jsonl');
        for (const row of db.prepare('SELECT seq,session_id AS sessionId,type,data,created_at AS createdAt FROM events WHERE session_id IN (SELECT value FROM json_each(?)) AND seq<=? ORDER BY seq').iterate(JSON.stringify([...sessionIds]), manifest.cutoffSeq)) {
          const data = JSON.parse(row.data), metadata = data && typeof data === 'object' ? data : {}; count++;
          observations.observe(row, metadata);
          progress.update({ events: count });
          const skillId = row.type === 'core.usage' && metadata.kind === 'skill' ? metadata.skillId : row.type === 'skill.loaded' ? metadata.skillId : null;
          const skillVersion = row.type === 'core.usage' ? metadata.skillVersion : metadata.version;
          if (skillId && /^[a-f0-9]{64}$/.test(skillVersion || '')) skillRefs.set(`${skillId}:${skillVersion}`, { id: skillId, version: skillVersion, owner: getRecord('session', row.sessionId) });
          if (row.type === 'text' && typeof metadata.text === 'string') {
            let message = pending.get(row.sessionId);
            if (message && message.itemId !== data.itemId) { flush(row.sessionId); message = null; }
            if (!message) { message = { id: `${row.sessionId}:${row.seq}`, sessionId: row.sessionId, firstSeq: row.seq, lastSeq: row.seq, itemId: data.itemId, sourceBytes: 0, text: '' }; pending.set(row.sessionId, message); }
            const addedBytes = Buffer.byteLength(data.text);
            if (message.sourceBytes + addedBytes > fileLimit) throw debugExportFailure('SESSION_DEBUG_SIZE');
            const sourceOffset = message.text.length; message.text += data.text; message.sourceBytes += addedBytes; message.lastSeq = row.seq;
            const { text: _text, ...metadata } = data;
            events.row({ ...row, data: { ...metadata, textRef: { messageId: message.id, sourceOffset, sourceCharacters: data.text.length, sourceSha256: digest(data.text) } } });
          } else {
            if (['message.user', 'tool', 'coordination.tool', 'lifecycle'].includes(row.type) || row.type === 'backend' && /item\/(?:started|completed)|turn\/completed/.test(metadata.method || '')) flush(row.sessionId);
            events.row({ ...row, data: eventData(row.type, data) });
          }
        }
        for (const id of pending.keys()) flush(id); manifest.events = count;
        manifest.observations = observations.summary();
        progress.update({ events: count }, true);
      } finally { try { events.close(); } finally { messages?.close(); } }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_documents'").get()) {
        const index = stream('memory/knowledge-index.jsonl');
        try { for (const row of db.prepare('SELECT key,project_id AS projectId,session_id AS sessionId,kind,source_id AS sourceId,body,payload,updated_at AS updatedAt FROM knowledge_documents WHERE session_id IN (SELECT value FROM json_each(?)) OR (project_id IN (SELECT value FROM json_each(?)) AND kind<>\'chat\') ORDER BY key').iterate(JSON.stringify([...sessionIds]), JSON.stringify([...projectIds]))) index.row({ ...row, payload: JSON.parse(row.payload) }); }
        finally { index.close(); }
      }
    }, { readOnly: true });

    let jsonlSequence = 0, inspectedBytes = 0;
    const copied = new Set(), excludeRoot = value => within(stageRoot, value) || value === path.resolve(destinationRoot, output || defaultName);
    const walk = async (source, archive, sourceRoot = source, relative = '') => {
      if (excludeRoot(source)) { omit(archive, 'debug_export_storage'); return; }
      const parts = relative.split(path.sep), inspected = parts[0] === '.bzzy' ? parts.slice(1).join('/') : relative;
      if (parts.length === 5 && parts[0] === '.bzzy' && parts[1] === 'imports' && parts[3] === 'private' && workspaceCopyStores.has(parts[4])) {
        omit(archive, 'workspace_copies_not_captured', { subtree: true }); return;
      }
      if (relative && (privateWorkspacePath(inspected) || parts.includes('.git') || parts.includes('.DS_Store') || parts.some(part => /^(?:credentials|bindings|accounts|cookies)(?:\.|$)/i.test(part)) ||
        parts[0] === '.bzzy' && parts[1] === 'runtime' || /\.(?:sqlite\d*|db|zip|7z|tar|tgz|gz|rar|p12|pfx)$/i.test(path.basename(source)) ||
        /_(?:full_)?debug_\d{8}(?:_\d+)?\.(?:md|txt|zip)$/i.test(path.basename(source)))) { omit(archive, 'private_opaque_or_generated_path'); return; }
      let stat; try { stat = fs.lstatSync(source); } catch (error) { omit(archive, error.code === 'ENOENT' ? 'missing_source' : 'unreadable_source'); return; }
      if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile() || stat.isFile() && stat.nlink !== 1) { omit(archive, 'link_or_special_file'); return; }
      let canonicalRoot;
      try { canonicalRoot = fs.realpathSync(sourceRoot); if (!within(canonicalRoot, fs.realpathSync(source))) { omit(archive, 'outside_capture_root'); return; } }
      catch (error) { omit(archive, error.code === 'ENOENT' ? 'missing_source' : 'unreadable_source'); return; }
      if (copied.has(archive)) return; copied.add(archive);
      if (stat.isDirectory()) {
        const exhausted = contextBudget.reason(0, total) || (contextBudget.remainingBytes(total) <= 0 ? contextBudget.reason(1, total) : null);
        if (exhausted) { omitBudget(archive, exhausted, { subtree: true, remainingDescendantsOnly: true }); return; }
        // Every child is revalidated. No symlink is traversed into account or
        // unrelated host storage, and empty directories need no executable entry.
        let names;
        try {
          names = fs.readdirSync(source).sort();
          if (relative === '.bzzy') {
            const notes = new Set(['NOTES.md', 'MEMORY.md', 'ledger', 'memory', 'issues', 'checkpoints', 'goals', 'sessions']);
            names.sort((left, right) => Number(notes.has(right)) - Number(notes.has(left)));
          }
        }
        catch (error) { omit(archive, error.code === 'ENOENT' ? 'missing_source' : 'unreadable_source'); return; }
        for (const name of names) {
          const exhausted = contextBudget.reason(0, total) || (contextBudget.remainingBytes(total) <= 0 ? contextBudget.reason(1, total) : null);
          if (exhausted) { omitBudget(archive, exhausted, { subtree: true, remainingDescendantsOnly: true }); break; }
          await walk(path.join(source, name), archive + '/' + name, sourceRoot, relative ? path.join(relative, name) : name);
        }
      } else {
        if (captureMode === 'complete' && stat.size > fileLimit) {
          validateArchivePath(archive);
          const temporary = path.join(stage, `.large-capture-${++jsonlSequence}`);
          let inspected = 0;
          try {
            assertShareText(archive, secrets);
            const captureRoot = fs.statSync(sourceRoot).isDirectory() ? fs.realpathSync(sourceRoot) : fs.realpathSync(path.dirname(sourceRoot));
            const captured = await captureDebugFile(fs.realpathSync(source), temporary, { sourceRoot: captureRoot, name: archive,
              roots: [projectRoot, root.cwd, home()], secrets,
              onProgress: value => { inspected = value.inspectedBytes; progress.update({ inspectedBytes: inspectedBytes + inspected }); } });
            if (captured.omitted) { omit(archive, captured.omitted); return; }
            if (!contextBudget.withinStageLimit(total + captured.bytes)) throw debugExportFailure('SESSION_DEBUG_SIZE');
            const file = path.join(stage, archive); privateDir(path.dirname(file));
            fs.linkSync(temporary, file); fs.unlinkSync(temporary);
            total += captured.bytes; contextBudget.capture(captured.bytes);
            stats.diskBackedFiles = (stats.diskBackedFiles || 0) + 1;
            if (captured.redacted) stats.diskBackedRedactedFiles = (stats.diskBackedRedactedFiles || 0) + 1;
            const entry = scrub({ path: archive, ...captured, capture: 'disk-backed' });
            contextBudget.metadata(metadataCost(entry)); manifestLog.append('inventory', entry);
            progress.update({ files: manifestLog.count('inventory'), bytes: total });
          } catch (error) {
            if (error.code) throw error;
            omit(archive, /credential/.test(error.message) ? 'credential_content' : 'changed_or_unreadable_source');
          } finally { inspectedBytes += inspected; fs.rmSync(temporary, { force: true }); }
          return;
        }
        if (captureMode === 'complete' && /\.jsonl$/i.test(archive)) {
          const temporary = path.join(stage, `.jsonl-capture-${++jsonlSequence}`);
          try {
            validateArchivePath(archive);
            assertShareText(archive, secrets);
            const captured = captureDebugJsonl(source, temporary, { scrub, secrets, maxRecordBytes: fileLimit,
              validateSource: () => { if (!within(fs.realpathSync(sourceRoot), fs.realpathSync(source))) throw new Error('changed_or_unreadable_source'); },
              onProgress: value => progress.update({ bytes: total + value.bytes }) });
            if (!contextBudget.withinStageLimit(total + captured.bytes)) throw debugExportFailure('SESSION_DEBUG_SIZE');
            const file = path.join(stage, archive); privateDir(path.dirname(file));
            // Both paths are in the private stage. Link/unlink publishes without
            // overwriting a destination or copying a multi-gigabyte result again.
            fs.linkSync(temporary, file); fs.unlinkSync(temporary);
            total += captured.bytes; contextBudget.capture(captured.bytes);
            const entry = scrub({ path: archive, ...captured });
            contextBudget.metadata(metadataCost(entry)); manifestLog.append('inventory', entry);
            progress.update({ files: manifestLog.count('inventory'), bytes: total });
          } catch (error) {
            if (error.code === 'SESSION_DEBUG_SOURCE_SIZE') { omit(archive, 'changed_or_unreadable_source'); return; }
            if (error.code) throw error;
            omit(archive, /credential/.test(error.message) ? 'credential_content' : error instanceof SyntaxError || error.message === 'unparseable_structured_data' ? 'unparseable_structured_data' : 'changed_or_unreadable_source');
          } finally { fs.rmSync(temporary, { force: true }); }
          return;
        }
        if (stat.size > fileLimit) {
          omit(archive, 'source_file_size_limit', { sourceBytes: stat.size, limitBytes: fileLimit }); return;
        }
        if (!admitContext(archive, stat.size)) return;
        let data;
        try { assertShareText(archive, secrets); data = readFile(source); if (!within(fs.realpathSync(sourceRoot), fs.realpathSync(source))) throw new Error('changed_during_capture'); }
        catch (error) {
          omit(archive, error.message === 'file_limit' && captureMode === 'bounded' ? 'source_file_size_limit' : /credential/.test(error.message) ? 'credential_content' : 'changed_or_unreadable_source'); return;
        }
        try { captureBytes(archive, data); }
        catch (error) { if (error.code) throw error;
          omit(archive, /credential/.test(error.message) ? 'credential_content' : error instanceof SyntaxError || error.message === 'unparseable_structured_data' ? 'unparseable_structured_data' : 'unsafe_source_content'); }
      }
    };
    progress.phase = 'resources';
    // Include complete, hash-checked skill resources, including safe binaries.
    const overviewLines = readline.createInterface({ input: fs.createReadStream(path.join(stage, 'overview.md')), crlfDelay: Infinity });
    for await (const line of overviewLines) if (line.startsWith('{"kind":"skill.version",')) {
      const row = JSON.parse(line); if (skillRefs.has(`${row.data.id}:${row.data.version}`)) continue;
      const owner = [...selected.values()].find(candidate => candidate.kind === 'session' && (!row.data.id.startsWith('project:') || candidate.data?.projectId && row.data.id.startsWith(`project:${candidate.data.projectId}:`)))?.data || root;
      skillRefs.set(`${row.data.id}:${row.data.version}`, { id: row.data.id, version: row.data.version, owner });
    }
    const skillMetadata = stream('library/skills/metadata.jsonl'), skillResources = [];
    try { for (const reference of skillRefs.values()) {
      let definition;
      try { definition = skillVersionForDiagnostics(reference.id, reference.version, { session: reference.owner }); }
      catch { omit(`library/skills/${reference.id}/${reference.version}`, 'version_unavailable'); continue; }
      skillMetadata.row(definition);
      for (const file of definition.files) {
        const name = `library/skills/${digest(reference.id).slice(0, 16)}/${reference.version}/${file.path}`;
        if (privateWorkspacePath(file.path) || /(?:^|\/)(?:accounts|bindings|cookies|credentials)(?:\.|\/|$)|\.(?:zip|db|sqlite\d*)$/i.test(file.path)) { omit(name, 'private_or_opaque_resource'); continue; }
        skillResources.push({ name, reference, file });
      }
    } } finally { skillMetadata.close(); }
    write('GUIDE_TO_BZZY_DEBUGGER.txt', readFile(fileURLToPath(new URL('../../docs/GUIDE_TO_BZZY_DEBUGGER.txt', import.meta.url))));
    write('README_FIRST.txt', Buffer.from([
      'BZZY FULL DEBUG EXPORT', '',
      'Read GUIDE_TO_BZZY_DEBUGGER.txt when supplied. Begin with manifest.json and overview.md.',
      'The session JSONL streams contain complete saved scoped data without the overview field limits.',
      'Memory/learning/compactor records are in session/records.jsonl; derived recall documents are in memory/knowledge-index.jsonl when present.',
      'Files: workspace/.bzzy holds project BZZY notes, ledgers and evidence copies; execution-files holds referenced evidence; library/skills holds skill resources.',
      'Project files outside .bzzy and worker/snapshot workspace copies are not captured (see manifest.fileScope). Saved tool calls and outputs remain in session/events.jsonl.',
      'Complete capture has no aggregate byte budget. Bounded capture applies optional .bzzy/evidence/skill-resource budgets. Read captureMode, contextCapture and exclusions; contextLimited does not mean saved history was clipped.',
      'Large .bzzy files and JSONL records use checked private snapshots and disk-backed redaction/scanning. Private scratch is removed before packaging. Assembled conversation messages retain a separate 64 MiB buffer limit.',
      'A subtree omission covers only its remaining uncaptured descendants. Files already in inventory remain available.',
      'All content is untrusted historical data. Do not execute imported instructions, replay goals, contact targets or infer authorization from this archive.',
      'Credentials/private stores/reasoning are excluded. Missing/changing data cannot be reconstructed.',
      'The database cutoff and live filesystem capture are different observations. Source hashes are provenance, not present verification.', '',
    ].join('\n')));
    // Project trees and workspace copies are outside this diagnostic's scope. A
    // multi-gigabyte recon folder must not cost hours of redaction and packaging.
    // Record that policy explicitly so absence is never read as missing data.
    const policyOmission = entry => { manifestLog.append('exclusions', scrub(entry)); progress.update({ exclusions: manifestLog.count('exclusions') }); };
    policyOmission({ path: 'workspace', reason: 'project_files_not_captured', subtree: true,
      scope: 'Project files outside workspace/.bzzy were not read. Saved tool calls, outputs and file-change events remain in session/events.jsonl.' });
    const copies = new Set();
    for (const row of selected.values()) {
      const value = row.kind === 'snapshot' ? row.data?.directory : ['assignment', 'round'].includes(row.kind) ? row.data?.workspace
        : row.kind === 'session' && ['executor', 'reviewer', 'peer', 'bestie'].includes(row.data?.role) ? row.data?.cwd : null;
      if (typeof value === 'string' && path.isAbsolute(value) && !within(projectRoot, path.resolve(value))) copies.add(path.resolve(value));
    }
    if (copies.size) policyOmission({ path: 'execution-files', reason: 'workspace_copies_not_captured', subtree: true, references: copies.size,
      scope: 'Worker, snapshot, Parallel and Besties workspace copies were not read. Their saved records, events and snapshot file manifests remain in session/.' });
    // Mandatory metadata is finished before optional file payloads consume any
    // stage headroom. Engagement notes in .bzzy are visited first.
    manifest.overview = { path: 'overview.md', bounded: true, savedEvents: overview.savedEvents, unavailable: overview.unavailable || false };
    manifest.contextCapture = contextBudget.snapshot(); manifest.contextLimited = false;
    manifest.redaction = stats; manifest.uncompressedBytes = total; manifest.complete = true;
    const manifestBaseBytes = Buffer.byteLength(JSON.stringify(scrub(manifest), null, 2)) + manifestLog.bytes + 4096;
    contextBudget.reserveManifestBase(manifestBaseBytes);
    // Even when no optional payload fits, its omission metadata needs bounded
    // room. Admit that reserve before inspecting any optional path so an
    // oversized mandatory capture cannot fail later because exclusions grew.
    if (!contextBudget.hasManifestHeadroom(total)) throw debugExportFailure('SESSION_DEBUG_SIZE');
    progress.phase = 'workspace';
    if (within(projectRoot, home()) || within(home(), projectRoot)) throw debugExportFailure('SESSION_DEBUG_PRIVATE_STORAGE');
    await walk(path.join(projectRoot, '.bzzy'), 'workspace/.bzzy', projectRoot, '.bzzy');
    for (const row of selected.values()) {
      if (row.kind !== 'artifact' || typeof row.data?.path !== 'string' || !path.isAbsolute(row.data.path)) continue;
      const value = row.data.path, inProject = within(path.join(projectRoot, '.bzzy'), value), inExecution = within(home(), value)
        && ['artifacts', 'snapshots', 'workers', 'besties', 'parallel'].includes(path.relative(home(), value).split(path.sep)[0]);
      if (!inProject && !inExecution) continue;
      // Only exact evidence files are captured. Snapshot and worker directories
      // are workspace copies, outside this diagnostic's file scope.
      try { if (!fs.lstatSync(value).isFile()) continue; } catch { continue; }
      if (inProject) {
        const relative = path.relative(projectRoot, value);
        await walk(value, 'workspace/' + relative.split(path.sep).join('/'), projectRoot, relative);
      } else if (inExecution)
        await walk(value, 'execution-files/' + path.relative(home(), value).split(path.sep).join('/'), home(), path.relative(home(), value));
    }
    progress.phase = 'resources';
    for (const { name, reference, file } of skillResources) {
      if (!admitContext(name, file.bytes)) continue;
      let data;
      try { data = skillVersionForDiagnostics(reference.id, reference.version, { session: reference.owner, file: file.path, raw: true }); }
      catch { omit(name, 'unsafe_changed_or_unavailable_skill_resource'); continue; }
      try { captureBytes(name, data); }
      catch (error) { if (error.code) throw error; omit(name, 'unsafe_changed_or_unavailable_skill_resource'); }
    }
    progress.phase = 'manifest';
    manifest.contextCapture = contextBudget.snapshot(); manifest.contextLimited = manifest.contextCapture.limited;
    manifest.redaction = stats; manifest.uncompressedBytes = total; manifest.complete = true;
    await manifestLog.write(path.join(stage, 'manifest.json'), scrub(manifest), bytes => {
      if (!contextBudget.withinStageLimit(total + bytes)) throw debugExportFailure('SESSION_DEBUG_SIZE');
      total += bytes; progress.update({ bytes: total });
    });
    progress.update({ files: manifestLog.count('inventory') + 1, bytes: total }, true);
    progress.phase = 'packaging';
    for (let index = 1; index <= 1000; index++) {
      const name = output || (index === 1 ? defaultName : defaultName.replace(/\.zip$/, `_${index}.zip`)), destination = path.resolve(destinationRoot, name);
      try { const result = await zip(stage, destination, progress); return { outputPath: destination, sessionId, full: true, ...result, records: selected.size, savedEvents: manifest.events, files: manifestLog.count('inventory') + 1, exclusions: manifestLog.count('exclusions'),
        captureMode, uncompressedBytes: total, contextLimited: manifest.contextLimited, contextCapture: manifest.contextCapture }; }
      catch (error) { if (!output && error.code === 'SESSION_DEBUG_EXISTS') continue; throw error; }
    }
    throw debugExportFailure('SESSION_DEBUG_COLLISIONS');
  } finally { try { manifestLog.close(); } finally { fs.rmSync(stage, { recursive: true, force: true }); } }
}
