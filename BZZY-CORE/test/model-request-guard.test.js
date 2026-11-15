import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { trimRequestBody, requestMedia, ModelRequestGuard, isModelRequestGuardUrl, requestGuardDefaults } from '../src/engine/model-request-guard.js';
import { codexLaunch } from '../src/engine/engines/codex.js';
import { createSession } from '../src/engine/store.js';
import { getProvider } from '../src/engine/providers.js';

const KiB = 1024;
const image = (seed, bytes) => `data:image/png;base64,${String(seed).padEnd(bytes - 22, 'A')}`;
// The exact wire shape captured from Codex 0.165 against a fake Responses
// provider: view_image/MCP screenshots are input_image parts inside a
// function_call_output's `output` array; attached images live in message content.
function codexBody(images, { text = 'x'.repeat(2 * KiB), attached = null } = {}) {
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text },
    ...(attached ? [{ type: 'input_image', image_url: attached }] : [])] }];
  images.forEach((url, index) => {
    input.push({ type: 'function_call', id: `fc_${index}`, name: 'view_image', arguments: JSON.stringify({ path: `shot${index}.png` }), call_id: `call_${index}` });
    input.push({ type: 'function_call_output', id: `fco_${index}`, call_id: `call_${index}`, output: [{ type: 'input_image', image_url: url }] });
  });
  return Buffer.from(JSON.stringify({ model: 'deepseek-flash', stream: true, store: false, input, tool_choice: 'auto' }));
}
const small = { ...requestGuardDefaults, parseBytes: 1, imageHighBytes: 300 * KiB, imageLowBytes: 150 * KiB, maxBodyBytes: 64 * 1024 * KiB };
const kept = body => requestMedia(JSON.parse(body)).length;
const notes = body => JSON.stringify(JSON.parse(body)).match(/BZZY omitted an earlier image/g)?.length || 0;

test('small or unparseable bodies are forwarded byte-for-byte', () => {
  const body = codexBody([image(1, 100 * KiB)]);
  const result = trimRequestBody(body);
  assert.equal(result.body, body); assert.equal(result.changed, false);
  const invalid = Buffer.from('{"input":[' + 'x'.repeat(2 * 1024 * KiB));
  assert.equal(trimRequestBody(invalid).body, invalid);
});

test('the oldest inline media is omitted down to the low-water budget; the newest is kept', () => {
  const urls = [1, 2, 3, 4, 5].map(seed => image(seed, 100 * KiB));
  const body = codexBody(urls, { attached: image(0, 100 * KiB) });
  const result = trimRequestBody(body, { limits: small, state: { omitted: new Set() } });
  assert.equal(result.changed, true);
  const parsed = JSON.parse(result.body);
  // 600 KiB > 300 KiB high-water -> trim oldest until <= 150 KiB: only the newest survives.
  assert.equal(result.keptMedia, 1); assert.equal(result.omitted, 5);
  const last = parsed.input.at(-1);
  assert.equal(last.output[0].image_url, urls[4]);
  // Placeholders keep the item structure and call ids intact.
  assert.equal(parsed.input.filter(item => item.type === 'function_call_output').length, 5);
  assert.deepEqual(parsed.input[0].content[1].type, 'input_text');
  assert.match(parsed.input[2].output[0].text, /BZZY omitted an earlier image \(100 KiB encoded\)/);
  assert.equal(parsed.input[2].call_id, 'call_0');
  assert.ok(result.bodyBytes < 150 * KiB);
});

test('omissions are sticky so the resent prefix only changes when a new batch is trimmed', () => {
  const state = { omitted: new Set() };
  const urls = [1, 2, 3, 4].map(seed => image(seed, 100 * KiB));
  const first = trimRequestBody(codexBody(urls), { limits: small, state });
  assert.equal(first.omitted, 3);
  // One more screenshot: kept bytes (200 KiB) stay under the high-water mark, so
  // nothing new is trimmed, and the earlier omissions are not re-added.
  const second = trimRequestBody(codexBody([...urls, image(5, 100 * KiB)]), { limits: small, state });
  assert.equal(second.omitted, 3); assert.equal(second.newlyOmitted, 0); assert.equal(second.keptMedia, 2);
  const prefix = body => JSON.stringify(JSON.parse(body).input.slice(0, 7));
  assert.equal(prefix(second.body), prefix(first.body));
});

