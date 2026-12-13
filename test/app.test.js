'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BASE_MS = Date.UTC(2026, 8, 8, 0, 0);
const appSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');

function browser({ saved, skewMs = 0, sharedStorage, storageFailure } = {}) {
  let wallMs = BASE_MS + skewMs;
  let monoMs = 0;
  let fetchImpl;
  const nodes = new Map();
  const storage = sharedStorage ?? new Map(saved ? [['ntp-clock-countdown', JSON.stringify({ countdown: saved })], ['ntp-clock-mode', 'timer']] : []);
  const listeners = {};
  const timeouts = new Map();
  const requests = [];
  let timerId = 0;
  const node = (id) => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        textContent: '', value: id === 'durationInput' ? '1' : '', disabled: false,
        classList: { toggle() {}, add() {}, contains() { return false; } },
        style: { setProperty() {} }, addEventListener() {}, focus() {},
        getBoundingClientRect() { return { width: 1000 }; }
      });
    }
    return nodes.get(id);
  };
  const context = vm.createContext({
    Date: class extends Date { static now() { return wallMs; } }, Intl, AbortController,
    console: { error() {} },
    performance: { timeOrigin: BASE_MS + skewMs, now: () => monoMs },
    document: { body: node('body'), getElementById: node, querySelector: node, querySelectorAll: () => [], addEventListener() {} },
    window: { addEventListener(name, handler) { listeners[name] = handler; } },
    localStorage: {
      getItem(k) {
        if (storageFailure === 'read') throw Error('storage blocked');
        return storage.get(k) ?? null;
      },
      setItem(k, v) {
        if (storageFailure === 'write') throw Error('quota exceeded');
        storage.set(k, v);
      }
    },
    requestAnimationFrame() {}, setInterval() {}, clearInterval() {},
    setTimeout(fn, ms) { const id = ++timerId; timeouts.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    fetch(url, options) {
      requests.push({ url, ...options });
      if (fetchImpl) return fetchImpl(url, options);
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
  });
  const run = (code) => vm.runInContext(code, context);
  vm.runInContext(appSource, context);
  return {
    run, storage, requests, nodes,
    notify() { listeners.storage?.({ key: 'ntp-clock-countdown' }); },
    advance(ms) { monoMs += ms; wallMs += ms; },
    jump(ms) { wallMs += ms; },
    respondWith(fn) { fetchImpl = fn; },
    async timeoutRequest() {
      const [id, timer] = [...timeouts.entries()][0];
      timeouts.delete(id);
      monoMs += timer.ms;
      wallMs += timer.ms;
      const pending = run('state.syncPromise');
      timer.fn();
      await pending;
    },
    sync(offsetMs = -skewMs) {
      run(`applyClockSample({clientOffsetMs:${offsetMs},networkRttMs:2,data:{source:'ntp',server:'test',delayMs:1,offsetMs:0}})`);
    }
  };
}

function runningCountdown(endAtMs) {
  return { type: 'countdown', status: 'running', durationMs: 60000, remainingMs: 60000, endAtMs };
}

test('local offset compares the calibrated clock with the device, independently of server offset', () => {
  const b = browser({ skewMs: 3258 });
  b.run('applyClockSample({clientOffsetMs:-3258,networkRttMs:2,data:{source:"ntp",offsetMs:0.125}})');
  assert.equal(b.run('elements.localOffsetValue.textContent'), '-3.258 s');
  assert.equal(b.run('elements.localOffsetDirection.textContent'), '偏快');
  assert.equal(b.run('elements.serverOffsetValue.textContent'), '+0.125 ms');
  assert.equal(b.run('correctedNowMs()'), BASE_MS);

  b.jump(-3300);
  b.sync();
  assert.equal(b.run('elements.localOffsetValue.textContent'), '+42.000 ms');
  assert.equal(b.run('elements.localOffsetDirection.textContent'), '偏慢');
  assert.equal(b.run('correctedNowMs()'), BASE_MS);
});

test('local offset uses three decimals and compact units for large differences', () => {
  for (const [offset, expected] of [
    [0, '0.000 ms'], [0.125, '+0.125 ms'], [-999.875, '-999.875 ms'], [1000, '+1.000 s'],
    [86400000, '+1.000 天'], [-31536000000, '-365.000 天']
  ]) {
    const b = browser();
    b.sync(offset);
    assert.equal(b.run('elements.localOffsetValue.textContent'), expected);
    if (offset === 0) assert.equal(b.run('elements.localOffsetDirection.textContent'), '');
  }
});

test('local offset is only shown while a valid NTP calibration is available', () => {
  const b = browser({ skewMs: -90 });
  const value = () => b.run('elements.localOffsetValue.textContent');
  assert.equal(value(), '--');
  b.run('applyClockSample({clientOffsetMs:90,networkRttMs:1,data:{source:"ntp-stale",cacheAgeMs:9900,staleOkMs:10000}})');
  assert.equal(value(), '+90.000 ms');
  b.advance(101);
  b.run('renderClock()');
  assert.equal(value(), '--');
  assert.equal(b.run('elements.localOffsetDirection.textContent'), '');
  b.sync();
  assert.equal(value(), '+90.000 ms');
  b.run('applyClockSample({clientOffsetMs:5000,networkRttMs:1,data:{source:"system",offsetMs:0}})');
  assert.equal(value(), '--');
  assert.equal(b.run('elements.localOffsetDirection.textContent'), '');
});

test('split clock samples cannot finish a restored timer', () => {
  const b = browser({ saved: runningCountdown(BASE_MS + 60000) });
  for (const offsets of [[0, 120000], [0, 0, 120000, 120000], [-120000, 0, 120000]]) {
    const result = b.run(`selectClockSample(${JSON.stringify(offsets)}.map(d => ({
      data:{ source:'ntp',epochMs:${BASE_MS}+d },clientOffsetMs:d,networkRttMs:1
    })))`);
    assert.equal(result, null);
  }
  assert.equal(b.run('state.restoringTimer'), true);
  b.sync();
  assert.equal(b.run('getCountdownRemainingMs()'), 60000);
});

test('background sync and delayed storage events cannot undo controls from another tab', () => {
  const a = browser();
  a.sync();
  const idle = browser({ sharedStorage: a.storage });
  a.run('setDisplayMode("timer"); startCountdown()');
  idle.sync();
  assert.equal(a.storage.get('ntp-clock-mode'), 'timer');
  const b = browser({ sharedStorage: a.storage });
  b.sync();
  assert.equal(b.run('state.countdown.status'), 'running');
  a.run('pauseCountdown()');
  b.notify();
  assert.equal(b.run('state.countdown.status'), 'paused');
  a.run('finishCountdown()');
  b.sync();
  b.run('saveCountdown()');
  b.notify();
  assert.equal(b.run('state.countdown.status'), 'finished');
  assert.equal(browser({ sharedStorage: a.storage }).run('state.countdown.status'), 'finished');
  a.run('resetCountdown()');
  b.notify();
  assert.equal(b.run('state.countdown.status'), 'idle');
});

test('trusted elapsed time compensates a sleeping monotonic clock once', () => {
  for (const type of ['countup', 'countdown']) {
    const b = browser();
    b.sync();
    b.run(`setTimerType('${type}');elements.durationInput.value='1';startCountdown()`);
    b.advance(10000);
    b.jump(90000);
    b.sync(90000);
    b.sync(90000);
    b.run('renderClock()');
    if (type === 'countup') {
      assert.equal(b.run('getTimerElapsedMs()'), 100000);
    } else {
      assert.equal(b.run('state.countdown.status'), 'finished');
    }
  }
});

test('multiple suspensions preserve a running deadline across sync and reload', () => {
  const b = browser();
  b.sync();
  b.run('elements.durationInput.value="3";startCountdown()');
  const initial = b.storage.get('ntp-clock-countdown');
  for (let i = 1; i <= 2; i++) {
    b.advance(3000);
    b.jump(30000);
    assert.equal(b.run('hasValidCalibration()'), false);
    b.sync(i * 30000);
    assert.equal(b.run('getCountdownRemainingMs()'), 180000 - 33000 * i);
    assert.equal(b.storage.get('ntp-clock-countdown'), initial);
  }
  const reload = browser({ sharedStorage: b.storage });
  reload.sync(66000);
  assert.equal(reload.run('getCountdownRemainingMs()'), 114000);
});

test('a local wall jump alone does not count as sleep on sync', () => {
  const b = browser();
  b.sync();
  b.run('setTimerType("countup");startCountdown()');
  b.advance(1000);
  b.jump(120000);
  b.sync();
  assert.equal(b.run('getTimerElapsedMs()'), 1000);
});

test('failed sync is visible in fullscreen and end-time requires a valid time base', async () => {
  const b = browser();
  await b.timeoutRequest();
  b.sync();
  b.respondWith(async () => { throw Error('offline'); });
  await b.run('syncClock({samples:1})');
  b.run('renderClock()');
  assert.match(b.run('elements.timezoneLine.textContent'), /失联|沿用|失败/);
  b.advance(300001);
  b.run('renderClock()');
  assert.equal(b.run('elements.countdownEndTimeButton.disabled'), true);
  assert.match(b.run('elements.timezoneLine.textContent'), /失联|过期|失效/);
  b.sync();
  b.run('renderClock()');
  assert.equal(b.run('elements.countdownEndTimeButton.disabled'), false);
  b.run('applyClockSample({clientOffsetMs:120000,networkRttMs:1,data:{source:"system"}});elements.endTimeInput.value="08:09";startCountdownToEndTime();renderClock()');
  assert.equal(b.run('state.countdown.status'), 'idle');
  assert.equal(b.run('elements.countdownEndTimeButton.disabled'), true);
});

test('the holdover window accounts for time already spent in the server cache', () => {
  const b = browser();
  b.run('applyClockSample({clientOffsetMs:0,networkRttMs:1,data:{source:"ntp-stale",cacheAgeMs:9900,staleOkMs:10000}});renderClock()');
  assert.equal(b.run('elements.countdownEndTimeButton.disabled'), false);
  b.advance(101);
  b.run('renderClock()');
  assert.equal(b.run('elements.countdownEndTimeButton.disabled'), true);
});

test('a future end time in the final second stays on the same day', () => {
  for (const remaining of [1000, 400, 1, 0, -1]) {
    const b = browser();
    b.sync();
    b.advance(60000 - remaining);
    b.run('elements.endTimeInput.value="08:01";startCountdownToEndTime();renderClock()');
    assert.equal(b.run('getCountdownRemainingMs()'), remaining + (remaining <= 0 ? 86400000 : 0));
    if (remaining <= 0) assert.match(b.run('elements.timezoneLine.textContent'), /明日|次日/);
  }
});

test('a short absolute countdown retains its actual duration on reload', () => {
  const a = browser();
  a.advance(45000);
  a.sync();
  a.run('elements.endTimeInput.value="08:01";startCountdownToEndTime()');
  const b = browser({ sharedStorage: a.storage });
  b.advance(45000);
  b.sync();
  assert.equal(b.run('state.countdown.durationMs'), 15000);
  assert.equal(b.run('getCountdownRemainingMs()'), 15000);
  b.run('applyClockSample({clientOffsetMs:120000,networkRttMs:1,data:{source:"system"}});renderClock()');
  assert.match(b.run('elements.dateLine.textContent'), /校准失效/);
  assert.equal(b.run('getCountdownRemainingMs()'), 15000);
});

test('storage denial and quota failures do not block clock or timer startup', () => {
  for (const storageFailure of ['read', 'write']) {
    const b = browser({ storageFailure });
    assert.equal(b.requests.length, 1);
    b.sync();
    b.run('toggleTheme();setTimerType("countup");startCountdown()');
    b.advance(2000);
    b.run('renderClock()');
    assert.equal(b.run('elements.clockTime.textContent'), '00:00:02');
    assert.equal(b.run('elements.syncStatusText.textContent'), 'NTP 已同步');
  }
});

test('duration controls cannot change the progress denominator while running', () => {
  const b = browser();
  b.sync();
  b.run('elements.durationInput.value="30";startCountdown();setCountdownDuration(120);renderClock()');
  assert.equal(b.run('state.countdown.durationMs'), 1800000);
  assert.equal(b.run('elements.durationInput.disabled'), true);
  assert.equal(b.run('elements.secondsFill.style.width'), '0%');
  b.run('finishCountdown();renderClock()');
  assert.equal(b.run('elements.durationInput.disabled'), false);
});

test('restored countdown waits for calibration even when local time is ahead', () => {
  const b = browser({ skewMs: 120000, saved: runningCountdown(BASE_MS + 60000) });
  assert.equal(b.run('state.countdown.status'), 'running');
  assert.equal(b.run('elements.clockTime.textContent'), '--:--:--');
  assert.equal(JSON.parse(b.storage.get('ntp-clock-countdown')).countdown.status, 'running');
  b.sync();
  b.run('renderClock()');
  assert.equal(b.run('state.countdown.status'), 'running');
  assert.equal(b.run('getCountdownRemainingMs()'), 60000);
});

test('genuinely expired restored countdown finishes after calibration', () => {
  const b = browser({ saved: runningCountdown(BASE_MS - 1000) });
  assert.equal(b.run('state.countdown.status'), 'running');
  b.sync();
  b.run('renderClock()');
  assert.equal(b.run('state.countdown.status'), 'finished');
});

test('system fallback cannot expire a timer waiting for trusted calibration', () => {
  const b = browser({ saved: runningCountdown(BASE_MS + 60000) });
  b.run('applyClockSample({clientOffsetMs:123000,networkRttMs:1,data:{source:"system",ok:false}}); renderClock()');
  assert.equal(b.run('state.restoringTimer'), true);
  assert.equal(b.run('state.countdown.status'), 'running');
  b.sync();
  b.run('renderClock()');
  assert.equal(b.run('getCountdownRemainingMs()'), 60000);
});

test('a timer started without calibration reloads paused without losing its saved result', () => {
  for (const type of ['countup', 'countdown']) {
    const first = browser({ skewMs: -120000 });
    first.run(`setTimerType('${type}'); elements.durationInput.value='1'; startCountdown()`);
    first.advance(1000);
    first.run('saveCountdown()');
    const saved = JSON.parse(first.storage.get('ntp-clock-countdown')).countdown;
    const reloaded = browser({ skewMs: -120000, saved });
    reloaded.sync();
    reloaded.run('renderClock()');
    assert.equal(reloaded.run('state.countdown.status'), 'paused');
    assert.equal(reloaded.run(type === 'countup' ? 'getTimerElapsedMs()' : 'getCountdownRemainingMs()'), type === 'countup' ? 1000 : 59000);
  }
});

test('later system fallback does not rewrite calibrated timer deadlines', () => {
  const b = browser();
  b.sync();
  b.run('elements.durationInput.value="1"; startCountdown()');
  b.advance(1000);
  b.run('applyClockSample({clientOffsetMs:123000,networkRttMs:1,data:{source:"system",ok:false}})');
  const saved = JSON.parse(b.storage.get('ntp-clock-countdown')).countdown;
  assert.equal(saved.endAtMs, BASE_MS + 60000);
});

test('a faster system fallback does not override an available NTP sample', () => {
  const b = browser();
  const selected = b.run(`selectClockSample([
    {data:{epochMs:${BASE_MS},source:'ntp'},clientOffsetMs:0,networkRttMs:20},
    {data:{epochMs:${BASE_MS + 120000},source:'system'},clientOffsetMs:120000,networkRttMs:1}
  ])`);
  assert.equal(selected.data.source, 'ntp');
  assert.equal(selected.clientOffsetMs, 0);
});

test('clock and running timers ignore forward and backward system clock changes', () => {
  const b = browser();
  b.sync();
  b.run('setTimerType("countup"); startCountdown()');
  b.advance(1000);
  b.jump(120000);
  assert.equal(b.run('correctedNowMs()'), BASE_MS + 1000);
  assert.equal(b.run('getTimerElapsedMs()'), 1000);
  b.jump(-240000);
  b.advance(1000);
  assert.equal(b.run('getTimerElapsedMs()'), 2000);
  b.run('setTimerType("countdown"); elements.durationInput.value="1"; startCountdown()');
  b.jump(600000);
  b.advance(1000);
  assert.equal(b.run('getCountdownRemainingMs()'), 59000);
});

test('initial calibration preserves duration timers started before sync', () => {
  for (const type of ['countup', 'countdown']) {
    const b = browser({ skewMs: 120000 });
    b.run(`setTimerType('${type}'); elements.durationInput.value='1'; startCountdown()`);
    b.advance(1000);
    b.sync();
    assert.equal(b.run(type === 'countup' ? 'getTimerElapsedMs()' : 'getCountdownRemainingMs()'), type === 'countup' ? 1000 : 59000);
    const saved = JSON.parse(b.storage.get('ntp-clock-countdown')).countdown;
    assert.equal(type === 'countup' ? saved.startedAtMs : saved.endAtMs, type === 'countup' ? BASE_MS : BASE_MS + 60000);
  }
});

test('end-time countdown follows calibrated deadline and duration timer does not jump', () => {
  const b = browser();
  b.sync();
  b.run('elements.endTimeInput.value="08:01"; startCountdownToEndTime()');
  b.sync(30000);
  assert.equal(b.run('getCountdownRemainingMs()'), 30000);
  b.run('elements.durationInput.value="1"; startCountdown()');
  b.sync(60000);
  assert.equal(b.run('getCountdownRemainingMs()'), 60000);
});

test('pause then stop preserves count-up result and allows a fresh start', () => {
  const b = browser();
  b.run('setTimerType("countup"); startCountdown()');
  b.advance(1400);
  b.run('pauseCountdown(); updateCountdownPanel(0)');
  assert.equal(b.run('elements.timerEndButton.disabled'), false);
  b.run('finishCountdown()');
  b.advance(2000);
  assert.equal(b.run('state.countdown.status'), 'finished');
  assert.equal(b.run('getTimerElapsedMs()'), 1400);
  b.run('startCountdown()');
  assert.equal(b.run('getTimerElapsedMs()'), 0);
  b.run('setTimerType("countdown"); startCountdown(); pauseCountdown(); finishCountdown()');
  assert.equal(b.run('state.countdown.status'), 'finished');
});

test('hanging sync is shared, aborted, and a later retry succeeds', async () => {
  const b = browser();
  const pending = b.run('state.syncPromise');
  assert.equal(b.run('syncClock()'), pending);
  assert.equal(b.run('syncClock({forceRefresh:true})'), pending);
  assert.equal(b.requests.length, 1);
  await b.timeoutRequest();
  assert.equal(b.requests[0].signal.aborted, true);
  assert.equal(b.run('state.syncPromise'), null);
  assert.equal(b.run('elements.syncButton.disabled'), false);
  b.jump(120000);
  b.respondWith(async () => ({ ok: true, json: async () => ({ epochMs: BASE_MS + 3000, source: 'ntp', serverProcessingMs: 0 }) }));
  await b.run('syncClock({samples:1})');
  assert.equal(b.run('state.hasSynced'), true);
  assert.equal(b.run('correctedNowMs()'), BASE_MS + 3000);
});

test('request timeout also covers a stalled response body', async () => {
  const b = browser();
  await b.timeoutRequest();
  b.respondWith(async (url, options) => ({ ok: true, json: () => new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(new Error('aborted body'));
      return;
    }
    options.signal.addEventListener('abort', () => reject(new Error('aborted body')), { once: true });
  }) }));
  b.run('syncClock({samples:1})');
  await Promise.resolve();
  await b.timeoutRequest();
  assert.equal(b.run('state.syncPromise'), null);
  assert.equal(b.run('state.hasSynced'), false);
  assert.equal(b.run('elements.syncButton.disabled'), false);
});

test('failed initial sync leaves persisted running timer recoverable', async () => {
  const b = browser({ skewMs: 120000, saved: runningCountdown(BASE_MS + 60000) });
  await b.timeoutRequest();
  b.run('renderClock()');
  assert.equal(b.run('state.restoringTimer'), true);
  assert.equal(b.run('state.countdown.status'), 'running');
  b.sync();
  assert.equal(b.run('getCountdownRemainingMs()'), 57000);
});
