import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { createHash, randomBytes } from 'node:crypto';
import { getRecord, putRecord, now } from './database.js';

// A provider gateway can cap the serialized request BODY in bytes regardless of
// the token window (DeepSeek's /responses: `413 … Failed to buffer the request
// body: length limit exceeded`, observed near 50 MiB). Codex resends the whole
// history on every request (`store: false`), and inline media lives in that
// history as base64 `input_image` parts. A vision-heavy goal therefore grows the
// body with every screenshot until each request is rejected; a measured hunt
// carried 53 screenshots (48 MB of base64) beside ~3 MB of text. Token
// compaction cannot bound bytes, and rotating the thread after a 413 only resets
// the growth. This loopback guard is the single wire choke point for API-key
// Codex traffic: it bounds the media resent per request before the body leaves
// the host, and on an upstream 413 learns the limit, trims further and retries
// before Codex sees the rejection. Codex keeps its full local history; earlier
// media is omitted from the request only, with a text note in its place.
//
// It forwards to one fixed upstream, adds no credentials (Codex supplies its
// own Authorization header), stores and logs no bodies or headers, and listens
// on loopback only.

const MiB = 1024 * 1024;
export const requestGuardDefaults = Object.freeze({
  // Smaller bodies are forwarded byte-for-byte without parsing.
  parseBytes: 1 * MiB,
  // Inline media resent per request. Above `imageHighBytes`, the oldest media
  // is omitted until at most `imageLowBytes` remain. The gap keeps the request
  // prefix stable between trims so provider prompt caches keep hitting.
  imageHighBytes: 8 * MiB,
  imageLowBytes: 4 * MiB,
  // Whole-body target, well below the ~50 MiB cap observed at DeepSeek. A
  // learned upstream rejection lowers it for that upstream.
  maxBodyBytes: 32 * MiB,
  // Never buffer more than this locally.
  bufferLimitBytes: 512 * MiB,
  retries: 2,
});

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
const activeOrigins = new Set();

export function isModelRequestGuardUrl(value) {
  try { const url = new URL(value); return url.protocol === 'http:' && activeOrigins.has(url.origin); }
  catch { return false; }
}

function mediaSize(part) {
  if (!part || typeof part !== 'object' || Array.isArray(part)) return 0;
  if (part.type === 'input_image') {
    const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
    return typeof url === 'string' && url.startsWith('data:') ? url.length : 0;
  }
  if (part.type === 'input_file' && typeof part.file_data === 'string') return part.file_data.length;
  return 0;
}

function fingerprint(part) {
  const value = part.type === 'input_image' ? (typeof part.image_url === 'string' ? part.image_url : part.image_url.url) : part.file_data;
  return createHash('sha256').update(String(value.length)).update(value.slice(0, 512)).update(value.slice(-512)).digest('hex').slice(0, 24);
}

// Inline media in request order (oldest first), wherever an input item nests it:
// function_call_output/custom_tool_call_output `output` arrays (view_image, MCP
// screenshots) and message `content` arrays (attached images).
export function requestMedia(body) {
  const parts = [];
  if (!Array.isArray(body?.input)) return parts;
  const visit = (value, item, itemIndex, path, depth) => {
    if (depth > 8 || !value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        const bytes = mediaSize(entry);
        if (bytes) parts.push({ container: value, index, bytes, kind: entry.type,
          key: `${item.call_id ?? item.id ?? `#${itemIndex}`}|${path}/${index}|${fingerprint(entry)}` });
        else visit(entry, item, itemIndex, `${path}/${index}`, depth + 1);
      });
      return;
    }
    for (const [key, entry] of Object.entries(value)) if (entry && typeof entry === 'object') visit(entry, item, itemIndex, `${path}/${key}`, depth + 1);
  };
  body.input.forEach((item, index) => { if (item && typeof item === 'object') visit(item, item, index, '', 0); });
  return parts;
}

function placeholder(part) {
  const size = part.bytes >= MiB ? `${(part.bytes / MiB).toFixed(1)} MiB` : `${Math.max(1, Math.round(part.bytes / 1024))} KiB`;
  const what = part.kind === 'input_file' ? 'an earlier file attachment' : 'an earlier image';
  return { type: 'input_text', text: `[BZZY omitted ${what} (${size} encoded) from this request to stay under the provider's request-size limit. The source is unchanged; view it again if you still need it.]` };
}

function decodeBody(buffer, encoding) {
  const value = String(encoding || '').trim().toLowerCase();
  if (!value || value === 'identity') return buffer;
  if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(buffer);
  if (value === 'deflate') return zlib.inflateSync(buffer);
  if (value === 'br') return zlib.brotliDecompressSync(buffer);
  if (value === 'zstd' && typeof zlib.zstdDecompressSync === 'function') return zlib.zstdDecompressSync(buffer);
  throw new Error('unsupported content-encoding');
}

