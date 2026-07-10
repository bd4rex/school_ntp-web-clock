'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const {
  NTP_PACKET_SIZE,
  parseNtpResponse,
  queryNtpServer,
  readTimestamp,
  writeTimestamp
} = require('../src/ntp');

test('NTP timestamp round trip keeps millisecond precision', () => {
  const buffer = Buffer.alloc(NTP_PACKET_SIZE);
  const value = Date.UTC(2026, 4, 25, 8, 30, 45, 123);

  writeTimestamp(buffer, 40, value);
  const parsed = readTimestamp(buffer, 40);

  assert.ok(Math.abs(parsed - value) < 1);
});

test('parseNtpResponse calculates clock offset and delay', () => {
  const buffer = Buffer.alloc(NTP_PACKET_SIZE);
  const requestSentMs = 100000;
  const serverReceiveMs = 100030;
  const serverTransmitMs = 100032;
  const responseReceivedMs = 100080;

  buffer[0] = 0x24;
  buffer[1] = 2;
  writeTimestamp(buffer, 24, requestSentMs);
  writeTimestamp(buffer, 32, serverReceiveMs);
  writeTimestamp(buffer, 40, serverTransmitMs);

  const parsed = parseNtpResponse(buffer, requestSentMs, responseReceivedMs, '127.0.0.1');

  assert.equal(parsed.mode, 4);
  assert.equal(parsed.stratum, 2);
  assert.ok(Math.abs(parsed.offsetMs - -9) < 0.01);
  assert.ok(Math.abs(parsed.delayMs - 78) < 0.01);
  assert.ok(Math.abs(parsed.epochMs - 100071) < 0.01);
});

test('parseNtpResponse rejects a response for another request', () => {
  const buffer = Buffer.alloc(NTP_PACKET_SIZE);
  const requestSentMs = 100000;

  buffer[0] = 0x24;
  buffer[1] = 2;
  writeTimestamp(buffer, 24, requestSentMs + 50);
  writeTimestamp(buffer, 32, requestSentMs + 60);
  writeTimestamp(buffer, 40, requestSentMs + 61);

  assert.throws(
    () => parseNtpResponse(buffer, requestSentMs, requestSentMs + 80, '127.0.0.1'),
    /does not match request timestamp/
  );
});

test('queryNtpServer accepts a matching response from the connected peer', async (t) => {
  const fakeServer = dgram.createSocket('udp4');
  await new Promise((resolve) => fakeServer.bind(0, '127.0.0.1', resolve));
  t.after(() => fakeServer.close());

  fakeServer.once('message', (request, remoteInfo) => {
    const response = Buffer.alloc(NTP_PACKET_SIZE);
    const nowMs = Date.now();

    response[0] = 0x24;
    response[1] = 2;
    request.copy(response, 24, 40, 48);
    writeTimestamp(response, 32, nowMs);
    writeTimestamp(response, 40, nowMs + 1);
    fakeServer.send(response, remoteInfo.port, remoteInfo.address);
  });

  const sample = await queryNtpServer('127.0.0.1', {
    port: fakeServer.address().port,
    timeoutMs: 500
  });

  assert.equal(sample.server, '127.0.0.1');
  assert.equal(sample.mode, 4);
  assert.equal(sample.stratum, 2);
});
