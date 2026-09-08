'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const { spawnSync } = require('node:child_process');
const {
  NTP_PACKET_SIZE,
  parseNtpResponse,
  queryNtpServer,
  readTimestamp,
  selectNtpSample,
  writeTimestamp
} = require('../src/ntp');

test('NTP timestamp round trip keeps millisecond precision', () => {
  const buffer = Buffer.alloc(NTP_PACKET_SIZE);
  const value = Date.UTC(2026, 4, 25, 8, 30, 45, 123);

  writeTimestamp(buffer, 40, value);
  const parsed = readTimestamp(buffer, 40);

  assert.ok(Math.abs(parsed - value) < 1);
});

test('DNS failures before and after timeout never escape socket error handling', () => {
  for (const phase of ['bind', 'peer']) {
    for (const delayMs of [5, 70]) {
      const probe = spawnSync(process.execPath, ['-e', `
        const dgram = require('node:dgram');
        const createSocket = dgram.createSocket;
        let socket;
        dgram.createSocket = () => {
          socket = createSocket({type:'udp4',lookup(host, options, callback) {
            if (${JSON.stringify(phase)} === 'peer' && host === '0.0.0.0') {
              callback(null, '0.0.0.0', 4);
              return;
            }
            setTimeout(() => callback(Object.assign(new Error('test DNS failure'), {code:'ENOTFOUND'})), ${delayMs});
          }});
          return socket;
        };
        const {queryNtpServer} = require(${JSON.stringify(require.resolve('../src/ntp'))});
        queryNtpServer('dns.example.test', {timeoutMs:20}).then(() => {
          process.exitCode = 2;
        }, error => { console.log(error.message); });
        setTimeout(() => {
          socket.emit('error', new Error('late socket error'));
          socket.emit('error', new Error('second late socket error'));
          console.log('survived');
        }, 100);
      `], { encoding: 'utf8', timeout: 3000 });
      assert.equal(probe.status, 0, `${phase}/${delayMs}: ${probe.stderr}`);
      assert.match(probe.stdout, /survived/);
      assert.match(probe.stdout, delayMs > 20 ? /NTP timeout/ : /DNS failure/);
    }
  }
});

test('a late successful DNS bind closes its socket without sending a request', () => {
  const probe = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const dgram = require('node:dgram');
    const createSocket = dgram.createSocket;
    let closed = false;
    let sent = false;
    dgram.createSocket = () => {
      const socket = createSocket({type:'udp4',lookup(host, options, callback) {
        setTimeout(() => callback(null, '127.0.0.1', 4), 50);
      }});
      socket.on('close', () => { closed = true; });
      socket.send = () => { sent = true; };
      return socket;
    };
    const {queryNtpServer} = require(${JSON.stringify(require.resolve('../src/ntp'))});
    queryNtpServer('dns.example.test', {timeoutMs:10}).catch(() => {});
    setTimeout(() => { assert.equal(closed, true); assert.equal(sent, false); }, 120);
  `], { encoding: 'utf8', timeout: 3000 });
  assert.equal(probe.status, 0, probe.stderr);
});

function ntpSample(server, offsetMs, delayMs = 2, extra = {}) {
  return { server, epochMs: 100000 + offsetMs, sampledAtMs: 100000, sampledMonotonicMs: 100,
    offsetMs, delayMs, rootDelayMs: 0, rootDispersionMs: 0, ...extra };
}

test('majority correct NTP sources exclude the fastest wrong source', () => {
  const result = selectNtpSample([
    ntpSample('wrong', 600000, 1), ntpSample('good1', 0, 20), ntpSample('good2', 1, 25)
  ]);
  assert.equal(result.server, 'good1');
  assert.equal(result.consensus.agreeingSources, 2);
  assert.equal(result.candidates.find(s => s.server === 'wrong').accepted, false);
});

test('one source cannot expand consensus tolerance with excessive dispersion', () => {
  const result = selectNtpSample([
    ntpSample('wrong', 600000, 1, { rootDispersionMs: 1000000 }),
    ntpSample('good1', 0, 2), ntpSample('good2', 1, 3)
  ]);
  assert.equal(result.server, 'good1');
  assert.throws(() => selectNtpSample([
    ntpSample('wrong', 600000, 1, { rootDispersionMs: 1000000 }), ntpSample('good', 0, 20)
  ]), /no majority/);
});

test('disagreeing NTP sources fail instead of choosing an arbitrary winner', () => {
  assert.throws(() => selectNtpSample([ntpSample('a', 0), ntpSample('b', 600000)]), /no majority/);
  assert.throws(() => selectNtpSample([ntpSample('a', 0), ntpSample('b', 600000), ntpSample('c', -600000)]), /no majority/);
  assert.equal(selectNtpSample([ntpSample('only', 5000)]).server, 'only');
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

test('system clock changes during a UDP exchange do not corrupt calibrated time', async (t) => {
  const actualNow = Date.now.bind(Date);
  let wallShiftMs = 0;
  t.mock.method(Date, 'now', () => actualNow() + wallShiftMs);
  const fakeServer = dgram.createSocket('udp4');
  await new Promise(resolve => fakeServer.bind(0, '127.0.0.1', resolve));
  t.after(() => fakeServer.close());
  fakeServer.once('message', (request, remote) => {
    const response = Buffer.alloc(NTP_PACKET_SIZE);
    response[0] = 0x24;
    response[1] = 2;
    request.copy(response, 24, 40, 48);
    writeTimestamp(response, 32, actualNow());
    writeTimestamp(response, 40, actualNow());
    wallShiftMs = 120000;
    fakeServer.send(response, remote.port, remote.address);
  });
  const sample = await queryNtpServer('127.0.0.1', { port: fakeServer.address().port, timeoutMs: 500 });
  assert.ok(Math.abs(sample.epochMs - actualNow()) < 100);
  assert.ok(sample.offsetMs < -119900);
  assert.ok(sample.delayMs >= -2 && sample.delayMs < 100);
});