// Pure planning + rewrite. `state.omitted` (Set of media keys) makes omissions
// sticky: once omitted, a media part stays omitted on later requests, so the
// resent prefix changes only when a new batch is trimmed.
export function trimRequestBody(buffer, { state = { omitted: new Set() }, limits = requestGuardDefaults, contentEncoding } = {}) {
  const unchanged = { body: buffer, changed: false, omitted: 0, newlyOmitted: 0, omittedBytes: 0, keptMedia: 0, keptMediaBytes: 0, originalBytes: buffer.length, bodyBytes: buffer.length, decoded: false };
  // `bodyBytes` is what goes on the wire; a decoded rewrite is compared by it.
  if (buffer.length <= limits.parseBytes && !contentEncoding) return unchanged;
  // Media cannot exceed the body: with nothing omitted yet and a body inside both
  // budgets, there is nothing to trim, so skip the parse.
  if (!contentEncoding && !state.omitted.size && buffer.length <= Math.min(limits.imageHighBytes, limits.maxBodyBytes)) return unchanged;
  let source = buffer, decoded = false;
  if (contentEncoding && !/^\s*identity\s*$/i.test(contentEncoding)) {
    // An encoded body is rewritten (and sent decoded) only if media is omitted.
    try { source = decodeBody(buffer, contentEncoding); decoded = true; } catch { return unchanged; }
    if (source.length <= limits.parseBytes) return unchanged;
  }
  let body;
  try { body = JSON.parse(source.toString('utf8')); } catch { return unchanged; }
  const parts = requestMedia(body);
  const omit = new Set();
  parts.forEach((part, index) => { if (state.omitted.has(part.key)) omit.add(index); });
  const previouslyOmitted = omit.size;
  const saving = part => part.bytes - Buffer.byteLength(JSON.stringify(placeholder(part))) + 40;
  let keptBytes = parts.reduce((sum, part, index) => omit.has(index) ? sum : sum + part.bytes, 0);
  const newest = parts.findLastIndex((_, index) => !omit.has(index));
  if (keptBytes > limits.imageHighBytes) {
    // The newest media part is what the model just asked to see; the media
    // budget never omits it. Only the whole-body bound below can.
    for (let index = 0; index < parts.length && keptBytes > limits.imageLowBytes; index++) {
      if (omit.has(index) || index === newest) continue;
      omit.add(index); keptBytes -= parts[index].bytes;
    }
  }
  let estimate = source.length - [...omit].reduce((sum, index) => sum + saving(parts[index]), 0);
  for (let index = 0; index < parts.length && estimate > limits.maxBodyBytes; index++) {
    if (omit.has(index)) continue;
    omit.add(index); keptBytes -= parts[index].bytes; estimate -= saving(parts[index]);
  }
  if (!omit.size) return { ...unchanged, keptMedia: parts.length, keptMediaBytes: keptBytes };
  let omittedBytes = 0;
  // Replace from the end so earlier indexes in a shared array stay valid.
  for (const index of [...omit].sort((a, b) => b - a)) {
    const part = parts[index];
    part.container[part.index] = placeholder(part); omittedBytes += part.bytes;
    state.omitted.add(part.key);
  }
  if (state.omitted.size > 8192) for (const key of [...state.omitted].slice(0, state.omitted.size - 8192)) state.omitted.delete(key);
  const rewritten = Buffer.from(JSON.stringify(body));
  return { body: rewritten, changed: true, omitted: omit.size, newlyOmitted: omit.size - previouslyOmitted, omittedBytes, keptMedia: parts.length - omit.size, keptMediaBytes: Math.max(0, keptBytes),
    originalBytes: buffer.length, bodyBytes: rewritten.length, decoded };
}

function limitRecordId(upstream) { return createHash('sha256').update(upstream.origin + upstream.pathname).digest('hex'); }

export class ModelRequestGuard {
  constructor(baseUrl, { limits = {}, onAdjust = () => {} } = {}) {
    this.upstream = new URL(baseUrl);
    if (!['http:', 'https:'].includes(this.upstream.protocol) || this.upstream.username || this.upstream.password) throw new Error('Unsupported model provider URL.');
    this.limits = { ...requestGuardDefaults, ...limits };
    this.onAdjust = onAdjust;
    this.state = { omitted: new Set() };
    this.token = randomBytes(12).toString('hex');
    this.sockets = new Set();
    this.agent = new (this.upstream.protocol === 'https:' ? https : http).Agent({ keepAlive: true, maxSockets: 16 });
    try {
      const learned = getRecord('provider-request-limit', limitRecordId(this.upstream));
      // A learned limit is evidence about one gateway at one time; re-learn it
      // after two weeks rather than shrinking requests forever.
      const fresh = Date.now() - Date.parse(learned?.learnedAt || '') < 14 * 24 * 3600 * 1000;
      if (fresh && Number.isSafeInteger(learned.rejectedBodyBytes) && learned.rejectedBodyBytes > 64 * 1024) this.learn(learned.rejectedBodyBytes, { persist: false });
    } catch { /* A missing store only means no learned limit yet. */ }
  }