test('a single newest image above the media budget is kept unless the whole-body bound requires it', () => {
  const huge = image(9, 400 * KiB);
  const keptResult = trimRequestBody(codexBody([image(1, 50 * KiB), huge]), { limits: small, state: { omitted: new Set() } });
  assert.equal(keptResult.keptMedia, 1); assert.equal(JSON.parse(keptResult.body).input.at(-1).output[0].image_url, huge);
  const bounded = trimRequestBody(codexBody([image(1, 50 * KiB), huge]), { limits: { ...small, maxBodyBytes: 100 * KiB }, state: { omitted: new Set() } });
  assert.equal(bounded.keptMedia, 0); assert.ok(bounded.bodyBytes <= 100 * KiB);
});

test('a compressed body is decoded only when media must be omitted', () => {
  const body = codexBody([1, 2, 3, 4].map(seed => image(seed, 100 * KiB)));
  const gz = zlib.gzipSync(body);
  const result = trimRequestBody(gz, { limits: small, state: { omitted: new Set() }, contentEncoding: 'gzip' });
  assert.equal(result.decoded, true); assert.equal(kept(result.body), 1);
  const untouched = trimRequestBody(zlib.gzipSync(codexBody([image(1, 10 * KiB)])), { limits: small, state: { omitted: new Set() }, contentEncoding: 'gzip' });
  assert.equal(untouched.changed, false); assert.equal(untouched.decoded, false);
});

async function upstreamServer({ limit = Infinity } = {}) {
  const seen = [];
  const server = http.createServer((request, response) => {
    const chunks = []; request.on('data', chunk => chunks.push(chunk)); request.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ url: request.url, headers: request.headers, body });
      if (body.length > limit) {
        response.writeHead(413, { 'content-type': 'text/plain' });
        response.end('Failed to buffer the request body: length limit exceeded (request_id: test)');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('event: response.created\ndata: {"type":"response.created"}\n\n');
      setTimeout(() => response.end('event: response.completed\ndata: {"type":"response.completed"}\n\n'), 20);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, base: `http://127.0.0.1:${server.address().port}/v1` };
}

function post(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer owner-key', ...headers, 'content-length': body.length } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }));
    });
    request.on('error', reject); request.end(body);
  });
}

