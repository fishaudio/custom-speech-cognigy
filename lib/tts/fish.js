/*
 * Fish Audio TTS (https://docs.fish.audio/api-reference/endpoint/openapi-v1/text-to-speech).
 *
 * Serves both custom-TTS modes from one handler. Fish is asked for raw
 * linear16 PCM, which we wrap in a 44-byte WAV header:
 *   - streaming (VG sends `encoding`/`sample_rate`): header with an unknown
 *     length, then the PCM is piped through as Fish produces it.
 *   - non-streaming: the PCM is buffered and sent as a complete WAV file.
 *
 * `voice` is a Fish voice model ID (the `reference_id`), e.g. from
 * https://fish.audio/discovery or a cloned voice. Prefix it with a model to
 * pick one per voice ("drama-3:<voice id>"); otherwise FISH_MODEL applies.
 *
 * Auth: the API key on the Cognigy credential is the customer's own Fish
 * Audio API key. VG sends it as `Authorization: Bearer <key>` and we forward
 * it to Fish, so this server holds no Fish credentials (see app.js).
 */
const routes = require('express').Router();
const {once} = require('node:events');

let inFlightBufferBytes = 0;

const positiveInteger = (value, fallback) => {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
};

const safeHeader = (headers, name, pattern) => {
  const value = headers.get(name);
  return value && pattern.test(value) ? value : undefined;
};

const wavHeader = (sampleRate, dataLength) => {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(dataLength === 0xFFFFFFFF ? dataLength : 36 + dataLength, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); /* PCM */
  h.writeUInt16LE(1, 22); /* mono */
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(dataLength, 40);
  return h;
};

/* Bound the read itself, even if an error response has no Content-Length. */
async function errorDetail(reader) {
  const bytes = Buffer.alloc(512);
  let size = 0;
  while (reader && size < bytes.length) {
    const {done, value} = await reader.read();
    if (done) break;
    const part = value.subarray(0, bytes.length - size);
    bytes.set(part, size);
    size += part.byteLength;
  }
  let detail = bytes.toString('utf8', 0, size);
  try {
    const message = JSON.parse(detail)?.message;
    if (typeof message === 'string' && message) detail = message;
  } catch { /* Plain text is also a valid upstream error. */ }
  return detail.slice(0, 256);
}