  get baseUrl() { return `${this.origin}/${this.token}`; }

  async open() {
    this.server = http.createServer((request, response) => this.handle(request, response).catch(() => {
      if (!response.headersSent) { response.writeHead(502, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'BZZY request guard failed to forward the request.', type: 'bzzy_request_guard' } })); }
      else response.destroy();
    }));
    this.server.on('connection', socket => { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)); socket.on('error', () => {}); });
    // Model streams can pause for minutes while reasoning; only the request
    // upload is time-bounded by Node's defaults.
    this.server.timeout = 0; this.server.keepAliveTimeout = 30000;
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    // Active backend connections keep the process alive; the idle listener never does.
    this.server.unref();
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
    activeOrigins.add(this.origin);
    return this;
  }

  learn(rejectedBytes, { persist = true } = {}) {
    const known = this.rejectedBodyBytes;
    if (known && known <= rejectedBytes) return;
    this.rejectedBodyBytes = rejectedBytes;
    const maxBodyBytes = Math.max(64 * 1024, Math.floor(rejectedBytes * 0.75));
    // Bodies below the parse threshold are never inspected, so it must fall
    // with the learned cap or a just-under-threshold body would 413 again.
    this.limits = { ...this.limits, maxBodyBytes: Math.min(this.limits.maxBodyBytes, maxBodyBytes),
      parseBytes: Math.min(this.limits.parseBytes, Math.floor(maxBodyBytes / 8)),
      imageHighBytes: Math.min(this.limits.imageHighBytes, Math.floor(maxBodyBytes / 4)),
      imageLowBytes: Math.min(this.limits.imageLowBytes, Math.floor(maxBodyBytes / 8)) };
    if (persist) try {
      putRecord('provider-request-limit', limitRecordId(this.upstream), { version: 1, origin: this.upstream.origin, rejectedBodyBytes: rejectedBytes, learnedAt: now() });
    } catch { /* Learning is an optimization; forwarding never depends on it. */ }
  }

  target(request) {
    const incoming = new URL(request.url, 'http://guard.invalid');
    const prefix = `/${this.token}`;
    if (incoming.pathname !== prefix && !incoming.pathname.startsWith(prefix + '/')) return null;
    const url = new URL(this.upstream.href);
    url.pathname = this.upstream.pathname.replace(/\/+$/, '') + incoming.pathname.slice(prefix.length);
    url.search = incoming.search;
    return url;
  }

  async handle(request, response) {
    const url = this.target(request);
    if (!url) { response.writeHead(404); response.end(); request.resume(); return; }
    const chunks = []; let size = 0, overflow = false;
    await new Promise((resolve, reject) => {
      request.on('data', chunk => { size += chunk.length; if (size > this.limits.bufferLimitBytes) { overflow = true; request.destroy(); resolve(); } else chunks.push(chunk); });
      request.on('end', resolve); request.on('error', reject);
      request.on('close', () => { if (!request.complete && !overflow) reject(new Error('client closed the request')); });
    });
    if (overflow) { response.writeHead(413, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'Request body exceeds the local BZZY request guard buffer.', type: 'bzzy_request_guard' } })); return; }
    const original = Buffer.concat(chunks);
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) if (!hopByHop.has(key)) headers[key] = value;
    const trimmable = request.method === 'POST' && original.length > 0;
    // Strategy 0: media budget + whole-body target. 1: the same after learning
    // the rejected size (tighter limits). 2: omit all inline media.
    let strategy = 0, rejected = null, lastBytes = Infinity;
    while (strategy <= Math.min(2, this.limits.retries)) {
      // A retry parses any size: the learned cap may be below the parse threshold.
      const limits = strategy === 0 ? this.limits : strategy === 1 ? { ...this.limits, parseBytes: 0 }
        : { ...this.limits, parseBytes: 0, imageHighBytes: 0, imageLowBytes: 0, maxBodyBytes: 0 };
      const plan = trimmable ? trimRequestBody(original, { state: this.state, limits, contentEncoding: headers['content-encoding'] })
        : { body: original, changed: false, omitted: 0, originalBytes: original.length, bodyBytes: original.length };
      if (plan.bodyBytes >= lastBytes) { strategy += 1; continue; }
      const outgoing = { ...headers };
      if (plan.decoded) delete outgoing['content-encoding'];
      if (plan.newlyOmitted || strategy) this.report({ outcome: strategy ? 'retry-trimmed' : 'media-trimmed', ...plan, limits });
      const upstream = await this.send(url, request.method, outgoing, plan.body, response);
      if (!upstream) return;
      if (upstream.uploadReset) {
        this.learn(plan.bodyBytes, { persist: false });
        this.report({ outcome: 'upstream-reset-during-upload', ...plan, limits });
        rejected ||= { statusCode: 502, headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ error: { message: `${url.origin} closed the connection while receiving a ${plan.bodyBytes}-byte request body.`, type: 'bzzy_request_guard' } })) };
        lastBytes = plan.bodyBytes; strategy += 1; continue;
      }
      if (upstream.statusCode !== 413 || !trimmable) { this.relay(upstream, response); return; }
      // Keep the (small) rejection so it can be returned without re-uploading.
      rejected = await this.collect(upstream);
      this.learn(plan.bodyBytes);
      this.report({ outcome: 'upstream-rejected-size', ...plan, limits });
      lastBytes = plan.bodyBytes; strategy += 1;
    }
    // Nothing smaller can be sent: return the provider's rejection so the
    // backend records it and BZZY's request_too_large recovery takes over.
    if (!rejected) { response.writeHead(502, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'BZZY request guard could not forward the request.', type: 'bzzy_request_guard' } })); return; }
    response.writeHead(rejected.statusCode, { ...rejected.headers, 'content-length': rejected.body.length });
    response.end(rejected.body);
  }

  relay(upstream, response) {
    response.writeHead(upstream.statusCode, Object.fromEntries(Object.entries(upstream.headers).filter(([key]) => !hopByHop.has(key) || key === 'content-length')));
    upstream.on('error', () => response.destroy());
    upstream.pipe(response);
    response.on('close', () => { if (!response.writableFinished) upstream.destroy(); });
  }

  collect(upstream) {
    return new Promise(resolve => {
      const chunks = []; let size = 0;
      const done = () => resolve({ statusCode: upstream.statusCode, body: Buffer.concat(chunks),
        headers: Object.fromEntries(Object.entries(upstream.headers).filter(([key]) => !hopByHop.has(key))) });
      upstream.on('data', chunk => { if (size < 65536) { chunks.push(chunk); size += chunk.length; } });
      upstream.on('end', done); upstream.on('error', done); upstream.on('aborted', done);
    });
  }

  send(url, method, headers, body, response) {
    return new Promise(resolve => {
      let received = false;
      const outgoing = (url.protocol === 'https:' ? https : http).request(url, { method, agent: this.agent,
        headers: { ...headers, host: url.host, 'content-length': body.length } }, incoming => { received = true; resolve(incoming); });
      // Keep-alive reuses sockets across requests; register each one once.
      outgoing.on('socket', socket => {
        if (this.sockets.has(socket)) return;
        this.sockets.add(socket); socket.once('close', () => this.sockets.delete(socket));
      });
      outgoing.on('error', error => {
        // A gateway may answer 413 before reading the whole body and then close
        // the socket; once a response arrived, its own stream reports the rest.
        if (received) return;
        // A reset while a large body is still uploading is treated as a probable
        // size rejection: retried smaller, never persisted as a learned limit.
        if (['EPIPE', 'ECONNRESET'].includes(error.code) && !outgoing.writableFinished && body.length > MiB) { resolve({ uploadReset: true }); return; }
        if (!response.headersSent) {
          response.writeHead(502, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: `BZZY request guard could not reach ${url.origin}: ${error.code || error.message}`, type: 'bzzy_request_guard' } }));
        } else response.destroy();
        resolve(null);
      });
      const abandon = () => { if (!response.writableFinished) outgoing.destroy(); };
      response.on('close', abandon);
      outgoing.on('close', () => response.off('close', abandon));
      outgoing.end(body);
    });
  }

  report(details) {
    try {
      this.onAdjust({ outcome: details.outcome, omitted: details.omitted || 0, newlyOmitted: details.newlyOmitted || 0, omittedBytes: details.omittedBytes || 0,
        keptMedia: details.keptMedia || 0, keptMediaBytes: details.keptMediaBytes || 0, originalBytes: details.originalBytes, bodyBytes: details.bodyBytes,
        maxBodyBytes: details.limits?.maxBodyBytes, rejectedBodyBytes: this.rejectedBodyBytes || null });
    } catch { /* Reporting never changes forwarding. */ }
  }

  async close() {
    if (this.origin) activeOrigins.delete(this.origin);
    this.agent.destroy();
    for (const socket of this.sockets) socket.destroy();
    if (this.server) await new Promise(resolve => this.server.close(() => resolve()));
    this.server = null;
  }
}
