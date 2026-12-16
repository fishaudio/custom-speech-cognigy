'use strict';

const {test, before, after, beforeEach, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const {createApp, createLogger} = require('../server');
const fish = require('../../../lib/tts/fish');

const apiKey = 'caller-test-marker';
const authorization = 'Bearer ' + apiKey;
const text = 'utterance-test-marker';
const model = 'future.model-test-marker';
const referenceId = 'reference-test-marker';
const voice = model + ':' + referenceId;
const language = 'en-x-test-marker';
const valid = {text, voice, language, type: 'text'};
const trace = 'safe_trace-42';
const upstreamError = 'upstream-detail-marker';
const first = Buffer.from([0, 1, 255, 127]);
const second = Buffer.from([128, 255]);
const budget = fish._getInFlightBufferBytes;
const records = [];
const calls = [];
let upstreamUrl, origin, respond, intercept;
const config = ['FISH_URL', 'FISH_MODEL', 'FISH_TIMEOUT_MS', 'FISH_STREAM_TIMEOUT_MS',
  'FISH_MAX_BUFFER_BYTES', 'FISH_MAX_TOTAL_BUFFER_BYTES', 'LOGLEVEL'];
const saved = new Map(config.map((name) => [name, process.env[name]]));

const upstream = http.createServer(async(req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  calls.push({url: req.url, method: req.method, headers: req.headers, body: raw && JSON.parse(raw)});
  res.setHeader('x-fish-trace-id', trace);
  if (req.url === '/redirect-target') return res.end(first);
  respond(res);
});

async function listen(server) {
  server.listen(0, 'localhost');
  await once(server, 'listening');
  return 'http://localhost:' + server.address().port;
}

async function until(condition) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for ' + condition);
    await delay(5);
  }
}

const service = http.createServer();
before(async() => {
  process.env.LOGLEVEL = 'info';
  const logger = createLogger({write: (line) => records.push(JSON.parse(line))});
  const app = createApp(logger);
  service.on('request', (req, res) => {
    intercept?.(req, res);
    app(req, res);
  });
  upstreamUrl = await listen(upstream);
  origin = await listen(service);
});

beforeEach(() => {
  for (const name of config) delete process.env[name];
  process.env.FISH_URL = upstreamUrl + '/v1/tts';
  calls.length = 0;
  respond = (res) => res.end(first);
  intercept = undefined;
});

afterEach(async() => {
  await until(() => budget() === 0);
});

after(async() => {
  for (const server of [service, upstream]) {
    if (!server.listening) continue;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function request(path, options = {}) {
  return fetch(origin + path, {signal: AbortSignal.timeout(5000), ...options});
}

function post(body = valid, auth = authorization, path = '/synthesize/fish') {
  const form = body instanceof URLSearchParams;
  const headers = {'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json'};
  if (auth !== null) headers.Authorization = auth;
  return request(path, {
    method: 'POST', headers,
    body: form || typeof body === 'string' ? body : JSON.stringify(body)
  });
}

async function expectError(response, status, error) {
  assert.equal(response.status, status);
  const body = await response.json();
  if (error !== undefined) assert.deepEqual(body, {error});
  else assert.equal(typeof body.error, 'string');
}

function assertWav(bytes, pcm, streaming, rate = 8000) {
  assert.equal(bytes.length, 44 + pcm.length);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(4), streaming ? 0xFFFFFFFF : 36 + pcm.length);
  assert.equal(bytes.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(bytes.readUInt32LE(16), 16);
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt32LE(24), rate);
  assert.equal(bytes.readUInt32LE(28), rate * 2);
  assert.equal(bytes.readUInt16LE(32), 2);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.toString('ascii', 36, 40), 'data');
  assert.equal(bytes.readUInt32LE(40), streaming ? 0xFFFFFFFF : pcm.length);
  assert.deepEqual(bytes.subarray(44), pcm);
}

function assertAudioHeaders(response, streaming, size) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  assert.equal(response.headers.get('content-length'), streaming ? null : String(44 + size));
  if (streaming) assert.equal(response.headers.get('transfer-encoding'), 'chunked');
}

async function readAudio(response, streaming, pcm = first, rate = 8000) {
  assertAudioHeaders(response, streaming, pcm.length);
  assertWav(Buffer.from(await response.arrayBuffer()), pcm, streaming, rate);
}

async function readFirst(reader) {
  const chunks = [];
  let length = 0;
  while (length < 44 + first.length) {
    const {done, value} = await reader.read();
    assert.equal(done, false);
    chunks.push(value);
    length += value.byteLength;
  }
  assertWav(Buffer.concat(chunks), first, true);
}

