import { database, getRecord } from './database.js';
import { loadSession } from './store.js';
import { supervisorAccounting } from './usage-ledger.js';

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
function normalizedUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const tokens = count(value.tokens);
  return { ...value, tokens, available: value.available === true && tokens != null,
    accountingComplete: value.available === true && tokens != null && value.accountingComplete !== false };
}
function selectUsage(liveValue, reportedValue) {
  const live = normalizedUsage(liveValue), reported = normalizedUsage(reportedValue);
  const selected = live && (!reported || (live.tokens ?? -1) >= (reported.tokens ?? -1)) ? live : reported;
  if (!selected) return null;
  const regressed = live && reported && live.tokens != null && reported.tokens != null && live.tokens < reported.tokens;
  return { ...selected, accountingComplete: selected.accountingComplete && (!live || live.accountingComplete) && !regressed,
    available: selected.available && (!live || live.available) };
}
function withRunAccounting(usage, ledger, state) {
  if (!usage || !ledger) return usage;
  return ledger.accountingComplete === false || !['starting', 'running'].includes(state) && ledger.state !== 'finished'
    ? { ...usage, accountingComplete: false } : usage;
}

// Assignment state belongs to one objective, even when its conversation is reused.
export function assignmentsFor(session) {
  return database().prepare(`SELECT data FROM records WHERE kind='assignment' AND ${assignmentFilter(session)} ORDER BY updated_at DESC,id`).all(...assignmentParameters(session)).map(row => JSON.parse(row.data));
}
export const assignmentFilter = (session, field = 'data') => `json_extract(${field},'$.parentSessionId')=? AND ${session.goal
  ? `(json_extract(${field},'$.goalId')=? OR (json_extract(${field},'$.goalId') IS NULL AND json_extract(${field},'$.chatRunId') IS NULL AND json_extract(${field},'$.createdAt')>=?))`
  : `json_extract(${field},'$.goalId') IS NULL`}`;
