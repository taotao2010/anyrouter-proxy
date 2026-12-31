'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const { createProxyServer } = require('../server');

const silentLogger = { warn() {}, error() {} };

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

function close(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
}

async function fixture(t, handler, options = {}) {
  const upstream = http.createServer(handler);
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer({
    upstream: `http://127.0.0.1:${upstreamPort}`,
    logger: silentLogger,
    ...options,
  });
  const port = await listen(proxy);
  t.after(() => Promise.all([close(proxy), close(upstream)]));
  return { port, upstreamPort };
}

function collect(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function post(port, body = Buffer.from('{}'), options = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1', port, method: 'POST', path: '/',
      agent: false,
      ...options,
    }, async (response) => {
      try {
        resolve({ status: response.statusCode, headers: response.headers, body: await collect(response) });
      } catch (error) {
        reject(error);
      }
    });
    request.on('error', reject);
    // Write in chunks to exercise incoming Transfer-Encoding without altering bytes.
    request.write(body.subarray(0, 2));
    request.end(body.subarray(2));
  });
}

test('preserves raw POST bytes, path, query, business headers and response bytes', { timeout: 5000 }, async (t) => {
  const body = Buffer.from([0, 255, 13, 10, 32, 123, 125]);
  const path = '/v1/../messages?encoded=%2F&value=1&value=2';
  let received;
  const responseBody = Buffer.from([255, 0, 10]);
  const { port, upstreamPort } = await fixture(t, async (request, response) => {
    received = { method: request.method, url: request.url, headers: request.headers, body: await collect(request) };
    response.writeHead(201, { 'content-type': 'application/octet-stream', 'x-upstream': 'yes' });
    response.end(responseBody);
  });
  const result = await post(port, body, {
    path,
    headers: {
      authorization: 'Bearer test-key',
      'content-type': 'application/octet-stream',
      'anthropic-version': '2023-06-01',
      connection: 'close, x-remove',
      'x-remove': 'must be stripped',
    },
  });
  assert.equal(received.method, 'POST');
  assert.equal(received.url, path);
  assert.deepEqual(received.body, body);
  assert.equal(received.headers.authorization, 'Bearer test-key');
  assert.equal(received.headers['anthropic-version'], '2023-06-01');
  assert.equal(received.headers.host, `127.0.0.1:${upstreamPort}`);
  assert.equal(received.headers['content-length'], String(body.length));
  assert.equal(received.headers['x-remove'], undefined);
  assert.equal(result.status, 201);
  assert.equal(result.headers['x-upstream'], 'yes');
  assert.deepEqual(result.body, responseBody);
});

for (const status of [429, 503]) {
  test(`retries ${status} and replays the identical body, then returns the successful response`, { timeout: 5000 }, async (t) => {
    const bodies = [];
    const paths = [];
    const warnings = [];
    const body = Buffer.from('{  "model" : "gpt-6.1-sol", "input" : "你好" }\n');
    const unavailable = '没有符合亲和容量或等级门槛的可用渠道（模型 gpt-6.1-sol，Azure TPM 5000000，OpenAI TPM 0，Anthropic ITPM 0，AI Studio T2，拦截未知等级 false）';
    const { port } = await fixture(t, async (request, response) => {
      paths.push(request.url);
      bodies.push(await collect(request));
      if (bodies.length < 3) {
        response.writeHead(status, { 'retry-after': '0', 'x-intermediate': 'hidden' });
        response.end(status === 503 ? JSON.stringify({ error: { message: unavailable } }) : 'rate limited');
      } else {
        response.writeHead(200, { 'x-final': 'yes' });
        response.end('success');
      }
    }, { logger: { warn(message) { warnings.push(message); }, error() {} } });
    const result = await post(port, body, { path: '/v1/responses' });
    assert.equal(bodies.length, 3);
    for (const received of bodies) assert.deepEqual(received, body);
    assert.deepEqual(paths, ['/v1/responses', '/v1/responses', '/v1/responses']);
    assert.equal(result.status, 200);
    assert.equal(result.body.toString(), 'success');
    assert.equal(result.headers['retry-after'], undefined);
    assert.equal(result.headers['x-intermediate'], undefined);
    assert.equal(result.headers['x-final'], 'yes');
    assert.deepEqual(warnings, [`[${status}] Retrying immediately`, `[${status}] Retrying immediately`]);
  });
}