test('health check has no ETag or framework header', async() => {
  const response = await request('/healthz');
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('etag'), false);
  assert.equal(response.headers.has('x-powered-by'), false);
  assert.deepEqual(await response.json(), {status: 'ok'});
});

test('other providers, STT, root and GET synthesis are unavailable', async() => {
  for (const path of ['/synthesize/google', '/synthesize/elevenlabs']) {
    await expectError(await request(path, {method: 'POST'}), 404, 'not found');
  }
  for (const path of ['/', '/transcribe/google', '/synthesize/fish']) {
    await expectError(await request(path), 404, 'not found');
  }
  assert.equal(calls.length, 0);
});

test('invalid credentials never reach the upstream', async() => {
  const message = 'missing fish audio api key: set it as the api key on the custom speech credential';
  for (const auth of [null, 'Basic ' + apiKey, 'Bearer', 'Bearer    ', 'Bearer a\tb']) {
    await expectError(await post(valid, auth), 401, message);
  }
  // The HTTP parser rejects these bytes before Express. Exercise the route guard directly.
  for (const char of ['\r', '\n', '\x00', '\x1f', '\x7f']) {
    intercept = (req) => { req.headers.authorization = authorization + char + 'suffix'; };
    await expectError(await post(), 401, message);
  }
  assert.equal(calls.length, 0);
});

test('caller key is forwarded with a canonical Bearer prefix and extras are ignored', async() => {
  const body = {...valid, pitch: 1.1, nested: {debug: true}, model: 'ignored', format: 'wav'};
  await readAudio(await post(body, 'bearer   ' + apiKey + ' ', '/synthesize/fish?debug=query-marker'), false);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, '/v1/tts');
  assert.equal(call.headers.authorization, authorization);
  assert.equal(call.headers.model, model);
  assert.equal(call.headers['content-type'], 'application/json');
  assert.deepEqual(call.body, {text, reference_id: referenceId, language, format: 'pcm', sample_rate: 8000});
});

test('invalid input and unsafe model headers fail without forwarding', async() => {
  for (const body of [{}, {text}, {voice}, {text: 1, voice}, {text, voice: []}, {text: '', voice}, {text, voice: ''}]) {
    await expectError(await post(body), 400, 'text and voice are required and must be strings');
  }
  for (const type of ['ssml', 'SSML']) {
    await expectError(await post({...valid, type}), 400, 'fish audio does not support ssml input');
  }
  for (const patch of [
    {type: false}, {voice: 's3-pro:'}, {voice: 'bad model:id'}, {voice: 'bad\r\nheader:id'},
    {voice: '模型:id'}, {voice: 'x'.repeat(129) + ':id'}, {language: 42}, {language: 'é'.repeat(33)},
    ...[0, -8000, 7999, 8000.5, 48001, 999999, 'abc', [8000], {toString: 0}].map((sample_rate) => ({sample_rate}))
  ]) {
    await expectError(await post({...valid, ...patch}), 400);
  }
  process.env.FISH_MODEL = 'not valid';
  await expectError(await post({text, voice: referenceId}), 400);
  assert.equal(calls.length, 0);
});

test('parser errors have fixed responses and never reach the upstream', async() => {
  await expectError(await post('{"text":"invalid-body-marker"'), 400, 'invalid json body');
  await expectError(await post({...valid, extra: 'x'.repeat(65536)}), 413, 'request body too large');
  await expectError(await post(new URLSearchParams({...valid, extra: 'x'.repeat(65536)})), 413, 'request body too large');
  const unsupported = await request('/synthesize/fish', {
    method: 'POST', headers: {authorization, 'Content-Type': 'application/json', 'Content-Encoding': 'unknown'},
    body: JSON.stringify(valid)
  });
  await expectError(unsupported, 500, 'internal server error');
  assert.equal(calls.length, 0);
});

