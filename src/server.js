'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const { performance } = require('node:perf_hooks');
const { queryNtpPool, calibrationOffset } = require('./ntp');

const DEFAULT_NTP_SERVERS = [
  'time.cloudflare.com',
  'time.google.com',
  'pool.ntp.org'
];

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number.parseInt(process.env.PORT || '8080', 10);
const NTP_SERVERS = parseServerList(process.env.NTP_SERVERS) || DEFAULT_NTP_SERVERS;
const NTP_TIMEOUT_MS = readPositiveInt(process.env.NTP_TIMEOUT_MS, 900);
const NTP_MIN_INTERVAL_MS = readPositiveInt(process.env.NTP_MIN_INTERVAL_MS, 1500);
const CACHE_MAX_AGE_MS = readPositiveInt(process.env.CACHE_MAX_AGE_MS, 1500);
const STALE_OK_MS = readPositiveInt(process.env.STALE_OK_MS, 300000);
const MAX_SYNC_SAMPLE_COUNT = 9;
const DEFAULT_SYNC_SAMPLE_COUNT = Math.min(MAX_SYNC_SAMPLE_COUNT, readPositiveInt(process.env.API_SYNC_SAMPLES, 5));
const API_SYNC_MIN_INTERVAL_MS = readPositiveInt(process.env.API_SYNC_MIN_INTERVAL_MS, 10000);
const DISPLAY_TIMEZONE = process.env.TIMEZONE || process.env.TZ || 'Asia/Shanghai';
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const SNAPSHOT_MONOTONIC_MS = Symbol('snapshotMonotonicMs');

let cachedNtpSample = null;
let pendingRefresh = null;
let lastRefreshAttemptMonotonicMs = -Infinity;
let pendingBurstRefresh = null;
let lastBurstAttemptMonotonicMs = -Infinity;
let lastBurstSample = null;
let lastBurstError = null;
let lastError = null;

function parseServerList(value) {
  if (!value) {
    return null;
  }

  const servers = value.split(',').map((server) => server.trim()).filter(Boolean);
  return servers.length > 0 ? servers : null;
}

function readPositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) {
    return null;
  }

  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function median(values) {
  const sorted = values
    .filter((value) => Number.isFinite(value))
    .slice()
    .sort((a, b) => a - b);

  if (sorted.length === 0) {
    return null;
  }

  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function weightedAverage(samples) {
  let totalWeight = 0;
  let weightedSum = 0;

  for (const sample of samples) {
    const weight = 1 / Math.max(1, Math.max(0, sample.delayMs));
    totalWeight += weight;
    weightedSum += sample.calibrationOffsetMs * weight;
  }

  return totalWeight > 0 ? weightedSum / totalWeight : null;
}

function readSampleCount(value) {
  const parsed = Number.parseInt(value || String(DEFAULT_SYNC_SAMPLE_COUNT), 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_SYNC_SAMPLE_COUNT;
  }

  return Math.min(MAX_SYNC_SAMPLE_COUNT, Math.max(1, parsed));
}

function getLocalTimezone() {
  return DISPLAY_TIMEZONE;
}

function errorToPayload(error) {
  if (!error) {
    return null;
  }

  if (error instanceof AggregateError) {
    return {
      message: error.message,
      details: error.errors.map((item) => item && item.message ? item.message : String(item))
    };
  }

  return { message: error.message || String(error) };
}

function selectNtpBurstSample(samples, totalSamples) {
  const validSamples = samples
    .filter((sample) => sample
      && Number.isFinite(sample.epochMs)
      && Number.isFinite(sample.offsetMs)
      && Number.isFinite(sample.delayMs))
    .map((sample) => ({ ...sample, calibrationOffsetMs: calibrationOffset(sample) }))
    .sort((a, b) => Math.max(0, a.delayMs) - Math.max(0, b.delayMs));

  if (validSamples.length === 0) {
    return null;
  }

  const fastest = validSamples[0];
  const medianDelay = median(validSamples.map((sample) => Math.max(0, sample.delayMs))) ?? Math.max(0, fastest.delayMs);
  const delayLimit = Math.max(1, Math.max(0, fastest.delayMs) + 2, medianDelay * 1.8);
  const lowJitterSamples = validSamples.filter((sample) => Math.max(0, sample.delayMs) <= delayLimit);
  const delayFiltered = lowJitterSamples.length > 0
    ? lowJitterSamples
    : validSamples.slice(0, Math.min(3, validSamples.length));
  const offsetMedian = median(delayFiltered.map((sample) => sample.calibrationOffsetMs));
  const offsetLimit = Math.max(5, Math.max(0, fastest.delayMs) + 2);
  const stableSamples = offsetMedian === null
    ? delayFiltered
    : delayFiltered.filter((sample) => Math.abs(sample.calibrationOffsetMs - offsetMedian) <= offsetLimit);
  const usableSamples = stableSamples.length > 0 ? stableSamples : delayFiltered;
  const robustOffset = weightedAverage(usableSamples) ?? fastest.calibrationOffsetMs;
  const representative = usableSamples
    .slice()
    .sort((a, b) => {
      const offsetDiff = Math.abs(a.calibrationOffsetMs - robustOffset) - Math.abs(b.calibrationOffsetMs - robustOffset);
      return offsetDiff !== 0
        ? offsetDiff
        : Math.max(0, a.delayMs) - Math.max(0, b.delayMs);
    })[0] || fastest;

  const epochMs = (representative.sampledMonotonicMs ?? representative.sampledAtMs) + robustOffset;
  return {
    ...representative,
    offsetMs: epochMs - representative.sampledAtMs,
    epochMs,
    syncStats: {
      totalSamples,
      validSamples: validSamples.length,
      usedSamples: usableSamples.length,
      fastestDelayMs: Math.max(0, fastest.delayMs),
      medianDelayMs: medianDelay
    }
  };
}

function queryFreshNtpPool() {
  lastRefreshAttemptMonotonicMs = performance.now();
  return queryNtpPool(NTP_SERVERS, { timeoutMs: NTP_TIMEOUT_MS });
}

async function refreshNtpSample() {
  if (pendingBurstRefresh) {
    return pendingBurstRefresh;
  }
  if (!pendingRefresh) {
    if (performance.now() - lastRefreshAttemptMonotonicMs < NTP_MIN_INTERVAL_MS) {
      if (!lastError && cachedNtpSample && sampleAgeMs(cachedNtpSample) <= STALE_OK_MS) {
        return cachedNtpSample;
      }
      throw lastError || new Error('NTP refresh is cooling down');
    }
    pendingRefresh = queryFreshNtpPool()
      .then((sample) => {
        cachedNtpSample = sample;
        lastError = null;
        return sample;
      })
      .catch((error) => {
        lastError = error;
        throw error;
      })
      .finally(() => {
        pendingRefresh = null;
      });
  }

  return pendingRefresh;
}

function refreshNtpBurstSample(sampleCount) {
  if (pendingBurstRefresh) {
    return pendingBurstRefresh;
  }

  const nowMonotonicMs = performance.now();
  if (nowMonotonicMs - lastBurstAttemptMonotonicMs < API_SYNC_MIN_INTERVAL_MS) {
    if (lastBurstSample && sampleAgeMs(lastBurstSample) <= STALE_OK_MS) {
      return Promise.resolve(lastBurstSample);
    }
    if (cachedNtpSample && cachedNtpSample.sampledMonotonicMs >= lastBurstAttemptMonotonicMs
      && sampleAgeMs(cachedNtpSample) <= STALE_OK_MS) {
      return Promise.resolve(cachedNtpSample);
    }
    return Promise.reject(lastBurstError || new Error('NTP burst sync is cooling down'));
  }

  lastBurstAttemptMonotonicMs = nowMonotonicMs;
  const initialRefresh = pendingRefresh;
  pendingBurstRefresh = (async () => {
    const samples = [];
    const errors = [];
    let freshSamples = 0;

    for (let index = 0; index < sampleCount; index += 1) {
      try {
        if (index === 0 && initialRefresh) {
          samples.push(await initialRefresh);
          freshSamples++;
        } else if (index === 0 && !lastError && cachedNtpSample
          && sampleAgeMs(cachedNtpSample) < NTP_MIN_INTERVAL_MS) {
          samples.push(cachedNtpSample);
        } else {
          samples.push(await queryFreshNtpPool());
          freshSamples++;
        }
      } catch (error) {
        errors.push(error);
      }

      if (index < sampleCount - 1) {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }

    const selected = selectNtpBurstSample(samples, sampleCount);

    if (!selected || (freshSamples === 0 && errors.length > 0)) {
      throw new AggregateError(errors, 'No usable NTP burst sample');
    }

    cachedNtpSample = selected;
    lastBurstSample = selected;
    lastBurstError = null;
    lastError = null;
    return selected;
  })()
    .catch((error) => {
      lastBurstSample = null;
      lastBurstError = error;
      lastError = error;
      throw error;
    })
    .finally(() => {
      pendingBurstRefresh = null;
    });

  return pendingBurstRefresh;
}

function sampleAgeMs(sample, nowMs = Date.now(), nowMonotonicMs = performance.now()) {
  return Math.max(0, Number.isFinite(sample.sampledMonotonicMs)
    ? nowMonotonicMs - sample.sampledMonotonicMs
    : nowMs - sample.sampledAtMs);
}

function snapshotFromSample(sample, nowMs, stale, refreshError) {
  const nowMonotonicMs = performance.now();
  const elapsedMs = sampleAgeMs(sample, nowMs, nowMonotonicMs);
  const epochMs = sample.epochMs + elapsedMs;

  return {
    [SNAPSHOT_MONOTONIC_MS]: nowMonotonicMs,
    ok: !stale,
    source: stale ? 'ntp-stale' : 'ntp',
    epochMs,
    unixSeconds: Math.floor(epochMs / 1000),
    iso: new Date(epochMs).toISOString(),
    timezone: getLocalTimezone(),
    server: sample.server,
    stratum: sample.stratum,
    referenceId: sample.referenceId,
    offsetMs: round(epochMs - nowMs),
    delayMs: round(sample.delayMs),
    rootDelayMs: round(sample.rootDelayMs),
    rootDispersionMs: round(sample.rootDispersionMs),
    cacheAgeMs: Math.max(0, Math.round(elapsedMs)),
    stale,
    candidates: sample.candidates || [],
    ntpServers: NTP_SERVERS,
    sampledAtMs: sample.sampledAtMs,
    respondedAtMs: nowMs,
    serverProcessingMs: 0,
    syncStats: sample.syncStats || null,
    consensus: sample.consensus || null,
    error: errorToPayload(refreshError)
  };
}

function localFallbackSnapshot(nowMs, error) {
  return {
    [SNAPSHOT_MONOTONIC_MS]: performance.now(),
    ok: false,
    source: 'system',
    epochMs: nowMs,
    unixSeconds: Math.floor(nowMs / 1000),
    iso: new Date(nowMs).toISOString(),
    timezone: getLocalTimezone(),
    server: null,
    stratum: null,
    referenceId: null,
    offsetMs: 0,
    delayMs: null,
    rootDelayMs: null,
    rootDispersionMs: null,
    cacheAgeMs: 0,
    stale: false,
    candidates: [],
    ntpServers: NTP_SERVERS,
    sampledAtMs: nowMs,
    respondedAtMs: nowMs,
    serverProcessingMs: 0,
    syncStats: null,
    consensus: null,
    error: errorToPayload(error)
  };
}

function attachProcessingTiming(snapshot, requestReceivedMonotonicMs) {
  const nowMonotonicMs = performance.now();
  const nowMs = Date.now();
  const elapsedSinceSnapshotMs = Math.max(0, nowMonotonicMs - snapshot[SNAPSHOT_MONOTONIC_MS]);

  return {
    ...snapshot,
    epochMs: snapshot.epochMs + elapsedSinceSnapshotMs,
    unixSeconds: Math.floor((snapshot.epochMs + elapsedSinceSnapshotMs) / 1000),
    iso: new Date(snapshot.epochMs + elapsedSinceSnapshotMs).toISOString(),
    cacheAgeMs: snapshot.cacheAgeMs + elapsedSinceSnapshotMs,
    respondedAtMs: nowMs,
    offsetMs: snapshot.source === 'system' ? 0 : round(snapshot.epochMs + elapsedSinceSnapshotMs - nowMs),
    serverProcessingMs: Math.max(0, nowMonotonicMs - requestReceivedMonotonicMs)
  };
}

async function getTimeSnapshot(forceRefresh = false) {
  const nowMs = Date.now();

  if (!forceRefresh && cachedNtpSample && sampleAgeMs(cachedNtpSample) <= CACHE_MAX_AGE_MS) {
    return snapshotFromSample(cachedNtpSample, nowMs, Boolean(lastError), lastError);
  }

  try {
    const sample = await refreshNtpSample();
    return snapshotFromSample(sample, Date.now(), false, null);
  } catch (error) {
    const fallbackNowMs = Date.now();
    if (cachedNtpSample && sampleAgeMs(cachedNtpSample) <= STALE_OK_MS) {
      return snapshotFromSample(cachedNtpSample, fallbackNowMs, true, error);
    }
    return localFallbackSnapshot(fallbackNowMs, error);
  }
}

async function getFilteredTimeSnapshot(sampleCount) {
  try {
    const sample = await refreshNtpBurstSample(sampleCount);
    return snapshotFromSample(sample, Date.now(), Boolean(lastError), lastError);
  } catch (error) {
    const fallbackNowMs = Date.now();
    if (cachedNtpSample && sampleAgeMs(cachedNtpSample) <= STALE_OK_MS) {
      return snapshotFromSample(cachedNtpSample, fallbackNowMs, true, error);
    }
    return localFallbackSnapshot(fallbackNowMs, error);
  }
}

function sendJson(response, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  response.writeHead(statusCode, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8'
  });
  response.end(body);
}

function sendText(response, statusCode, text) {
  response.writeHead(statusCode, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    'Content-Type': 'text/plain; charset=utf-8'
  });
  response.end(text);
}

