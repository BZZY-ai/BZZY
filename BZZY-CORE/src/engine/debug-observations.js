import { responseConstraint } from './http-backoff.js';

export const debugNativeToolTypes = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'sleep']);
const phases = new Set(['browser-setup', 'browser-recovery', 'browser-navigation']);
const identity = (actor, run, call) => typeof call === 'string' && call ? JSON.stringify([actor, run, call]) : null;
const mentionsBrowser = command => typeof command === 'string' && /playwright|chromium/i.test(command);

// Read source events at the export's own cutoff. Provider and Core receipts use
// different IDs for the same bridged call, so report those two views separately.
export class DebugObservations {
  #native = new Set();
  #core = new Set();
  #claude = new Map();
  #scope = new Map();
  #active = new Map();
  #closed = new Set();
  #assessed = new Set();
  #provider = { finished: 0, commands: 0, imageViews: 0 };
  #host = { returned: 0, failed: 0, taskStateReads: 0, evidenceFilesRecorded: 0 };
  #commands = { timed: 0, durationMs: 0, mentioningBrowser: 0, mentioningBrowserMs: 0 };
  #intervals = Object.fromEntries([...phases].map(name => [name, { completedIntervals: 0, elapsedMs: null }]));
  #traffic = { proxyRequests: 0, proxyResponses: 0, certificateUnknownEvents: 0, challengeResponses: 0, rateLimitedResponses: 0, localBackoffs: 0 };

  observe({ sessionId, type, createdAt }, data) {
    if (!data || typeof data !== 'object') return;
    const actor = data.actorSessionId || sessionId;
    if (actor !== sessionId) return; // The originating session supplies the canonical receipt.
    const run = identity(actor, '', data.runId);
    if (type === 'diagnostic.run' && run) {
      if (!this.#scope.has(run)) this.#scope.set(run, data.programScopeRequired === true ? 'requiredUnconfirmed' : data.programScopeRequired === false ? 'unscoped' : 'unknown');
    } else if (type === 'diagnostic.backend' && run && data.method === 'program-scope-profile' && data.outcome === 'acknowledged') {
      this.#scope.set(run, 'enforced');
    } else if (type === 'diagnostic.tool' && ['returned', 'failed'].includes(data.outcome)) {
      const id = identity(actor, data.runId, data.callId);
      if (!id || this.#core.has(id)) return;
      this.#core.add(id);
      this.#host[data.outcome]++;
      if (data.outcome === 'returned' && data.name === 'record_evidence') this.#host.evidenceFilesRecorded++;
      if (data.outcome === 'returned' && data.name === 'get_task_state') {
        this.#host.taskStateReads++;
        const scope = data.contextResult?.programScope;
        if (run && (this.#scope.get(run) || 'unknown') === 'unknown') {
          if (scope?.state === 'legacy-unversioned' && scope.enrolled === false) this.#scope.set(run, 'unscoped');
          else if (scope?.enrolled === true) this.#scope.set(run, 'requiredUnconfirmed');
        }
      }
    } else if (type === 'backend') {
      this.#backend(actor, data);
    } else if (type === 'activity' && data.sessionId === sessionId && data.provenance === 'agent-reported' && typeof data.id === 'string' && data.id) {
      this.#activity(data, createdAt);
    } else if (type.startsWith('network.') && (!data.sessionId || data.sessionId === sessionId) && !data.agent) {
      if (type === 'network.request' && data.provenance === 'proxy-observed') this.#traffic.proxyRequests++;
      if (type === 'network.response') {
        if (data.provenance === 'proxy-observed') this.#traffic.proxyResponses++;
        if (responseConstraint(data.status, data.responseHeaders) === 'challenge') this.#traffic.challengeResponses++;
        if (data.status === 429) this.#traffic.rateLimitedResponses++;
      }
      if (type === 'network.error' && data.provenance === 'proxy-observed' && typeof data.message === 'string' && /certificate unknown/i.test(data.message)) this.#traffic.certificateUnknownEvents++;
      if (type === 'network.backoff' && data.provenance === 'core-policy') this.#traffic.localBackoffs++;
    }
  }

  #backend(actor, { runId, method, params = {} }) {
    const item = params?.item;
    const stream = params?.threadId && params?.turnId ? [params.threadId, params.turnId] : runId || params?.threadId || params?.turnId;
    const id = identity(actor, stream, item?.id || params?.id);
    if (!id || this.#native.has(id)) return;
    let command = false, browser = false, duration;
    if (method === 'tool.started') {
      this.#claude.set(id, { command: params.name === 'Bash', browser: mentionsBrowser(params.input?.command) });
      return;
    } else if (method === 'tool.completed') {
      ({ command, browser } = this.#claude.get(id) || { command: false, browser: false });
      this.#claude.delete(id);
      duration = params.durationMs;
    } else if (method === 'item/completed' && debugNativeToolTypes.has(item?.type)) {
      command = item.type === 'commandExecution';
      browser = command && mentionsBrowser(item.command);
      duration = item.durationMs;
      if (item.type === 'imageView') this.#provider.imageViews++;
    } else return;
    this.#native.add(id);
    this.#provider.finished++;
    if (!command) return;
    this.#provider.commands++;
    if (!Number.isFinite(duration) || duration < 0) return;
    this.#commands.timed++;
    this.#commands.durationMs += duration;
    if (browser) {
      this.#commands.mentioningBrowser++;
      this.#commands.mentioningBrowserMs += duration;
    }
  }

  #activity(data, timestamp) {
    const id = identity(data.sessionId, '', data.id);
    if (data.coverageDisposition === 'assessed' && data.status === 'completed' && data.observation && data.evidence?.length) this.#assessed.add(id);
    else this.#assessed.delete(id);
    if (this.#closed.has(id)) return;
    const at = Date.parse(timestamp);
    if (!Number.isFinite(at)) return;
    if (data.status === 'running' && phases.has(data.category) && !data.closedAt) {
      if (!this.#active.has(id)) this.#active.set(id, { category: data.category, at });
      return;
    }
    const start = this.#active.get(id);
    if (!start) return;
    this.#active.delete(id);
    this.#closed.add(id);
    if (data.closedAt || !['completed', 'blocked', 'inconclusive'].includes(data.status) || start.category !== data.category || at < start.at) return;
    const phase = this.#intervals[start.category];
    phase.completedIntervals++;
    phase.elapsedMs = (phase.elapsedMs ?? 0) + (at - start.at);
  }

  summary() {
    const programScopeRuns = { enforced: 0, unscoped: 0, requiredUnconfirmed: 0, unknown: 0 };
    for (const state of this.#scope.values()) programScopeRuns[state]++;
    return { providerToolCalls: this.#provider, coreToolResults: this.#host, programScopeRuns, commandTiming: this.#commands,
      reportedBrowserIntervals: this.#intervals, traffic: this.#traffic, documentedAssessments: this.#assessed.size };
  }
}