test('bare ID, first colon, optional fields, dynamic model and form bodies', async() => {
  await readAudio(await post({text, voice: referenceId}), false);
  assert.equal(calls[0].headers.model, 's3-pro');
  assert.equal(calls[0].body.reference_id, referenceId);
  assert.equal(calls[0].body.language, null);
  process.env.FISH_MODEL = model;
  await readAudio(await post({text, voice: ':' + referenceId, type: null, language: ''}), false);
  assert.equal(calls[1].headers.model, model);
  assert.equal(calls[1].body.reference_id, ':' + referenceId);
  assert.equal(calls[1].body.language, null);
  await readAudio(await post({...valid, voice: voice + ':suffix', language: null}), false);
  assert.equal(calls[2].body.reference_id, referenceId + ':suffix');
  assert.equal(calls[2].body.language, null);
  await readAudio(await post(new URLSearchParams({...valid, extra: 'ignored'})), false);
  assert.equal(calls[3].headers.model, model);
  assert.equal(calls[3].body.text, text);
  await readAudio(await post(new URLSearchParams({...valid, sample_rate: '16000'})), true, first, 16000);
  assert.equal(calls[4].body.sample_rate, 16000);
});

test('streaming selection uses field presence, with integer or string rates', async() => {
  for (const sample_rate of ['8000', 16000, null, '', 48000]) {
    const rate = Number(sample_rate) || 8000;
    await readAudio(await post({...valid, sample_rate, language: 'é'.repeat(32), extra: 1}), true, first, rate);
    assert.equal(calls.at(-1).body.sample_rate, rate);
    assert.equal(calls.at(-1).body.language, 'é'.repeat(32));
  }
  await readAudio(await post({...valid, encoding: null}), true);
});

test('buffered WAV preserves multiple chunks and releases exactly the reserved bytes', async() => {
  let held;
  respond = (res) => { held = res; res.write(first); };
  process.env.FISH_MAX_BUFFER_BYTES = String(first.length + second.length);
  const pending = post();
  await until(() => budget() === first.length);
  held.end(second);
  await readAudio(await pending, false, Buffer.concat([first, second]));
  assert.equal(budget(), 0);
});

test('first PCM reaches the streaming client before the second chunk is produced', async() => {
  let held;
  process.env.FISH_MAX_BUFFER_BYTES = '1';
  process.env.FISH_MAX_TOTAL_BUFFER_BYTES = '1';
  respond = (res) => { held = res; res.write(first); };
  const response = await post({...valid, encoding: 'linear16'});
  assertAudioHeaders(response, true);
  const reader = response.body.getReader();
  await readFirst(reader);
  assert.equal(budget(), 0);
  held.end(second);
  const rest = [];
  for (;;) {
    const {done, value} = await reader.read();
    if (done) break;
    rest.push(value);
  }
  assert.deepEqual(Buffer.concat(rest), second);
});

test('empty or absent bodies fail before sending WAV headers in either mode', async() => {
  for (const status of [200, 204]) {
    respond = (res) => res.writeHead(status).end();
    for (const body of [valid, {...valid, sample_rate: 8000}]) {
      await expectError(await post(body), 502, 'upstream returned empty audio');
      assert.equal(records.at(-1).error_code, 'upstream_empty');
    }
  }
});

test('empty stream chunks neither start audio nor count as PCM', async(t) => {
  // An HTTP server cannot transmit a zero-sized data chunk without ending chunked transfer.
  const fetchHttp = global.fetch;
  let audio = [];
  t.mock.method(global, 'fetch', (url, options) => {
    if (String(url) !== process.env.FISH_URL) return fetchHttp(url, options);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array());
        for (const chunk of audio) {
          controller.enqueue(chunk);
          controller.enqueue(new Uint8Array());
        }
        controller.close();
      }
    }));
  });
  await expectError(await post({...valid, encoding: 'linear16'}), 502, 'upstream returned empty audio');
  audio = [first, second];
  await readAudio(await post(), false, Buffer.concat(audio));
  await readAudio(await post({...valid, encoding: 'linear16'}), true, Buffer.concat(audio));
});

test('all redirects are blocked, including method-preserving and bodyless responses', async() => {
  for (const status of [300, 302, 304, 307, 308, 399]) {
    respond = (res) => res.writeHead(status, {location: upstreamUrl + '/redirect-target'}).end(upstreamError);
    await expectError(await post(), 502, 'upstream redirect not allowed');
    assert.equal(records.at(-1).error_code, 'upstream_redirect_blocked');
  }
  assert.equal(calls.length, 6);
  assert.equal(calls.filter((call) => call.url === '/redirect-target').length, 0);
});

test('a redirect with an unfinished response body is cancelled immediately', async() => {
  let held;
  respond = (res) => {
    held = res;
    res.writeHead(307, {location: upstreamUrl + '/redirect-target'}).write(upstreamError);
  };
  await expectError(await post(), 502, 'upstream redirect not allowed');
  await until(() => held.destroyed);
  assert.equal(calls.length, 1);
});

