'use strict';

const http = require('node:http');
const https = require('node:https');

const HOP_BY_HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection',
]);

function forwardedHeaders(headers) {
  const blocked = new Set(HOP_BY_HOP_HEADERS);
  for (const name of String(headers.connection || '').split(',')) {
    blocked.add(name.trim().toLowerCase());
  }
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !blocked.has(name.toLowerCase())),
  );
}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function cleanup() {
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onError);
      request.off('aborted', onAborted);
    }
    function onData(chunk) {
      size += chunk.length;
      if (size > maxBytes) {
        cleanup();
        request.resume();
        reject(Object.assign(new Error('Request body is too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    }
    function onError(error) {
      cleanup();
      reject(error);
    }
    function onAborted() {
      onError(new Error('Client disconnected'));
    }
    request.on('data', onData);
    request.on('end', onEnd);
    request.on('error', onError);
    request.on('aborted', onAborted);
  });
}

function forward(request, response, body, options, signal) {
  return new Promise((resolve, reject) => {
    const headers = forwardedHeaders(request.headers);
    headers.host = options.upstream.host;
    headers['content-length'] = String(body.length);
    const transport = options.upstream.protocol === 'https:' ? https : http;
    const upstreamRequest = transport.request({
      protocol: options.upstream.protocol,
      hostname: options.upstream.hostname,
      port: options.upstream.port || undefined,
      method: 'POST',
      // Use the original path directly; parsing it with URL could normalize it.
      path: request.url,
      headers,
      signal,
    }, (upstreamResponse) => {
      if (upstreamResponse.statusCode === 429 || upstreamResponse.statusCode === 503) {
        upstreamResponse.on('error', reject);
        upstreamResponse.on('end', () => resolve(upstreamResponse.statusCode));
        upstreamResponse.resume();
        return;
      }
      upstreamResponse.on('error', (error) => response.destroy(error));
      response.writeHead(upstreamResponse.statusCode, forwardedHeaders(upstreamResponse.headers));
      upstreamResponse.pipe(response);
      resolve(false);
    });
    upstreamRequest.setTimeout(options.upstreamTimeoutMs, () => {
      upstreamRequest.destroy(Object.assign(new Error('Upstream timed out'), { code: 'ETIMEDOUT' }));
    });
    upstreamRequest.on('error', reject);
    upstreamRequest.end(body);
  });
}

function sendError(response, statusCode, message) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify({ error: message }));
}

function createProxyServer(config = {}) {
  const options = {
    upstream: new URL(config.upstream || 'https://anyrouter.top'),
    upstreamTimeoutMs: config.upstreamTimeoutMs ?? 120000,
    maxBodyBytes: config.maxBodyBytes ?? 67108864,
    logger: config.logger ?? console,
  };
  if (!['http:', 'https:'].includes(options.upstream.protocol)) {
    throw new Error('Upstream must use HTTP or HTTPS');
  }
  return http.createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST');
      request.resume();
      sendError(response, 405, 'Only POST requests are supported');
      return;
    }
    // Reject absolute-form targets so requests always retain an origin-form path.
    if (!request.url.startsWith('/') || /[\r\n]/.test(request.url)) {
      request.resume();
      sendError(response, 400, 'Invalid request path');
      return;
    }
    const controller = new AbortController();
    request.on('aborted', () => controller.abort());
    request.on('error', () => controller.abort());
    response.on('close', () => {
      if (!response.writableFinished) controller.abort();
    });
    try {
      const body = await readBody(request, options.maxBodyBytes);
      while (!controller.signal.aborted) {
        const retryStatus = await forward(request, response, body, options, controller.signal);
        if (!retryStatus) return;
        options.logger.warn(`[${retryStatus}] Retrying immediately`);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      options.logger.error(`Proxy error: ${error.code || error.message}`);
      sendError(response, error.statusCode || (error.code === 'ETIMEDOUT' ? 504 : 502), error.message);
    }
  });
}

function envInteger(name, fallback, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (process.env[name] === undefined) return fallback;
  const value = Number(process.env[name]);
  if (!process.env[name].trim() || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

if (require.main === module) {
  const port = envInteger('PORT', 2005, 1, 65535);
  const host = process.env.HOST || '0.0.0.0';
  const server = createProxyServer({
    upstreamTimeoutMs: envInteger('UPSTREAM_TIMEOUT_MS', 120000, 1, 2147483647),
    maxBodyBytes: envInteger('MAX_BODY_BYTES', 67108864, 1),
  });
  server.on('error', (error) => {
    console.error(`Server error: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`AnyRouter proxy listening on http://${host}:${port} -> https://anyrouter.top`);
    if (process.send) process.send('ready');
  });
  function shutdown() {
    server.close(() => process.exit(0));
    setTimeout(() => {
      server.closeAllConnections();
      process.exit(0);
    }, 8000).unref();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = { createProxyServer };
