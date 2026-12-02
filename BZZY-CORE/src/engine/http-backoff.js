import { digest, getRecord, putRecord, transaction } from './database.js';

// Both Node HTTP and saved traffic records use lowercase header names.
export function responseConstraint(status, headers = {}) {
  if (headers?.['cf-mitigated'] === 'challenge') return 'challenge';
  return status === 429 ? 'rate-limited' : null;
}

export function backoffOwner(session) {
  const seen = new Set();
  while (session.parentSessionId && !seen.has(session.id)) {
    seen.add(session.id);
    const parent = getRecord('session', session.parentSessionId);
    if (!parent) return session.parentSessionId;
    session = parent;
  }
  return session.id;
}

const kind = 'http-backoff';
const key = (owner, url) => digest([owner, url.origin]);

export function activeBackoff(owner, url) {
  const saved = getRecord(kind, key(owner, url));
  return saved && saved.until > Date.now() ? saved : null;
}

export function rememberBackoff(owner, url, reason, retryAfter) {
  const at = Date.now(), value = String(retryAfter ?? '').trim();
  const seconds = /^\d+$/.test(value);
  const requested = seconds ? at + Number(value) * 1000 : Date.parse(value);
  const until = requested > at ? Math.min(requested, 8.64e15) : at + 60_000;
  const id = key(owner, url);
  return transaction(db => {
    const existing = getRecord(kind, id);
    if (existing?.until >= until) return existing;
    return putRecord(kind, id, { sessionId: owner, reason, until }, db);
  });
}