function withHome(fn) {
  return async () => {
    const original = process.env.BZZY_HOME;
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bzzy-request-guard-')));
    process.env.BZZY_HOME = path.join(root, 'private');
    try { await fn(root); }
    finally {
      if (original === undefined) delete process.env.BZZY_HOME; else process.env.BZZY_HOME = original;
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

test('the guard forwards ordinary requests unchanged to the fixed upstream path', withHome(async () => {
  const upstream = await upstreamServer();
  const guard = await new ModelRequestGuard(upstream.base).open();
  try {
    assert.equal(isModelRequestGuardUrl(guard.baseUrl + '/responses'), true);
    const body = codexBody([image(1, 50 * KiB)]);
    const result = await post(guard.baseUrl + '/responses?x=1', body);
    assert.equal(result.status, 200); assert.match(result.body, /response\.completed/);
    assert.equal(upstream.seen.length, 1);
    assert.equal(upstream.seen[0].url, '/v1/responses?x=1');
    assert.equal(upstream.seen[0].headers.authorization, 'Bearer owner-key');
    assert.deepEqual(upstream.seen[0].body, body);
    // Only the random guard prefix is served.
    assert.equal((await post(guard.baseUrl.replace(/\/[^/]+$/, '/wrong') + '/responses', body)).status, 404);
    assert.equal(upstream.seen.length, 1);
  } finally { await guard.close(); upstream.server.close(); }
  assert.equal(isModelRequestGuardUrl(guard.baseUrl + '/responses'), false);
}));

test('the guard keeps a vision-heavy request under the media budget before it is sent', withHome(async () => {
  const upstream = await upstreamServer({ limit: 2 * 1024 * KiB });
  const adjustments = [];
  const guard = await new ModelRequestGuard(upstream.base, { limits: { imageHighBytes: 1024 * KiB, imageLowBytes: 512 * KiB }, onAdjust: details => adjustments.push(details) }).open();
  try {
    // The measured failure in miniature: every screenshot is resent each request.
    const body = codexBody(Array.from({ length: 12 }, (_, index) => image(index, 256 * KiB)));
    assert.ok(body.length > 3 * 1024 * KiB);
    const result = await post(guard.baseUrl + '/responses', body);
    assert.equal(result.status, 200);
    assert.equal(upstream.seen.length, 1);
    assert.ok(upstream.seen[0].body.length <= 600 * KiB, `sent ${upstream.seen[0].body.length}`);
    assert.equal(kept(upstream.seen[0].body), 2);
    assert.equal(notes(upstream.seen[0].body), 10);
    assert.equal(adjustments[0].outcome, 'media-trimmed'); assert.equal(adjustments[0].newlyOmitted, 10);
  } finally { await guard.close(); upstream.server.close(); }
}));

test('an upstream 413 is learned, trimmed and retried before the backend sees it', withHome(async () => {
  const upstream = await upstreamServer({ limit: 700 * KiB });
  const adjustments = [];
  const guard = await new ModelRequestGuard(upstream.base, { onAdjust: details => adjustments.push(details) }).open();
  try {
    // Under the default 8 MiB media budget, so the first attempt is untouched
    // and the upstream (a gateway with a smaller cap) rejects it.
    const body = codexBody(Array.from({ length: 4 }, (_, index) => image(index, 240 * KiB)));
    const result = await post(guard.baseUrl + '/responses', body);
    assert.equal(result.status, 200, result.body);
    assert.equal(upstream.seen.length, 2);
    assert.equal(upstream.seen[0].body.length, body.length);
    assert.ok(upstream.seen[1].body.length <= 700 * KiB);
    assert.deepEqual(adjustments.map(entry => entry.outcome), ['upstream-rejected-size', 'retry-trimmed']);
    // The learned size persists for this upstream and tightens a new guard.
    const next = new ModelRequestGuard(upstream.base);
    assert.ok(next.limits.maxBodyBytes <= Math.floor(body.length * 0.75));
    next.agent.destroy();
    // Later requests from the same guard go out trimmed on the first attempt,
    // including bodies below the default 1 MiB parse threshold.
    const later = codexBody(Array.from({ length: 4 }, (_, index) => image(index + 10, 250 * KiB)));
    assert.ok(later.length < requestGuardDefaults.parseBytes && later.length > 700 * KiB);
    const again = await post(guard.baseUrl + '/responses', later);
    assert.equal(again.status, 200); assert.equal(upstream.seen.length, 3);
    assert.ok(upstream.seen[2].body.length <= 700 * KiB);
  } finally { await guard.close(); upstream.server.close(); }
}));

test('a 413 with nothing left to trim is returned once, without re-uploading', withHome(async () => {
  const upstream = await upstreamServer({ limit: 100 * KiB });
  const guard = await new ModelRequestGuard(upstream.base).open();
  try {
    const body = codexBody([], { text: 'y'.repeat(300 * KiB) });
    const result = await post(guard.baseUrl + '/responses', body);
    assert.equal(result.status, 413);
    assert.match(result.body, /Failed to buffer the request body: length limit exceeded/);
    assert.equal(upstream.seen.length, 1);
  } finally { await guard.close(); upstream.server.close(); }
}));

test('API-key Codex launches point the provider at the request guard', withHome(async root => {
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  const provider = getProvider('deepseek'), previous = process.env[provider.envKey];
  process.env[provider.envKey] = 'test-only-key';
  try {
    const session = createSession(provider, cwd, 'deepseek-flash');
    const direct = codexLaunch(provider, session);
    assert.ok(direct.args.includes(`model_providers.bzzy_api.base_url="${provider.baseUrl}"`));
    const guarded = codexLaunch(provider, session, {}, { modelBaseUrl: 'http://127.0.0.1:4567/abc' });
    assert.ok(guarded.args.includes('model_providers.bzzy_api.base_url="http://127.0.0.1:4567/abc"'));
    assert.doesNotMatch(guarded.args.join(' '), /test-only-key/);
  } finally { if (previous === undefined) delete process.env[provider.envKey]; else process.env[provider.envKey] = previous; }
}));

test('network capture forwards guard traffic as unrecorded model traffic', withHome(async root => {
  const { TrafficRecorder } = await import('../src/engine/traffic.js');
  const { listRecords } = await import('../src/engine/database.js');
  const cwd = path.join(root, 'project'); fs.mkdirSync(cwd);
  const provider = getProvider('deepseek'), session = createSession(provider, cwd, 'deepseek-flash');
  const upstream = await upstreamServer();
  const guard = await new ModelRequestGuard(upstream.base).open();
  const events = [];
  const recorder = await new TrafficRecorder(session, provider, { event: (type, data) => events.push({ type, data }) }).open();
  try {
    const proxy = new URL(recorder.env.HTTP_PROXY);
    const body = codexBody([image(1, 20 * KiB)]);
    // Codex honors HTTP_PROXY, so a loopback guard request arrives at the
    // recorder in absolute form like any other proxied HTTP request.
    const result = await new Promise((resolve, reject) => {
      const request = http.request({ host: proxy.hostname, port: proxy.port, method: 'POST', path: guard.baseUrl + '/responses',
        headers: { 'proxy-authorization': 'Basic ' + Buffer.from(`${proxy.username}:${proxy.password}`).toString('base64'),
          authorization: 'Bearer owner-key', 'content-type': 'application/json', 'content-length': body.length } }, response => {
        const chunks = []; response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      request.on('error', reject); request.end(body);
    });
    assert.equal(result.status, 200); assert.match(result.body, /response\.completed/);
    assert.deepEqual(upstream.seen[0].body, body);
    assert.equal(listRecords('traffic').length, 0);
    assert.deepEqual(events.filter(event => event.type.startsWith('network.') && event.type !== 'network.capture'), []);
  } finally { await recorder.close(); await guard.close(); upstream.server.close(); }
}));

async function abruptUpstream({ limit, respond }) {
  const seen = [];
  const server = http.createServer((request, response) => {
    const declared = Number(request.headers['content-length']);
    if (declared > limit) {
      seen.push({ bytes: declared, status: respond ? 413 : 'reset' });
      // Reject before reading the body, then drop the connection mid-upload.
      if (respond) { response.writeHead(413, { 'content-type': 'text/plain', connection: 'close' }); response.end('Failed to buffer the request body: length limit exceeded'); }
      setImmediate(() => request.socket.destroy());
      return;
    }
    const chunks = []; request.on('data', chunk => chunks.push(chunk)); request.on('end', () => {
      seen.push({ bytes: Buffer.concat(chunks).length, status: 200 });
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end('event: response.completed\ndata: {}\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, base: `http://127.0.0.1:${server.address().port}` };
}

for (const respond of [true, false]) {
  test(`a gateway that ${respond ? 'answers 413 early and drops' : 'resets'} a large upload still gets a trimmed retry`, withHome(async () => {
    const upstream = await abruptUpstream({ limit: 2 * 1024 * KiB, respond });
    const guard = await new ModelRequestGuard(upstream.base).open();
    try {
      const body = codexBody(Array.from({ length: 6 }, (_, index) => image(index, 1024 * KiB)));
      const result = await post(guard.baseUrl + '/responses', body);
      assert.equal(result.status, 200, result.body);
      assert.equal(upstream.seen.at(-1).status, 200);
      assert.ok(upstream.seen.at(-1).bytes <= 2 * 1024 * KiB);
      assert.ok(upstream.seen.length <= 3);
    } finally { await guard.close(); upstream.server.closeAllConnections(); upstream.server.close(); }
  }));
}
