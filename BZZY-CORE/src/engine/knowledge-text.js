import { sharedSecrets, assertShareText } from './share-bundle-policy.js';

const secretAssignment = /\b(password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|cookie|authorization)["']?\s*[:=]\s*["']?[^\s"'<>]+/gi;

export function cleanKnowledgeText(value, maximum = 6000) {
  if (typeof value !== 'string') return '';
  let text = value.replace(/<(?:think|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|analysis|reasoning)>|$)/gi, '')
    .replace(/\b(password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|cookie|authorization)["']?\s*[:=]\s*(?:"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$))/gi, '$1=<redacted>')
    .replace(/\u0000/g, '').replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '<redacted authentication>')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/gi, '$1<redacted authentication>@')
    .replace(secretAssignment, '$1=<redacted>')
    .replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)/g, '<redacted private key>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, '<redacted credential>');
  for (const secret of sharedSecrets()) text = text.split(secret).join('<redacted credential>');
  return text.slice(0, maximum);
}
export function cleanKnowledgeValue(value) {
  if (typeof value === 'string') return cleanKnowledgeText(value);
  if (Array.isArray(value)) return value.slice(0, 100).map(cleanKnowledgeValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !/^(?:backendHomes|backendProcess|engineHome|credentials|accountBindings|ownerToken|privateKey|reasoning|analysis|chainOfThought|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|cookie|authorization|sourcePins|dependencySnapshot|dependencyValues)$/i.test(key))
    .map(([key, item]) => [key, cleanKnowledgeValue(item)]));
  return value;
}

// ---- Restatement of knowledge that already exists --------------------------
// Derived knowledge is restated, never repeated verbatim. A review that is
// shown "Interactive challenge loops should have a small fixed round or time
// budget" proposes "Give repeated interactive challenge attempts a small round
// or time budget", so every exact-digest check passes and a second record is
// stored. On a real three-day engagement that turned 12 distinct conclusions
// into 63 memories and 5 procedures into 26 staged candidates, and the brief
// then spent its whole budget on one idea restated thirteen times.
//
// Comparing content words catches the restatement while keeping genuinely
// different claims apart. This only ever decides whether to store or deliver a
// SECOND copy of a claim. It never merges, rewrites or retires a record that
// already exists, never changes a truth state, and never applies to an
// owner's or a model's own explicit `remember`.
const restatementIgnored = new Set(['that', 'this', 'with', 'from', 'their', 'there', 'these', 'those', 'them', 'they', 'then', 'than', 'when', 'what', 'which', 'while', 'where', 'whether',
  'have', 'has', 'had', 'been', 'being', 'does', 'did', 'done', 'into', 'onto', 'over', 'under', 'only', 'also', 'both', 'each', 'more', 'most', 'some', 'such', 'same', 'other', 'another',
  'should', 'would', 'could', 'must', 'will', 'shall', 'may', 'can', 'because', 'before', 'after', 'until', 'without', 'within', 'about', 'against', 'between', 'through', 'during',
  'treat', 'keep', 'make', 'take', 'give', 'used', 'using', 'use', 'very', 'much', 'many', 'just', 'even', 'still', 'rather', 'instead', 'always', 'never', 'does']);
// "no valid verdict" and "no valid verdicts" are the same claim, and a plural
// alone should not defeat the comparison, so a trailing plural -s is folded.
const singular = token => token.length >= 5 && token.endsWith('s') && !token.endsWith('ss') ? token.slice(0, -1) : token;
// Any token carrying a digit is kept whatever its length, because that is
// usually the whole distinction: HTTP 401 and 403, a port, a version, a status
// code or an identifier must never read as the same claim.
export function knowledgeContentTokens(value) {
  return new Set((String(value ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter(token => (/\d/.test(token) || token.length >= 4) && !restatementIgnored.has(token)).map(singular));
}
// True when `candidate` says what `existing` already says. Short statements
// carry too few content words for an overlap ratio to mean anything, so they
// must match exactly once normalized.
//
// Two measures, because restatements vary in length as well as wording. Overlap
// (Jaccard) catches an equal-length reword; containment catches a shorter
// restatement of a longer claim, whose extra words would otherwise dilute the
// overlap below any safe threshold. Both thresholds were measured against the
// 63 lessons a real three-day engagement stored: they collapse it to 28 with no
// pair of genuinely different claims merged. Deliberately conservative — an
// unmerged duplicate is noise, a wrongly merged claim is lost knowledge.
export const restatementOverlap = 0.5, restatementContainment = 0.75;
export function restatesKnowledge(candidate, existing, { overlap = restatementOverlap, containment = restatementContainment } = {}) {
  const left = knowledgeContentTokens(candidate), right = knowledgeContentTokens(existing);
  if (!left.size || !right.size) return false;
  // Numbers decide the claim, and one differing token among many still scores
  // as a restatement by ratio, so they are compared exactly rather than
  // weighed: HTTP 401 and 403, two ports or two versions are never the same
  // claim. Differing numbers keep both records, which is the safe direction.
  const digits = tokens => [...tokens].filter(token => /\d/.test(token)).sort().join(' ');
  if (digits(left) !== digits(right)) return false;
  if (left.size < 6 || right.size < 6) return left.size === right.size && [...left].every(token => right.has(token));
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared / (left.size + right.size - shared) >= overlap || shared / Math.min(left.size, right.size) >= containment;
}

export function assertKnowledgeText(value, maximum = 12000) {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw new Error('Knowledge text must be bounded plain text.');
  assertShareText(value, sharedSecrets());
  const quoted = [...value.matchAll(/\b(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|cookie|authorization)["']?\s*[:=]\s*(?:"((?:\\[\s\S]|[^"\\])*)(?:"|$)|'((?:\\[\s\S]|[^'\\])*)(?:'|$))/gi)];
  if (quoted.some(match => !/^\s*(?:<redacted(?:[^>]*)>|\[redacted\])\s*$/i.test(match[1] ?? match[2])) || /\b(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|cookie|authorization)["']?\s*[:=]\s*["']?(?!<)[^\s"'<>]+/i.test(value)
    || /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i.test(value)
    || /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+(?::[^\s/@]*)?@/i.test(value)
    || /<(?:think|analysis|reasoning)\b/i.test(value)) throw new Error('Knowledge cannot contain authentication bindings or private reasoning.');
  return value.trim();
}
