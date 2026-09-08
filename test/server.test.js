'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { calibrationOffset } = require('../src/ntp');
const { buildHealthPayload, server } = require('../src/server');

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'GET',
      headers
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });
    });

    req.on('error', reject);
    req.end();
  });
}

test('invalid Host header cannot crash the HTTP server', async (t) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;

  const hostileResponse = await request(port, '/', { Host: '[bad]' });
  assert.equal(hostileResponse.statusCode, 200);

  const healthResponse = await request(port, '/api/health');
  assert.equal(healthResponse.statusCode, 200);
  assert.equal(JSON.parse(healthResponse.body).ok, false);
});

function isolatedServer(env = {}) {
  const baseMs = Date.UTC(2026, 8, 8, 0, 0);
  let wallMs = baseMs;
  let monoMs = 0;
  let poolCalls = 0;
  let poolImpl;
  const advance = (ms) => { monoMs += ms; wallMs += ms; };
  const sample = () => ({ server: 'test', stratum: 2, delayMs: 2, rootDelayMs: 0, rootDispersionMs: 0,
    epochMs: baseMs + monoMs, sampledAtMs: wallMs, sampledMonotonicMs: monoMs,
    offsetMs: baseMs + monoMs - wallMs });
  const context = vm.createContext({
    Date: class extends Date { static now() { return wallMs; } }, console,
    process: { env }, __dirname: path.join(__dirname, '../src'), module: { exports: {} },
    setTimeout(fn, ms) { advance(ms); queueMicrotask(fn); },
    require(name) {
      if (name === 'node:perf_hooks') return { performance: { now: () => monoMs } };
      if (name === './ntp') return { calibrationOffset, queryNtpPool: async () => {
        poolCalls++;
        return poolImpl ? poolImpl(sample) : sample();
      } };
      return require(name);
    }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../src/server.js'), 'utf8'), context);
  return {
    baseMs, advance, calls: () => poolCalls,
    jump(ms) { wallMs += ms; },
    pool(fn) { poolImpl = fn; },
    async request(url, method = 'GET') {
      let status;
      let body;
      await context.module.exports.handleRequest({ url, method }, {
        writeHead(code) { status = code; }, end(text) { body = text; }
      });
      return { status, body, data: url.startsWith('/api/time.txt') ? null : JSON.parse(body) };
    }
  };
}

test('API cache, health, and processing timing ignore server clock jumps', async () => {
  const s = isolatedServer();
  const first = (await s.request('/api/time')).data;
  s.advance(500);
  s.jump(-60000);
  const backward = (await s.request('/api/time')).data;
  assert.equal(backward.epochMs, first.epochMs + 500);
  assert.equal(backward.cacheAgeMs, 500);
  assert.equal(backward.offsetMs, 60000);
  assert.equal(s.calls(), 1);
  assert.equal((await s.request('/api/health')).data.lastSync.epochMs, first.epochMs + 500);
  s.jump(120000);
  const forward = (await s.request('/api/time')).data;
  assert.equal(forward.epochMs, backward.epochMs);
  s.advance(1001);
  s.pool((makeSample) => { s.advance(25); s.jump(-120000); return makeSample(); });
  const fresh = (await s.request('/api/time')).data;
  assert.equal(s.calls(), 2);
  assert.equal(fresh.serverProcessingMs, 25);
  assert.equal(fresh.source, 'ntp');
  assert.equal(fresh.epochMs, s.baseMs + 1526);
});

test('forced refresh encodings and HEAD share the ordinary request cooldown', async () => {
  const s = isolatedServer();
  for (let i = 0; i < 20; i++) {
    const result = await s.request(i % 2 ? '/api/time?%72efresh=%31' : '/api/time?refresh=1&refresh=0', i % 3 ? 'GET' : 'HEAD');
    assert.equal(result.data.source, 'ntp');
  }
  await s.request('/api/time.txt');
  await s.request('/api/health?refresh=1');
  assert.equal(s.calls(), 1);
  s.jump(600000);
  await s.request('/api/time?refresh=1');
  assert.equal(s.calls(), 1);
  s.advance(1501);
  await s.request('/api/time?refresh=1');
  assert.equal(s.calls(), 2);
});

test('failed ordinary attempts are throttled and recover after cooldown', async () => {
  const s = isolatedServer();
  s.pool(() => { throw new Error('offline'); });
  for (const url of ['/api/time?refresh=1', '/api/time', '/api/time.txt', '/api/time?refresh=1']) {
    await s.request(url);
  }
  assert.equal(s.calls(), 1);
  s.pool(null);
  s.advance(1501);
  assert.equal((await s.request('/api/time')).data.source, 'ntp');
  assert.equal(s.calls(), 2);
});

test('stale calibration expires by monotonic age despite a wall-clock rollback', async () => {
  const s = isolatedServer({ STALE_OK_MS: '2000' });
  await s.request('/api/time');
  s.advance(1600);
  s.jump(-600000);
  s.pool(() => { throw new Error('offline'); });
  assert.equal((await s.request('/api/time')).data.source, 'ntp-stale');
  s.advance(500);
  assert.equal((await s.request('/api/time')).data.source, 'system');
  assert.equal((await s.request('/api/health')).data.ok, false);
});

test('burst and concurrent forced requests share one acquisition operation', async () => {
  const s = isolatedServer();
  let release;
  s.pool((makeSample) => new Promise(resolve => { release = () => resolve(makeSample()); }));
  const ordinary = s.request('/api/time?refresh=1');
  const burst = s.request('/api/time/sync?samples=3');
  const concurrent = s.request('/api/time?refresh=1');
  assert.equal(s.calls(), 1);
  s.pool(null);
  release();
  const results = await Promise.all([ordinary, burst, concurrent]);
  assert.equal(s.calls(), 3);
  assert.equal(results[1].data.syncStats.validSamples, 3);
  assert.equal(results[2].data.syncStats.validSamples, 3);
  for (let i = 0; i < 10; i++) {
    await s.request('/api/time?refresh=1');
    await s.request('/api/time/sync?samples=9');
  }
  assert.equal(s.calls(), 3);
  s.advance(10001);
  assert.equal((await s.request('/api/time/sync?samples=2')).data.syncStats.totalSamples, 2);
  assert.equal(s.calls(), 5);
});

test('burst filtering stays calibrated across server clock jumps', async () => {
  const s = isolatedServer();
  s.pool((makeSample) => { s.jump(120000); return makeSample(); });
  const result = (await s.request('/api/time/sync?samples=3')).data;
  assert.equal(result.syncStats.usedSamples, 3);
  assert.ok(Math.abs(result.epochMs - (s.baseMs + 240)) < 0.01);
});

test('a reused cached sample cannot hide complete fresh burst acquisition failure', async () => {
  const s = isolatedServer();
  await s.request('/api/time');
  s.advance(100);
  s.pool(() => { throw new Error('offline'); });
  const burst = (await s.request('/api/time/sync?samples=3')).data;
  assert.equal(burst.source, 'ntp-stale');
  assert.equal(burst.ok, false);
  assert.ok(burst.error);
  const health = (await s.request('/api/health')).data;
  assert.ok(health.lastError);
});

test('failed burst cooldown and stale age cannot be bypassed by clock changes', async () => {
  const s = isolatedServer({ STALE_OK_MS: '1000' });
  await s.request('/api/time/sync?samples=2');
  s.advance(1001);
  s.jump(-120000);
  const expired = await s.request('/api/time/sync?samples=2');
  assert.equal(expired.data.source, 'system');
  assert.equal(s.calls(), 2);
  s.advance(10000);
  s.pool(() => { throw new Error('offline'); });
  await s.request('/api/time/sync?samples=2');
  const calls = s.calls();
  s.jump(120000);
  await s.request('/api/time/sync?samples=9');
  await s.request('/api/time?refresh=1');
  assert.equal(s.calls(), calls);
});

test('invalid sample parameters cannot exceed the burst cap through the configured default', async () => {
  const s = isolatedServer({ API_SYNC_SAMPLES: '100' });
  const result = (await s.request('/api/time/sync?samples=invalid')).data;
  assert.equal(result.syncStats.totalSamples, 9);
  assert.equal(s.calls(), 9);
});

test('health payload keeps a valid calibrated sample fresh beyond cache reuse age', () => {
  const nowMs = 10000;
  const sample = {
    server: 'ntp.example.test',
    stratum: 2,
    referenceId: 'TEST',
    offsetMs: 0.25,
    delayMs: 1.5,
    rootDelayMs: 2,
    rootDispersionMs: 3,
    epochMs: 7000.25,
    sampledAtMs: 7000,
    candidates: []
  };

  const health = buildHealthPayload(nowMs, sample, null);

  assert.equal(health.ok, true);
  assert.equal(health.lastSync.ok, true);
  assert.equal(health.lastSync.source, 'ntp');
  assert.equal(health.lastSync.stale, false);
  assert.equal(health.lastSync.error, null);
});

test('health payload reports a failed refresh as stale calibration', () => {
  const nowMs = 10000;
  const sample = {
    server: 'ntp.example.test',
    stratum: 2,
    referenceId: 'TEST',
    offsetMs: 0.25,
    delayMs: 1.5,
    rootDelayMs: 2,
    rootDispersionMs: 3,
    epochMs: 9500.25,
    sampledAtMs: 9500,
    candidates: []
  };

  const health = buildHealthPayload(nowMs, sample, new Error('temporary timeout'));

  assert.equal(health.ok, true);
  assert.equal(health.lastSync.ok, false);
  assert.equal(health.lastSync.source, 'ntp-stale');
  assert.equal(health.lastSync.stale, true);
  assert.equal(health.lastSync.error.message, 'temporary timeout');
});