routes.post('/', async(req, res) => {
  const {logger} = req.app.locals;
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const {text, voice, language, type, encoding, sample_rate} = body;
  const streaming = encoding !== undefined || sample_rate !== undefined;
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const meta = {mode: streaming ? 'streaming' : 'buffered', bytes_sent: 0};
  const controller = new AbortController();
  const {signal} = controller;
  let ttfaTimer, streamTimer, reader;
  let timedOut = false, streamTimedOut = false, hungUp = false;
  let reservedBytes = 0;

  const onClose = () => {
    if (!res.writableFinished) {
      hungUp = true;
      controller.abort();
    }
  };
  res.on('close', onClose);

  const fail = (status, code, error) => {
    meta.error_code = code;
    return res.status(status).json({error});
  };

  const readChunk = async() => {
    for (;;) {
      const {done, value} = await reader.read();
      signal.throwIfAborted();
      if (done) {
        reader = undefined;
        return null;
      }
      if (value.byteLength) return value;
    }
  };

  const write = async(chunk) => {
    if (res.destroyed) onClose();
    signal.throwIfAborted();
    const ready = res.write(chunk);
    meta.bytes_sent += chunk.byteLength;
    // Aborting also wakes a writer waiting for a drain that will never come.
    if (!ready) await once(res, 'drain', {signal});
  };

  try {
    const auth = req.headers.authorization || '';
    const apiKey = /^Bearer\s+(.+)$/i.exec(auth)?.[1].trim();
    if (!apiKey || /[\x00-\x1f\x7f]/.test(auth)) {
      return fail(401, 'missing_key', 'missing fish audio api key: set it as the api key on the custom speech credential');
    }
    if ([text, voice].some((v) => !v || typeof v !== 'string')) {
      return fail(400, 'invalid_input', 'text and voice are required and must be strings');
    }
    if (type != null && typeof type !== 'string') {
      return fail(400, 'invalid_input', 'type must be a string');
    }
    if (type?.toLowerCase() === 'ssml') {
      return fail(400, 'invalid_input', 'fish audio does not support ssml input');
    }

    const idx = voice.indexOf(':');
    const model = idx > 0 ? voice.slice(0, idx) : (process.env.FISH_MODEL || 's3-pro');
    const referenceId = idx > 0 ? voice.slice(idx + 1) : voice;
    if (!referenceId || !/^[\x21-\x7E]{1,128}$/.test(model)) {
      return fail(400, 'invalid_input', 'invalid model or voice id');
    }
    if (language != null && (typeof language !== 'string' || Buffer.byteLength(language, 'utf8') > 64)) {
      return fail(400, 'invalid_input', 'language must be a string of at most 64 bytes');
    }
    let sampleRate = 8000;
    if (sample_rate != null && sample_rate !== '') {
      sampleRate = (typeof sample_rate === 'number' || typeof sample_rate === 'string') ? Number(sample_rate) : NaN;
      if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) {
        return fail(400, 'invalid_input', 'sample_rate must be an integer between 8000 and 48000');
      }
    }

    const fishUrl = new URL(process.env.FISH_URL || 'https://api.fish.audio/v1/tts');
    if (!['http:', 'https:'].includes(fishUrl.protocol)) {
      return fail(502, 'invalid_upstream', 'upstream synthesis failed');
    }
    const maxBufferBytes = positiveInteger(process.env.FISH_MAX_BUFFER_BYTES, 8388608);
    const maxTotalBufferBytes = positiveInteger(process.env.FISH_MAX_TOTAL_BUFFER_BYTES, 209715200);
    ttfaTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, positiveInteger(process.env.FISH_TIMEOUT_MS, 30000));
    streamTimer = setTimeout(() => {
      streamTimedOut = true;
      controller.abort();
    }, positiveInteger(process.env.FISH_STREAM_TIMEOUT_MS, 115000));

    const response = await fetch(fishUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: {Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', model},
      body: JSON.stringify({
        text,
        reference_id: referenceId,
        language: language || null,
        format: 'pcm',
        sample_rate: sampleRate
      }),
      signal
    });
    meta.upstream_status = response.status;
    meta.fish_trace_id = safeHeader(response.headers, 'x-fish-trace-id', /^[A-Za-z0-9_-]{1,64}$/);
    meta.fish_error_code = safeHeader(response.headers, 'x-fish-error-code', /^[A-Za-z0-9_.-]{1,64}$/);
    if (response.status >= 300 && response.status < 400) {
      response.body?.cancel().catch(() => {});
      return fail(502, 'upstream_redirect_blocked', 'upstream redirect not allowed');
    }
    reader = response.body?.getReader();
    if (!response.ok) {
      const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
      return fail(status, 'upstream_error', await errorDetail(reader));
    }

    // Headers alone do not guarantee audio. Leave the downstream status open until PCM arrives.
    let chunk = reader && await readChunk();
    if (!chunk) return fail(502, 'upstream_empty', 'upstream returned empty audio');
    clearTimeout(ttfaTimer);
    meta.ttfa_ms = elapsed();

    const chunks = [];
    if (streaming) {
      res.set('Content-Type', 'audio/wav');
      await write(wavHeader(sampleRate, 0xFFFFFFFF));
    }
    while (chunk) {
      if (streaming) {
        await write(chunk);
      } else {
        if (reservedBytes + chunk.byteLength > maxBufferBytes) {
          controller.abort();
          return fail(502, 'buffer_limit', 'synthesized audio exceeds non-streaming buffer limit; enable streaming mode');
        }
        if (inFlightBufferBytes + chunk.byteLength > maxTotalBufferBytes) {
          controller.abort();
          return fail(503, 'buffer_budget', 'server busy; retry or enable streaming mode');
        }
        // No await between checking the shared budget and reserving this chunk.
        reservedBytes += chunk.byteLength;
        inFlightBufferBytes += chunk.byteLength;
        chunks.push(chunk);
      }
      chunk = await readChunk();
    }

    if (hungUp || res.destroyed) return;
    if (!streaming) {
      res.set('Content-Type', 'audio/wav');
      res.set('Content-Length', String(44 + reservedBytes));
      await write(wavHeader(sampleRate, reservedBytes));
      for (const part of chunks) await write(part);
    }
    res.end();
    if (!res.writableFinished) await once(res, 'finish', {signal});
  } catch {
    if (hungUp) return;
    const timeout = timedOut || streamTimedOut;
    meta.error_code = timedOut ? 'ttfa_timeout' : streamTimedOut ? 'stream_timeout' : 'upstream_failed';
    if (res.headersSent) {
      res.off('close', onClose);
      res.destroy();
    } else {
      fail(timeout ? 504 : 502, meta.error_code, timeout ? 'fish request timed out' : 'upstream synthesis failed');
    }
  } finally {
    clearTimeout(ttfaTimer);
    clearTimeout(streamTimer);
    res.off('close', onClose);
    inFlightBufferBytes -= reservedBytes;
    reader?.cancel().catch(() => {});
    meta.status = res.statusCode;
    meta.duration_ms = elapsed();
    meta.hung_up = hungUp;
    meta.timed_out = timedOut || streamTimedOut;
    if (meta.error_code && !hungUp) logger.error(meta, 'Fish synthesis failed');
    else logger.info(meta, 'Fish synthesis finished');
  }
});

routes._getInFlightBufferBytes = () => inFlightBufferBytes;
module.exports = routes;
