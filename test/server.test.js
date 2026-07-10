'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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