export const assignmentParameters = session => session.goal ? [session.id, session.goal.id, session.goal.createdAt] : [session.id];
export function assignmentCounts(session) {
  return database().prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE json_extract(r.data,'$.state') IN ('starting','running')) AS active
    FROM records a LEFT JOIN records r ON r.kind='round' AND r.id=a.id || ':' || json_extract(a.data,'$.currentRound')
    WHERE a.kind='assignment' AND ${assignmentFilter(session, 'a.data')}`).get(...assignmentParameters(session));
}
export function activeAssignmentsFor(session) {
  return database().prepare(`SELECT a.id, json_extract(a.data,'$.currentRound') AS currentRound
    FROM records a JOIN records r ON r.kind='round' AND r.id=a.id || ':' || json_extract(a.data,'$.currentRound')
    WHERE a.kind='assignment' AND ${assignmentFilter(session, 'a.data')} AND json_extract(r.data,'$.state') IN ('starting','running')`).all(...assignmentParameters(session));
}
export function currentAssignmentUsage(job) {
  const worker = job.workerSessionId && loadSession(job.workerSessionId);
  let selected = selectUsage(worker?.usage, job.latestReport?.usage);
  const state = getRecord('round', `${job.id}:${job.currentRound}`)?.state || job.latestReport?.state;
  const run = worker && getRecord('run', worker.id);
  selected = withRunAccounting(selected, run && getRecord('usage.run', run.id), state);
  if (!selected && !job.workerSessionId && !job.latestReport && preWorkerStates.has(state) && !job.importedUntrusted
    && database().prepare("SELECT 1 FROM requests WHERE scope=? AND state='recorded' AND json_extract(response,'$.id')=? LIMIT 1")
      .get(`assignment:${job.parentSessionId}:${job.chatRunId || job.goalId || 'chat'}`, job.id)) selected = preWorkerUsage;
  const accounting = assignmentAccounting(selected, job.contract?.limits?.tokenBudget, state);
  return { ...(selected || {}), tokens: selected?.tokens ?? null, available: Boolean(selected?.available), ...accounting,
    elapsedSeconds: worker?.elapsedSeconds ?? job.latestReport?.usage?.elapsedSeconds ?? null };
}
const preWorkerStates = new Set(['interrupted', 'failed', 'cancelled', 'paused']);
const preWorkerUsage = Object.freeze({ tokens: 0, available: true, accountingComplete: true, source: 'host-pre-worker' });
function assignmentAccounting(usage, allowance, state) {
  const accountingComplete = Boolean(usage?.available && usage?.accountingComplete !== false);
  const uncertainFinished = !['starting', 'running'].includes(state) && !accountingComplete;
  const bounded = Number.isSafeInteger(allowance) && allowance > 0;
  return { accountingComplete, chargedTokens: Math.max(usage?.tokens || 0, uncertainFinished && bounded ? allowance : 0),
    conservative: uncertainFinished, unboundedUnknown: uncertainFinished && !bounded };
}
export const assignmentBudgetUsage = job => currentAssignmentUsage(job).chargedTokens;
// ---- Supervisor hands-on work ----------------------------------------------
// In Delegate the BRAIN is meant to plan and judge while the HANDS execute, and
// the supervisor protocol says so in the strongest terms it can. A measured goal
// ignored it 2,652 times: the brain ran 2,236 shell commands and 402 edits
// itself, 52.9% of all hands-on calls, more than nineteen executors combined.
// A prompt is not a boundary, so Core counts the work.
//
// Tokens were the wrong meter (99.3% of them are resent cache). What costs money
// is the brain's tool round-trips: the backend sends a fresh request carrying
// the whole thread for every one, so cost grows with calls AND with thread
// length.
//
// Only work an executor could have done is counted: commands, file changes and
// web requests the backend runs natively. Core's own tools (checkpoints,
// evidence reads, assignments, reviews, knowledge) are supervision and never
// are. The names differ by backend, so both vocabularies are listed.
const handsOnTools = new Set(['shell', 'edit', 'web', 'bash', 'write', 'multiedit', 'notebookedit', 'webfetch', 'websearch']);
const isHandsOnTool = name => typeof name === 'string' && handsOnTools.has(name.toLowerCase());
// The process running a session knows what that session is. An event's
// actorRole cannot be used here: the UI attaches it after this point, so it is
// absent on every production event (which is how the first version of this
// meter counted nothing outside its own unit test).
const isDelegateSupervisor = session => session?.mode === 'delegate' && Boolean(session.goal)
  && !session.parentSessionId && !session.role && !session.assignmentId;
// A goal admitted before this rule existed carries a pinned policy without the
// field and is only observed, never paused. 0 is the owner's explicit choice of
// the same thing.
const handsOnAllowance = session => {
  const value = session?.goal?.workerBudgetPolicy?.supervisorHandsOnAllowance;
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
};
export function handsOnState(session) {
  if (!isDelegateSupervisor(session)) return null;
  const state = session.goal.handsOn || {}, allowance = handsOnAllowance(session);
  const supervisor = count(state.supervisor) || 0, sinceReview = count(state.sinceReview) || 0;
  return { supervisor, sinceReview, allowance, noticeAt: Math.ceil(allowance * 0.6), hardLimit: allowance * 4,
    exceeded: allowance > 0 && sinceReview > allowance, hardExceeded: allowance > 0 && sinceReview > allowance * 4 };
}
// Called for every recorded tool event of the running session. The count lives
// on the goal and is saved with it by the session's normal lifecycle.
export function observeHandsOnTool(session, data) {
  if (!isDelegateSupervisor(session) || !isHandsOnTool(data?.name)) return null;
  const state = session.goal.handsOn || {};
  session.goal.handsOn = { supervisor: (count(state.supervisor) || 0) + 1, sinceReview: (count(state.sinceReview) || 0) + 1 };
  return handsOnState(session);
}
// Reviewing an assignment, and every newly authorized run, restores the
// allowance. Delegating is what earns the right to work directly, and resuming
// after this limit can never pause again at once. The goal total is kept.
export function refillHandsOn(session) {
  if (!isDelegateSupervisor(session)) return null;
  session.goal.handsOn = { supervisor: count(session.goal.handsOn?.supervisor) || 0, sinceReview: 0 };
  return handsOnState(session);
}
// Whether Core should stop the supervisor now.
//   - Never while a worker is running: stopping the supervisor cancels it.
//   - Nothing running and nothing awaiting review: the brain is simply doing
//     the executor's work, and the allowance is the limit.
//   - A finished assignment is awaiting review: reviewing it refills the
//     allowance, so the worker's completion must not itself trip the stop.
//     Leaving one unreviewed is not a way around the limit, though; four times
//     the allowance stops the run regardless.
export function handsOnStop(session) {
  const state = handsOnState(session);
  if (!state?.exceeded) return false;
  const open = database().prepare(`SELECT
      COUNT(*) FILTER (WHERE json_extract(r.data,'$.state') IN ('starting','running')) AS active,
      COUNT(*) FILTER (WHERE json_extract(a.data,'$.closure')='open' AND COALESCE(json_extract(r.data,'$.state'),'') NOT IN ('starting','running')) AS unreviewed
    FROM records a LEFT JOIN records r ON r.kind='round' AND r.id=a.id || ':' || json_extract(a.data,'$.currentRound')
    WHERE a.kind='assignment' AND ${assignmentFilter(session, 'a.data')}`).get(...assignmentParameters(session));
  if (open.active) return false;
  return open.unreviewed ? state.hardExceeded : true;
}
// What the supervisor is told at its next Core tool call once it has used most
// of the allowance. A limit the model cannot see is only a tripwire; this is
// what lets it comply before the stop.
export function handsOnNotice(session) {
  const state = handsOnState(session);
  if (!state?.allowance || state.sinceReview < state.noticeAt) return null;
  return { directCalls: state.sinceReview, allowance: state.allowance,
    message: `You have run ${state.sinceReview} commands or edits yourself since your last reviewed assignment. In Delegate the executor does that work: `
      + `assign the remaining execution with delegate, wait for it with wait_assignment, then review it. Core pauses this goal after ${state.allowance} direct calls `
      + 'when no assignment is running or awaiting your review; reviewing an assignment restores the allowance.' };
}
// Executable calls made by this goal's workers, read from their own event
// streams. Computed for the final summary only, never on the control tick.
function delegatedHandsOn(workerSessionIds) {
  const ids = [...new Set(workerSessionIds.filter(id => typeof id === 'string' && id))];
  if (!ids.length) return 0;
  return database().prepare(`SELECT COUNT(*) AS calls FROM events WHERE session_id IN (SELECT value FROM json_each(?)) AND type='tool'
    AND lower(json_extract(data,'$.name')) IN (SELECT value FROM json_each(?))`).get(JSON.stringify(ids), JSON.stringify([...handsOnTools])).calls;
}
// Fresh tokens: the input a provider actually had to read, plus output. A
// backend that resends the whole thread each request reports cumulative input
// that is overwhelmingly cache, so comparing a long-lived supervisor thread
// against short worker threads on raw totals says more about thread length
// than about work done. The engine keeps a session total across threads
// (freshUsage in engines/codex.js) together with a count of the intervals it
// could not measure. A figure is returned only for a span measured end to end:
// null whenever the split was never reported, a gap opened since `baseline`, or
// the latest report is still unmeasured. Unknown stays unknown.
export function freshTokens(value, baseline = { tokens: 0, gaps: 0 }) {
  // No model request at all is a known zero, not an unknown split: an
  // assignment that never started must not make the whole goal's figure unknown.
  if (count(value?.tokens) === 0 && value.available === true) return 0;
  const total = count(value?.freshTokens), base = count(baseline?.tokens), gaps = count(baseline?.gaps);
  if (total == null || base == null || gaps == null || value.freshPending || (count(value.freshGaps) ?? 0) !== gaps || total < base) return null;
  return total - base;
}
// A supervisor's figure is the session total since its goal began. The baseline
// is recorded when the goal's first run starts (controller.js); a goal that was
// already under way when the counter appeared has none and reports null.
export const supervisorFreshTokens = session => session?.goal
  ? freshTokens(session.usage, { tokens: session.goal.supervisorFreshBase, gaps: session.goal.supervisorFreshGaps })
  : freshTokens(session?.usage);
const addFresh = (total, value) => { const fresh = freshTokens(value); return fresh == null || total == null ? null : total + fresh; };
export function supervisorTokens(session) {
  const attributed = supervisorAccounting(session);
  if (attributed) return attributed.tokens;
  const usage = normalizedUsage(session.usage);
  if (!session.goal) return usage?.tokens ?? null;
  const native = count(session.goal.nativeTokensUsed), supervisor = count(session.goal.supervisorTokensUsed);
  if (!usage?.available && native == null && supervisor == null) return null;
  const own = native ?? supervisor ?? Math.max(0, (count(session.goal.tokensUsed) || 0) - (count(session.goal.delegatedTokensUsed) || 0));
  const base = count(session.goal.supervisorUsageBase);
  const live = base == null ? 0 : Math.max(0, (usage?.tokens || 0) - base);
  return Math.max(own, live);
}
export function delegationUsage(session, { toolCounts = false } = {}) {
  // Extract only telemetry. Full reports can become large during an hours-long
  // assessment and must not be parsed again on every budget/watchdog tick.
  const rows = database().prepare(`SELECT a.id, json_extract(a.data,'$.workerSessionId') AS workerSessionId, json_extract(a.data,'$.selection.provider') AS provider,
    json_extract(a.data,'$.selection.model') AS model, json_extract(a.data,'$.latestReport.usage') AS reported,
    json_extract(w.data,'$.usage') AS live, json_extract(w.data,'$.elapsedSeconds') AS elapsed,
    json_extract(a.data,'$.contract.limits.tokenBudget') AS allowance, json_extract(r.data,'$.state') AS state,
    ur.id AS usageRunId, json_extract(ur.data,'$.state') AS usageRunState, json_extract(ur.data,'$.accountingComplete') AS usageRunComplete,
    CASE WHEN json_extract(a.data,'$.workerSessionId') IS NULL AND json_extract(a.data,'$.latestReport') IS NULL
      AND COALESCE(json_extract(a.data,'$.importedUntrusted'),0)=0 AND json_extract(r.data,'$.state') IN ('interrupted','failed','cancelled','paused')
      THEN EXISTS(SELECT 1 FROM requests q WHERE q.scope='assignment:' || json_extract(a.data,'$.parentSessionId') || ':' ||
        COALESCE(json_extract(a.data,'$.chatRunId'),json_extract(a.data,'$.goalId'),'chat') AND q.state='recorded' AND json_extract(q.response,'$.id')=a.id)
      ELSE 0 END AS preWorkerZero
    FROM records a LEFT JOIN records w ON w.kind='session' AND w.id=json_extract(a.data,'$.workerSessionId')
    LEFT JOIN records r ON r.kind='round' AND r.id=a.id || ':' || json_extract(a.data,'$.currentRound')
    LEFT JOIN records wr ON wr.kind='run' AND wr.id=w.id
    LEFT JOIN records ur ON ur.kind='usage.run' AND ur.id=json_extract(wr.data,'$.id')
    WHERE a.kind='assignment' AND ${assignmentFilter(session, 'a.data')} ORDER BY a.updated_at DESC,a.id`).all(...assignmentParameters(session));
  let delegatedTokens = 0, chargedDelegatedTokens = 0, available = true, unknownAssignmentCount = 0, unboundedUnknown = false, delegatedFreshTokens = 0;
  const agents = [], providers = new Map();
  for (const row of rows) {
    const live = row.live ? JSON.parse(row.live) : null, reported = row.reported ? JSON.parse(row.reported) : null;
    const usage = withRunAccounting(selectUsage(live, reported), row.usageRunId ? {
      state: row.usageRunState, accountingComplete: row.usageRunComplete === 1,
    } : null, row.state) || (row.preWorkerZero ? preWorkerUsage : null);
    const accounting = assignmentAccounting(usage, row.allowance, row.state);
    const item = { assignmentId: row.id, provider: row.provider, model: row.model, tokens: usage?.tokens ?? null, freshTokens: freshTokens(usage), available: Boolean(usage?.available),
      ...accounting, elapsedSeconds: row.elapsed ?? reported?.elapsedSeconds ?? null };
    delegatedFreshTokens = addFresh(delegatedFreshTokens, usage);
    delegatedTokens += item.tokens || 0; chargedDelegatedTokens += item.chargedTokens; available &&= item.accountingComplete;
    unknownAssignmentCount += item.conservative ? 1 : 0; unboundedUnknown ||= item.unboundedUnknown;
    if (agents.length < 32) agents.push(item);
    const key = JSON.stringify([item.provider, item.model]), group = providers.get(key) || { provider: item.provider, model: item.model, tokens: 0, freshTokens: 0, chargedTokens: 0, assignments: 0, available: true };
    group.tokens += item.tokens || 0; group.freshTokens = addFresh(group.freshTokens, usage);
    group.chargedTokens += item.chargedTokens; group.assignments++; group.available &&= item.accountingComplete; providers.set(key, group);
  }
  const ownTokens = supervisorTokens(session);
  const ownAccounting = supervisorAccounting(session);
  const chargedSupervisorTokens = ownAccounting?.chargedTokens ?? ownTokens ?? 0;
  const invalidSupervisorUsage = session.usage?.tokens !== undefined && count(session.usage.tokens) == null
    || ['nativeTokensUsed', 'supervisorTokensUsed', 'tokensUsed', 'delegatedTokensUsed'].some(key => session.goal?.[key] !== undefined && session.goal?.[key] !== null && count(session.goal[key]) == null);
  unboundedUnknown ||= Boolean(ownAccounting?.unboundedUnknown || invalidSupervisorUsage);
  const totalTokens = (ownTokens || 0) + delegatedTokens, chargedTotalTokens = chargedSupervisorTokens + chargedDelegatedTokens;
  const invalidAggregate = !Number.isSafeInteger(totalTokens) || !Number.isSafeInteger(chargedTotalTokens);
  unboundedUnknown ||= invalidAggregate;
  let handsOn = handsOnState(session);
  if (handsOn && toolCounts) {
    try { handsOn = { ...handsOn, delegated: delegatedHandsOn(rows.map(row => row.workerSessionId)) }; }
    catch { /* The breakdown is a report; it cannot fail the accounting it accompanies. */ }
  }
  const ownFreshTokens = supervisorFreshTokens(session);
  const totalFreshTokens = ownFreshTokens == null || delegatedFreshTokens == null ? null : ownFreshTokens + delegatedFreshTokens;
  return { supervisorTokens: ownTokens, delegatedTokens, totalTokens,
    supervisorFreshTokens: ownFreshTokens, delegatedFreshTokens, totalFreshTokens,
    ...(handsOn ? { handsOn } : {}),
    chargedSupervisorTokens, chargedDelegatedTokens, chargedTotalTokens,
    unknownAssignmentCount, unknownSupervisorRuns: ownAccounting?.unknownRuns || 0, unboundedUnknown,
    complete: ownTokens != null && !invalidSupervisorUsage && !invalidAggregate && (ownAccounting ? ownAccounting.accountingComplete : Boolean(normalizedUsage(session.usage)?.accountingComplete || count(session.goal?.nativeTokensUsed) != null || count(session.goal?.supervisorTokensUsed) != null)) && available,
    agents, providers: [...providers.values()], assignmentCount: rows.length, omittedAgents: Math.max(0, rows.length - agents.length) };
}
export const budgetUsage = session => { const usage = delegationUsage(session); return usage.unboundedUnknown ? Infinity : usage.chargedTotalTokens; };