for (const statuses of [[429], [503], [429, 503]]) {
  test(`immediately retries repeated ${statuses.join('/')} responses without a limit, ignoring Retry-After`, { timeout: 5000 }, async (t) => {
    let attempts = 0;
    const { port } = await fixture(t, (request, response) => {
      attempts += 1;
      request.resume();
      if (attempts <= 25) {
        const headers = attempts % 3 === 0 ? {} : {
          'retry-after': attempts % 2 === 0 ? '3600' : 'Thu, 01 Jan 2099 00:00:00 GMT',
        };
        response.writeHead(statuses[(attempts - 1) % statuses.length], headers);
        response.end('temporarily unavailable');
      } else {
        response.writeHead(200, { 'x-attempt': String(attempts) });
        response.end('success');
      }
    });
    const result = await post(port);
    assert.equal(attempts, 26);
    assert.equal(result.status, 200);
    assert.equal(result.headers['retry-after'], undefined);
    assert.equal(result.headers['x-attempt'], '26');
    assert.equal(result.body.toString(), 'success');
  });
}

test('does not retry other upstream statuses', { timeout: 5000 }, async (t) => {
  for (const status of [400, 500]) {
    let attempts = 0;
    const { port } = await fixture(t, (request, response) => {
      attempts += 1;
      request.resume();
      response.writeHead(status);
      response.end('original response');
    });
    const result = await post(port);
    assert.equal(attempts, 1);
    assert.equal(result.status, status);
    assert.equal(result.body.toString(), 'original response');
  }
});

test('streams SSE data before the upstream response completes', { timeout: 5000 }, async (t) => {
  let finishUpstream;
  const { port } = await fixture(t, (request, response) => {
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: first\n\n');
    finishUpstream = () => response.end('data: second\n\n');
  });
  const result = await new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, method: 'POST', agent: false }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => {
        chunks.push(chunk);
        if (finishUpstream) {
          assert.equal(chunk.toString(), 'data: first\n\n');
          const finish = finishUpstream;
          finishUpstream = null;
          finish();
        }
      });
      response.on('end', () => resolve(Buffer.concat(chunks).toString()));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end('{}');
  });
  assert.equal(result, 'data: first\n\ndata: second\n\n');
});

test('rejects oversized request bodies without calling the upstream', { timeout: 5000 }, async (t) => {
  let attempts = 0;
  const { port } = await fixture(t, (request, response) => {
    attempts += 1;
    response.end();
  }, { maxBodyBytes: 4 });
  const result = await post(port, Buffer.alloc(10));
  assert.equal(result.status, 413);
  assert.equal(attempts, 0);
});

test('returns 504 when the upstream socket times out', { timeout: 5000 }, async (t) => {
  const { port } = await fixture(t, (request) => request.resume(), { upstreamTimeoutMs: 30 });
  const result = await post(port);
  assert.equal(result.status, 504);
});

test('returns 502 for an upstream connection failure', { timeout: 5000 }, async (t) => {
  const { port } = await fixture(t, (request) => request.socket.destroy());
  const result = await post(port);
  assert.equal(result.status, 502);
});

for (const status of [429, 503]) {
  test(`cancels an ongoing unlimited ${status} retry when the client disconnects`, { timeout: 5000 }, async (t) => {
    let attempts = 0;
    let onRetryStarted;
    let onUpstreamClosed;
    const retryStarted = new Promise((resolve) => { onRetryStarted = resolve; });
    const upstreamClosed = new Promise((resolve) => { onUpstreamClosed = resolve; });
    const { port } = await fixture(t, (request, response) => {
      attempts += 1;
      request.resume();
      if (attempts === 1) {
        response.writeHead(status);
        response.end('temporarily unavailable');
      } else {
        request.socket.once('close', onUpstreamClosed);
        onRetryStarted();
      }
    });
    const request = http.request({ hostname: '127.0.0.1', port, method: 'POST', agent: false });
    request.on('error', () => {});
    request.end('{}');
    await retryStarted;
    request.destroy();
    await upstreamClosed;
    assert.equal(attempts, 2);
  });
}
