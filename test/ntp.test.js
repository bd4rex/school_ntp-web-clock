'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  NTP_PACKET_SIZE,
  parseNtpResponse,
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