test('upstream error status and message reach only the caller, with safe trace metadata', async() => {
  for (const status of [401, 402, 429, 503]) {
    respond = (res) => res.writeHead(status, {'x-fish-error-code': 'billing.test-1'}).end(JSON.stringify({message: upstreamError}));
    await expectError(await post(), status, upstreamError);
    const log = records.at(-1);
    assert.equal(log.error_code, 'upstream_error');
    assert.equal(log.upstream_status, status);
    assert.equal(log.fish_trace_id, trace);
    assert.equal(log.fish_error_code, 'billing.test-1');
  }
});

test('error body reads stop at 512 bytes and unsafe upstream headers are dropped', async() => {
  let held;
  respond = (res) => {
    held = res;
    res.writeHead(429, {'x-fish-trace-id': 'unsafe marker', 'x-fish-error-code': 'x'.repeat(65)});
    res.write(upstreamError.padEnd(512, 'x'));
  };
  await expectError(await post(), 429, upstreamError.padEnd(256, 'x'));
  await until(() => held.destroyed);
  const log = records.at(-1);
  assert.equal(log.fish_trace_id, undefined);
  assert.equal(log.fish_error_code, undefined);
});

test('TTFA includes the wait after upstream headers, in both modes', async() => {
  process.env.FISH_TIMEOUT_MS = '200';
  for (const body of [valid, {...valid, encoding: 'linear16'}]) {
    let held;
    respond = (res) => { held = res; res.flushHeaders(); };
    await expectError(await post(body), 504, 'fish request timed out');
    await until(() => held?.destroyed);
    assert.equal(records.at(-1).error_code, 'ttfa_timeout');
    assert.equal(records.at(-1).timed_out, true);
  }
});

test('the first PCM stops the TTFA timer while buffering continues', async() => {
  let held;
  process.env.FISH_TIMEOUT_MS = '200';
  respond = (res) => { held = res; res.write(first); };
  const pending = post();
  await until(() => budget() === first.length);
  await delay(250);
  held.end(second);
  await readAudio(await pending, false, Buffer.concat([first, second]));
});

test('total timeout truncates an active stream and cancels synthesis', async() => {
  process.env.FISH_STREAM_TIMEOUT_MS = '350';
  let held;
  respond = (res) => { held = res; res.write(first); };
  const response = await post({...valid, encoding: 'linear16'});
  const reader = response.body.getReader();
  await readFirst(reader);
  await assert.rejects(reader.read());
  await until(() => held.destroyed);
  const log = records.at(-1);
  assert.equal(log.status, 200);
  assert.equal(log.error_code, 'stream_timeout');
  assert.equal(log.timed_out, true);
  assert.equal(log.hung_up, false);
});

test('total timeout while buffering returns 504 and frees the reservation', async() => {
  process.env.FISH_STREAM_TIMEOUT_MS = '350';
  respond = (res) => res.write(first);
  const pending = post();
  await until(() => budget() === first.length);
  await expectError(await pending, 504, 'fish request timed out');
  assert.equal(budget(), 0);
  assert.equal(records.at(-1).error_code, 'stream_timeout');
});

test('client hangup immediately cancels streaming and is logged at info level', async() => {
  let held;
  respond = (res) => { held = res; res.write(first); };
  const response = await post({...valid, sample_rate: 8000});
  const reader = response.body.getReader();
  await readFirst(reader);
  await reader.cancel();
  await until(() => held.destroyed);
  const log = records.at(-1);
  assert.equal(log.hung_up, true);
  assert.equal(log.severity, 'INFO');
  assert.equal(log.timed_out, false);
});

test('buffered client hangup releases bytes and closes the upstream', async() => {
  let held;
  respond = (res) => { held = res; res.write(first); };
  const controller = new AbortController();
  const pending = request('/synthesize/fish', {
    method: 'POST', headers: {authorization, 'Content-Type': 'application/json'},
    body: JSON.stringify(valid), signal: controller.signal
  });
  await until(() => budget() === first.length);
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  await until(() => held.destroyed && budget() === 0);
  assert.equal(records.at(-1).hung_up, true);
});

test('per-request limit stops either the first or a subsequent chunk', async() => {
  for (const limit of [first.length - 1, first.length]) {
    process.env.FISH_MAX_BUFFER_BYTES = String(limit);
    let held;
    respond = (res) => { held = res; res.write(first); };
    const pending = post();
    if (limit === first.length) {
      await until(() => budget() === first.length);
      held.write(second);
    }
    await expectError(await pending, 502, 'synthesized audio exceeds non-streaming buffer limit; enable streaming mode');
    await until(() => held.destroyed);
    assert.equal(budget(), 0);
  }
});

