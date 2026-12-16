'use strict';

const express = require('express');
const pino = require('pino');
const fish = require('../../lib/tts/fish');

const severity = {
  trace: 'DEBUG', debug: 'DEBUG', info: 'INFO', warn: 'WARNING', error: 'ERROR', fatal: 'CRITICAL'
};

function createLogger(destination) {
  return pino({
    level: process.env.LOGLEVEL || 'info',
    base: null,
    messageKey: 'message',
    formatters: {level: (label) => ({severity: severity[label]})},
    redact: {
      paths: ['authorization', 'Authorization', 'apiKey', 'headers.authorization', 'req.headers.authorization'],
      remove: true
    }
  }, destination);
}

function createApp(logger = createLogger()) {
  const app = express();
  app.locals.logger = logger;
  app.disable('x-powered-by');
  app.set('etag', false);

  app.get('/healthz', (req, res) => res.json({status: 'ok'}));
  app.use(express.json({limit: '64kb'}));
  app.use(express.urlencoded({extended: false, limit: '64kb'}));
  app.use('/synthesize/fish', fish);
  app.use((req, res) => res.status(404).json({error: 'not found'}));
  app.use((err, req, res, next) => {
    let status = 500, error = 'internal server error', error_code = 'internal_error';
    if (err.type === 'entity.parse.failed') {
      status = 400;
      error = 'invalid json body';
      error_code = 'invalid_json';
    } else if (err.type === 'entity.too.large') {
      status = 413;
      error = 'request body too large';
      error_code = 'body_too_large';
    }
    // Parser errors can hold the entire request body, including in the stack.
    logger.error({status, error_code}, 'Request failed');
    if (res.headersSent) return res.destroy();
    res.status(status).json({error});
  });
  return app;
}

function startServer() {
  const logger = createLogger();
  const port = Number(process.env.PORT || process.env.HTTP_PORT || 8080);
  const server = createApp(logger).listen(port, '0.0.0.0', () => {
    logger.info({port}, 'Fish TTS server listening');
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  const shutdown = () => server.close();
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  server.once('close', () => {
    process.off('SIGTERM', shutdown);
    process.off('SIGINT', shutdown);
  });
  return server;
}

if (require.main === module) startServer();
module.exports = {createApp, createLogger, startServer};