function sendStatic(requestUrl, response) {
  let pathname;

  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    response.writeHead(400);
    response.end('Bad Request');
    return;
  }

  if (pathname === '/') {
    pathname = '/index.html';
  }

  const filePath = path.resolve(PUBLIC_DIR, `.${pathname}`);

  if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
    response.writeHead(403);
    response.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500, {
        'Content-Type': 'text/plain; charset=utf-8'
      });
      response.end(error.code === 'ENOENT' ? 'Not Found' : 'Internal Server Error');
      return;
    }

    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Type': getContentType(filePath)
    });
    response.end(data);
  });
}

function getContentType(filePath) {
  switch (path.extname(filePath)) {
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
      return 'application/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.html':
      return 'text/html; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function buildHealthPayload(nowMs = Date.now(), sample = cachedNtpSample, refreshError = lastError) {
  const ageMs = sample ? sampleAgeMs(sample, nowMs) : null;
  const usable = ageMs !== null && ageMs <= STALE_OK_MS;
  const stale = Boolean(sample) && (Boolean(refreshError) || !usable);

  return {
    ok: Boolean(sample) && usable,
    ntpServers: NTP_SERVERS,
    lastSync: sample ? snapshotFromSample(sample, nowMs, stale, stale ? refreshError : null) : null,
    lastError: errorToPayload(refreshError),
    cacheMaxAgeMs: CACHE_MAX_AGE_MS,
    staleOkMs: STALE_OK_MS,
    ntpTimeoutMs: NTP_TIMEOUT_MS,
    ntpMinIntervalMs: NTP_MIN_INTERVAL_MS,
    apiSyncSamples: DEFAULT_SYNC_SAMPLE_COUNT,
    apiSyncMaxSamples: MAX_SYNC_SAMPLE_COUNT,
    apiSyncMinIntervalMs: API_SYNC_MIN_INTERVAL_MS
  };
}

async function handleRequest(request, response) {
  const requestReceivedMonotonicMs = performance.now();
  let requestUrl;

  try {
    requestUrl = new URL(request.url || '/', 'http://localhost');
  } catch {
    response.writeHead(400, {
      'Content-Type': 'text/plain; charset=utf-8'
    });
    response.end('Bad Request');
    return;
  }

  if (request.method === 'OPTIONS' && requestUrl.pathname.startsWith('/api/')) {
    response.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Cache-Control': 'no-store'
    });
    response.end();
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, {
      Allow: 'GET, HEAD, OPTIONS'
    });
    response.end();
    return;
  }

  if (requestUrl.pathname === '/api/time') {
    const forceRefresh = requestUrl.searchParams.get('refresh') === '1';
    const snapshot = await getTimeSnapshot(forceRefresh);
    sendJson(response, 200, attachProcessingTiming(snapshot, requestReceivedMonotonicMs));
    return;
  }

  if (requestUrl.pathname === '/api/time/sync') {
    const sampleCount = readSampleCount(requestUrl.searchParams.get('samples'));
    const snapshot = await getFilteredTimeSnapshot(sampleCount);
    sendJson(response, 200, attachProcessingTiming(snapshot, requestReceivedMonotonicMs));
    return;
  }

  if (requestUrl.pathname === '/api/time.txt') {
    const snapshot = await getTimeSnapshot(false);
    sendText(response, 200, `${snapshot.iso} ${snapshot.source}${snapshot.server ? ` ${snapshot.server}` : ''}\n`);
    return;
  }

  if (requestUrl.pathname === '/api/health') {
    sendJson(response, 200, buildHealthPayload());
    return;
  }

  sendStatic(requestUrl, response);
}

const server = http.createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    console.error(error);
    if (!response.headersSent) {
      response.writeHead(500, {
        'Content-Type': 'text/plain; charset=utf-8'
      });
      response.end('Internal Server Error');
      return;
    }
    response.destroy(error);
  });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`NTP web clock listening on http://${HOST}:${PORT}`);
    console.log(`NTP servers: ${NTP_SERVERS.join(', ')}`);
  });
}

module.exports = {
  buildHealthPayload,
  server,
  getTimeSnapshot,
  handleRequest,
  selectNtpBurstSample
};