test('concurrent requests share the global budget and release only their own bytes', async() => {
  process.env.FISH_MAX_TOTAL_BUFFER_BYTES = String(first.length + second.length);
  let a, b;
  respond = (res) => { a = res; res.write(first); };
  const pending = post();
  await until(() => budget() === first.length);
  respond = (res) => { b = res; res.write(second); };
  const other = post();
  await until(() => budget() === first.length + second.length);
  b.write(second);
  await expectError(await other, 503, 'server busy; retry or enable streaming mode');
  await until(() => b.destroyed);
  assert.equal(budget(), first.length);
  respond = (res) => res.end(first);
  await expectError(await post(), 503, 'server busy; retry or enable streaming mode');
  assert.equal(budget(), first.length);
  a.end();
  await readAudio(await pending, false);
  assert.equal(budget(), 0);
  await readAudio(await post(), false);
});

test('upstream disconnect after PCM frees buffers or truncates a started stream', async() => {
  let held;
  respond = (res) => { held = res; res.write(first); };
  const pending = post();
  await until(() => budget() === first.length);
  held.destroy();
  await expectError(await pending, 502, 'upstream synthesis failed');
  assert.equal(budget(), 0);
  const response = await post({...valid, encoding: 'linear16'});
  const reader = response.body.getReader();
  await readFirst(reader);
  held.destroy();
  await assert.rejects(reader.read());
  assert.equal(records.at(-1).error_code, 'upstream_failed');
});

test('bad upstream configuration gives a fixed 502 and makes no network call', async() => {
  for (const url of ['invalid-url-marker', 'file:///invalid-url-marker']) {
    process.env.FISH_URL = url;
    await expectError(await post(), 502, 'upstream synthesis failed');
  }
  assert.equal(calls.length, 0);
});

test('both modes pause on backpressure and resume on drain', async() => {
  for (const streaming of [false, true]) {
    let blocked, writes = 0;
    intercept = (req, res) => {
      const write = res.write.bind(res);
      res.write = (chunk) => {
        writes++;
        const ready = write(chunk);
        if (writes !== 1) return ready;
        blocked = res;
        return false;
      };
    };
    const pending = post(streaming ? {...valid, encoding: 'linear16'} : valid);
    await until(() => blocked?.listenerCount('drain') > 0);
    assert.equal(writes, 1);
    assert.equal(budget(), streaming ? 0 : first.length);
    blocked.emit('drain');
    await readAudio(await pending, streaming);
    assert.equal(writes, 2);
  }
});

test('timeout interrupts a blocked writer and frees the entire buffer', async() => {
  process.env.FISH_STREAM_TIMEOUT_MS = '350';
  intercept = (req, res) => {
    const write = res.write.bind(res);
    res.write = (chunk) => { write(chunk); return false; };
  };
  const response = await post();
  assert.equal(budget(), first.length);
  await assert.rejects(response.arrayBuffer());
  await until(() => budget() === 0);
  assert.equal(records.at(-1).error_code, 'stream_timeout');
});

test('every Pino record uses only operational fields and preserves no input or upstream detail', () => {
  const fields = new Set(['time', 'message', 'severity', 'mode', 'status', 'upstream_status',
    'fish_trace_id', 'fish_error_code', 'ttfa_ms', 'duration_ms', 'bytes_sent',
    'hung_up', 'timed_out', 'error_code']);
  const forbidden = [apiKey, authorization, text, voice, referenceId, model, language, upstreamError,
    'query-marker', 'invalid-body-marker', 'unsafe marker', 'invalid-url-marker', 'Bearer '];
  assert.ok(records.some((record) => record.fish_trace_id === trace));
  assert.ok(records.some((record) => record.error_code === 'invalid_json'));
  for (const mode of ['streaming', 'buffered']) {
    assert.ok(records.some((record) => record.mode === mode && record.status === 200 &&
      record.bytes_sent === 44 + first.length && record.ttfa_ms >= 0 && record.duration_ms >= record.ttfa_ms));
  }
  for (const record of records) {
    assert.match(record.severity, /^(DEBUG|INFO|WARNING|ERROR|CRITICAL)$/);
    assert.ok(typeof record.message === 'string' && record.message);
    for (const key of Object.keys(record)) assert.ok(fields.has(key), 'Unexpected log field ' + key);
    const line = JSON.stringify(record);
    for (const marker of forbidden) assert.ok(!line.includes(marker), 'Private value in log');
  }
});
