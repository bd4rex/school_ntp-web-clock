'use strict';

const dgram = require('node:dgram');

const NTP_PACKET_SIZE = 48;
const NTP_UNIX_EPOCH_DIFF_SECONDS = 2208988800;
const NTP_FRACTION_SCALE = 0x100000000;
const NTP_TIMESTAMP_TOLERANCE_MS = 1;

function readTimestamp(buffer, offset) {
  const seconds = buffer.readUInt32BE(offset);
  const fraction = buffer.readUInt32BE(offset + 4);

  if (seconds === 0 && fraction === 0) {
    return null;
  }

  return (seconds - NTP_UNIX_EPOCH_DIFF_SECONDS) * 1000
    + (fraction * 1000) / NTP_FRACTION_SCALE;
}

function writeTimestamp(buffer, offset, unixMs) {
  const seconds = Math.floor(unixMs / 1000) + NTP_UNIX_EPOCH_DIFF_SECONDS;
  const fraction = Math.floor(((unixMs % 1000) / 1000) * NTP_FRACTION_SCALE);

  buffer.writeUInt32BE(seconds >>> 0, offset);
  buffer.writeUInt32BE(fraction >>> 0, offset + 4);
}

function readSignedFixed16_16(buffer, offset) {
  return (buffer.readInt32BE(offset) / 65536) * 1000;
}

function readUnsignedFixed16_16(buffer, offset) {
  return (buffer.readUInt32BE(offset) / 65536) * 1000;
}

function readReferenceId(buffer, stratum) {
  const bytes = buffer.subarray(12, 16);

  if (stratum <= 1) {
    return bytes.toString('ascii').replace(/\0+$/g, '');
  }

  return Array.from(bytes).join('.');
}

function parseNtpResponse(buffer, requestSentMs, responseReceivedMs, server) {
  if (!Buffer.isBuffer(buffer) || buffer.length < NTP_PACKET_SIZE) {
    throw new Error('Invalid NTP packet');
  }

  const leapIndicator = (buffer[0] >> 6) & 0x03;
  const version = (buffer[0] >> 3) & 0x07;
  const mode = buffer[0] & 0x07;
  const stratum = buffer[1];
  const poll = buffer.readInt8(2);
  const precision = buffer.readInt8(3);
  const rootDelayMs = readSignedFixed16_16(buffer, 4);
  const rootDispersionMs = readUnsignedFixed16_16(buffer, 8);
  const referenceId = readReferenceId(buffer, stratum);
  const originateMs = readTimestamp(buffer, 24);
  const receiveMs = readTimestamp(buffer, 32);
  const transmitMs = readTimestamp(buffer, 40);

  if (originateMs === null || Math.abs(originateMs - requestSentMs) > NTP_TIMESTAMP_TOLERANCE_MS) {
    throw new Error('NTP response does not match request timestamp');
  }

  if (receiveMs === null || transmitMs === null) {
    throw new Error('NTP response does not contain server timestamps');
  }

  const offsetMs = ((receiveMs - requestSentMs) + (transmitMs - responseReceivedMs)) / 2;
  const delayMs = (responseReceivedMs - requestSentMs) - (transmitMs - receiveMs);

  return {
    server,
    leapIndicator,
    version,
    mode,
    stratum,
    poll,
    precision,
    rootDelayMs,
    rootDispersionMs,
    referenceId,
    originateMs,
    receiveMs,
    transmitMs,
    destinationMs: responseReceivedMs,
    offsetMs,
    delayMs,
    epochMs: responseReceivedMs + offsetMs,
    sampledAtMs: responseReceivedMs
  };
}

function isUsableNtpResponse(sample) {
  return sample
    && sample.leapIndicator !== 3
    && sample.version >= 3
    && sample.version <= 4
    && sample.mode === 4
    && sample.stratum > 0
    && sample.stratum < 16
    && Number.isFinite(sample.epochMs)
    && Number.isFinite(sample.offsetMs);
}

function queryNtpServer(server, options = {}) {
  const timeoutMs = options.timeoutMs ?? 900;
  const port = options.port ?? 123;

  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const packet = Buffer.alloc(NTP_PACKET_SIZE);
    let settled = false;
    let requestSentMs = null;
    let expectedRemote = null;

    packet[0] = 0x23;

    const cleanup = () => {
      clearTimeout(timer);
      socket.removeAllListeners();
      try {
        socket.close();
      } catch {
        // The socket may already be closed after an error.
      }
    };

    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      callback(value);
    };

    const timer = setTimeout(() => {
      finish(reject, new Error(`NTP timeout from ${server}`));
    }, timeoutMs);

    if (typeof socket.unref === 'function') {
      socket.unref();
    }

    socket.once('error', (error) => {
      finish(reject, error);
    });

    socket.once('message', (message, remoteInfo) => {
      const responseReceivedMs = Date.now();
      try {
        if (!expectedRemote
          || remoteInfo.address !== expectedRemote.address
          || remoteInfo.port !== expectedRemote.port) {
          throw new Error(`Unexpected NTP response source from ${remoteInfo.address}:${remoteInfo.port}`);
        }
        if (!Number.isFinite(requestSentMs)) {
          throw new Error('NTP response arrived before request timestamp was recorded');
        }
        finish(resolve, parseNtpResponse(message, requestSentMs, responseReceivedMs, server));
      } catch (error) {
        finish(reject, error);
      }
    });

    socket.connect(port, server, () => {
      if (settled) {
        return;
      }

      expectedRemote = socket.remoteAddress();
      requestSentMs = Date.now();
      writeTimestamp(packet, 40, requestSentMs);
      socket.send(packet, (error) => {
        if (error) {
          finish(reject, error);
        }
      });
    });
  });
}

async function queryNtpPool(servers, options = {}) {
  const activeServers = servers.map((server) => server.trim()).filter(Boolean);

  if (activeServers.length === 0) {
    throw new Error('No NTP servers configured');
  }

  const settled = await Promise.allSettled(
    activeServers.map((server) => queryNtpServer(server, options))
  );

  const samples = [];
  const errors = [];

  for (const result of settled) {
    if (result.status === 'fulfilled' && isUsableNtpResponse(result.value)) {
      samples.push(result.value);
    } else if (result.status === 'fulfilled') {
      errors.push(new Error(`Unusable NTP response from ${result.value.server}`));
    } else {
      errors.push(result.reason);
    }
  }

  if (samples.length === 0) {
    throw new AggregateError(errors, 'No usable NTP response');
  }

  samples.sort((a, b) => {
    const delayDiff = Math.max(0, a.delayMs) - Math.max(0, b.delayMs);
    if (delayDiff !== 0) {
      return delayDiff;
    }
    return Math.abs(a.offsetMs) - Math.abs(b.offsetMs);
  });

  return {
    ...samples[0],
    candidates: samples.map((sample) => ({
      server: sample.server,
      stratum: sample.stratum,
      delayMs: sample.delayMs,
      offsetMs: sample.offsetMs
    }))
  };
}

module.exports = {
  NTP_PACKET_SIZE,
  NTP_UNIX_EPOCH_DIFF_SECONDS,
  parseNtpResponse,
  queryNtpPool,
  queryNtpServer,
  readTimestamp,
  writeTimestamp
};
