'use strict';

const elements = {
  clockStage: document.querySelector('.clock-stage'),
  clockTime: document.getElementById('clockTime'),
  dateLine: document.getElementById('dateLine'),
  timezoneLine: document.getElementById('timezoneLine'),
  secondsFill: document.getElementById('secondsFill'),
  syncStatusText: document.getElementById('syncStatusText'),
  serverValue: document.getElementById('serverValue'),
  ntpDelayValue: document.getElementById('ntpDelayValue'),
  rttValue: document.getElementById('rttValue'),
  updatedValue: document.getElementById('updatedValue'),
  serverOffsetValue: document.getElementById('serverOffsetValue'),
  localOffsetValue: document.getElementById('localOffsetValue'),
  localOffsetDirection: document.getElementById('localOffsetDirection'),
  syncButton: document.getElementById('syncButton'),
  themeButton: document.getElementById('themeButton'),
  fullscreenButton: document.getElementById('fullscreenButton'),
  clockModeButton: document.getElementById('clockModeButton'),
  countdownModeButton: document.getElementById('countdownModeButton'),
  timerCountdownButton: document.getElementById('timerCountdownButton'),
  timerCountupButton: document.getElementById('timerCountupButton'),
  countdownPanel: document.querySelector('.countdown-panel'),
  durationInput: document.getElementById('durationInput'),
  endTimeInput: document.getElementById('endTimeInput'),
  countdownStartButton: document.getElementById('countdownStartButton'),
  timerEndButton: document.getElementById('timerEndButton'),
  countdownPauseButton: document.getElementById('countdownPauseButton'),
  countdownEndTimeButton: document.getElementById('countdownEndTimeButton'),
  countdownResetButton: document.getElementById('countdownResetButton'),
  countdownStateText: document.getElementById('countdownStateText'),
  countdownEndText: document.getElementById('countdownEndText'),
  presetButtons: Array.from(document.querySelectorAll('.preset-button[data-minutes]'))
};

const COUNTDOWN_STORAGE_KEY = 'ntp-clock-countdown';
const MODE_STORAGE_KEY = 'ntp-clock-mode';
const THEME_STORAGE_KEY = 'ntp-clock-theme';
const DEFAULT_COUNTDOWN_MINUTES = 90;
const COUNTDOWN_WARNING_MS = 5 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SYNC_INTERVAL_MS = 10000;
const REQUEST_TIMEOUT_MS = 3000;
const SYNC_ROUND_TIMEOUT_MS = 8000;
const AUTO_SYNC_SAMPLES = 5;
const MANUAL_SYNC_SAMPLES = 7;
const OFFSET_HISTORY_LIMIT = 5;
const LARGE_OFFSET_JUMP_MS = 400;
const DEFAULT_STALE_OK_MS = 300000;

const state = {
  clockOffsetMs: 0,
  calibrationOffsetMs: null,
  calibrationExpiresAt: 0,
  calibratedWallGap: 0,
  syncFailed: false,
  storageAvailable: true,
  timerRecord: null,
  hasSynced: false,
  source: 'pending',
  server: null,
  ntpDelayMs: null,
  rttMs: null,
  serverOffsetMs: null,
  lastSyncAtMs: null,
  offsetHistory: [],
  timezone: 'Asia/Shanghai',
  syncTimer: null,
  syncPromise: null,
  restoringTimer: false,
  timerAnchor: null,
  displayMode: 'clock',
  countdown: {
    type: 'countdown',
    targetMode: 'duration',
    status: 'idle',
    durationMs: DEFAULT_COUNTDOWN_MINUTES * 60 * 1000,
    remainingMs: DEFAULT_COUNTDOWN_MINUTES * 60 * 1000,
    endAtMs: null,
    elapsedMs: 0,
    startedAtMs: null
  }
};

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  weekday: 'long'
});

const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false
});

function monotonicEpochMs() {
  return performance.timeOrigin + performance.now();
}

function correctedNowMs() {
  return monotonicEpochMs() + state.clockOffsetMs;
}

function timerNowMs() {
  return monotonicEpochMs() + (state.calibrationOffsetMs ?? state.clockOffsetMs);
}

function isNtpSource(source) {
  return source === 'ntp' || source === 'ntp-stale';
}

function hasValidCalibration() {
  if (!isNtpSource(state.source) || state.calibrationOffsetMs === null) return false;
  const now = performance.now();
  // A long suspension can pause performance.now(). Require a new sample on wake.
  return now < state.calibrationExpiresAt
    && Date.now() - now - state.calibratedWallGap < 1000;
}

function clockSourceLabel() {
  if (isNtpSource(state.source)) {
    if (!hasValidCalibration()) return '校准已过期';
    if (state.syncFailed || state.source === 'ntp-stale') return '沿用最近校准';
    return 'NTP 校准';
  }
  if (state.syncFailed) return '同步失败';
  return state.source === 'system' ? '服务器时间' : '本机时间';
}

function formatSignedOffset(value, unit = 'ms') {
  if (!Number.isFinite(value)) {
    return '--';
  }

  const prefix = value > 0 ? '+' : '';
  return `${prefix}${value.toFixed(3)} ${unit}`;
}

function updateLocalOffset() {
  if (!hasValidCalibration()) {
    elements.localOffsetValue.textContent = '--';
    elements.localOffsetDirection.textContent = '';
    return;
  }

  // The system clock may have changed independently of performance.timeOrigin.
  const offsetMs = Math.round((correctedNowMs() - Date.now()) * 1000) / 1000;
  elements.localOffsetDirection.textContent = offsetMs > 0 ? '偏慢' : offsetMs < 0 ? '偏快' : '';
  if (Math.abs(offsetMs) >= ONE_DAY_MS) {
    elements.localOffsetValue.textContent = formatSignedOffset(offsetMs / ONE_DAY_MS, '天');
  } else if (Math.abs(offsetMs) >= 1000) {
    elements.localOffsetValue.textContent = formatSignedOffset(offsetMs / 1000, 's');
  } else {
    elements.localOffsetValue.textContent = formatSignedOffset(offsetMs);
  }
}

function formatDelayMs(value) {
  if (!Number.isFinite(value)) {
    return '--';
  }

  const normalized = Math.max(0, value);
  return `${normalized.toFixed(3)} ms`;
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
    const weight = 1 / Math.max(1, sample.networkRttMs);
    totalWeight += weight;
    weightedSum += sample.clientOffsetMs * weight;
  }

  return totalWeight > 0 ? weightedSum / totalWeight : null;
}

function updateOffsetHistory(nextOffset) {
  const historyMedian = median(state.offsetHistory);

  if (historyMedian !== null && Math.abs(nextOffset - historyMedian) > LARGE_OFFSET_JUMP_MS) {
    state.offsetHistory = [nextOffset];
    return nextOffset;
  }

  state.offsetHistory.push(nextOffset);
  if (state.offsetHistory.length > OFFSET_HISTORY_LIMIT) {
    state.offsetHistory.shift();
  }

  const currentMedian = median(state.offsetHistory);
  const filteredHistory = state.offsetHistory.filter((offset) => (
    currentMedian === null || Math.abs(offset - currentMedian) <= 80
  ));
  const usableHistory = filteredHistory.length > 0 ? filteredHistory : state.offsetHistory;

  return usableHistory.reduce((sum, offset) => sum + offset, 0) / usableHistory.length;
}

function formatTimerSeconds(totalSeconds) {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  return [
    String(hours).padStart(2, '0'),
    String(minutes).padStart(2, '0'),
    String(seconds).padStart(2, '0')
  ].join(':');
}

function formatCountdown(valueMs) {
  return formatTimerSeconds(Math.max(0, Math.ceil(valueMs / 1000)));
}

function formatCountup(valueMs) {
  return formatTimerSeconds(Math.max(0, Math.floor(valueMs / 1000)));
}

function isCountupTimer() {
  return state.countdown.type === 'countup';
}

function formatDurationLabel(valueMs) {
  const totalMinutes = Math.max(1, Math.round(valueMs / 60000));
  if (totalMinutes < 60) {
    return `${totalMinutes} 分钟`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} 小时` : `${hours} 小时 ${minutes} 分钟`;
}

function getBeijingDateParts(epochMs) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(epochMs));

  return Object.fromEntries(parts.map((part) => [part.type, part.value]));
}

function beijingTimeTodayEpochMs(timeValue, nowMs) {
  const match = /^(\d{2}):(\d{2})$/.exec(timeValue || '');
  if (!match) {
    return null;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);

  if (hours > 23 || minutes > 59) {
    return null;
  }

  const parts = getBeijingDateParts(nowMs);
  let targetMs = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    hours - 8,
    minutes,
    0,
    0
  );

  if (targetMs <= nowMs) {
    targetMs += ONE_DAY_MS;
  }

  return targetMs;
}

function endTimeLabel(endAtMs) {
  const day = (ms) => Math.floor((ms + 8 * 3600000) / ONE_DAY_MS);
  const prefix = day(endAtMs) > day(timerNowMs()) ? '次日结束' : '结束';
  return `${prefix} ${timeFormatter.format(new Date(endAtMs))}`;
}

function fitClockText() {
  const stage = elements.clockStage;
  const clock = elements.clockTime;

  if (!stage || !clock) {
    return;
  }

  clock.style.setProperty('--clock-scale', '1');
  const availableWidth = Math.max(0, stage.getBoundingClientRect().width - 12);
  const naturalWidth = clock.getBoundingClientRect().width;
  const scale = naturalWidth > availableWidth && availableWidth > 0
    ? Math.max(0.64, Math.min(1, availableWidth / naturalWidth))
    : 1;

  clock.style.setProperty('--clock-scale', scale.toFixed(4));
}

function setClockText(text) {
  if (elements.clockTime.textContent !== text) {
    elements.clockTime.textContent = text;
    requestAnimationFrame(fitClockText);
  }
}

function setStatus(status, text) {
  document.body.classList.toggle('synced', status === 'synced');
  document.body.classList.toggle('failed', status === 'failed');
  elements.syncStatusText.textContent = text;
}

function readStorage(key) {
  if (!state.storageAvailable) return null;
  try {
    return localStorage.getItem(key);
  } catch {
    state.storageAvailable = false;
    return null;
  }
}

function writeStorage(key, value) {
  if (!state.storageAvailable) return;
  try {
    localStorage.setItem(key, value);
  } catch {
    state.storageAvailable = false;
  }
}

function reloadChangedTimer() {
  const record = readStorage(COUNTDOWN_STORAGE_KEY);
  if (!state.storageAvailable || record === state.timerRecord) return false;
  loadCountdown(record);
  restoreTimerAfterSync();
  return true;
}

function saveCountdown() {
  // A storage notification from another tab may still be queued.
  if (reloadChangedTimer()) return;
  if (state.countdown.status === 'running' && !state.restoringTimer) {
    state.countdown.epochBasis = hasValidCalibration() ? 'ntp' : 'local';
    if (isCountupTimer()) {
      state.countdown.elapsedMs = getTimerElapsedMs();
      state.countdown.startedAtMs = timerNowMs() - state.countdown.elapsedMs;
    } else {
      state.countdown.remainingMs = getCountdownRemainingMs();
      if (state.countdown.targetMode !== 'end-time') {
        state.countdown.endAtMs = timerNowMs() + state.countdown.remainingMs;
      }
    }
  }
  state.timerRecord = JSON.stringify({ countdown: state.countdown });
  writeStorage(COUNTDOWN_STORAGE_KEY, state.timerRecord);
}

function loadCountdown(record = readStorage(COUNTDOWN_STORAGE_KEY)) {
  state.timerRecord = record;
  state.timerAnchor = null;
  try {
    const saved = JSON.parse(record || '{}');
    const countdown = saved.countdown || {};
    const type = countdown.type === 'countup' ? 'countup' : 'countdown';
    const durationMs = Number(countdown.durationMs);
    const remainingMs = Number(countdown.remainingMs);
    const endAtMs = Number(countdown.endAtMs);
    const elapsedMs = Number(countdown.elapsedMs);
    const startedAtMs = Number(countdown.startedAtMs);
    const status = ['idle', 'running', 'paused', 'finished'].includes(countdown.status)
      ? countdown.status
      : 'idle';

    state.countdown.type = type;
    state.countdown.targetMode = countdown.targetMode === 'end-time' ? 'end-time' : 'duration';
    state.countdown.epochBasis = countdown.epochBasis === 'local' ? 'local' : 'ntp';
    if (Number.isFinite(durationMs) && durationMs > 0) {
      state.countdown.durationMs = durationMs;
    }
    if (Number.isFinite(remainingMs) && remainingMs >= 0) {
      state.countdown.remainingMs = remainingMs;
    } else {
      state.countdown.remainingMs = state.countdown.durationMs;
    }
    state.countdown.endAtMs = Number.isFinite(endAtMs) && endAtMs > 0 ? endAtMs : null;
    state.countdown.elapsedMs = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : 0;
    state.countdown.startedAtMs = Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : null;
    state.countdown.status = status;
    if (state.countdown.type === 'countdown' && state.countdown.status === 'running' && !state.countdown.endAtMs) {
      state.countdown.status = 'paused';
    }
    if (state.countdown.type === 'countup' && state.countdown.status === 'running' && !state.countdown.startedAtMs) {
      state.countdown.status = 'paused';
    }
    // A provisional local deadline cannot be compared with a later NTP epoch.
    if (state.countdown.status === 'running' && state.countdown.epochBasis === 'local') {
      state.countdown.status = 'paused';
      state.countdown.endAtMs = null;
      state.countdown.startedAtMs = null;
    }
  } catch {
    state.countdown.remainingMs = state.countdown.durationMs;
  }

  elements.durationInput.value = String(Math.max(1, Math.round(state.countdown.durationMs / 60000)));
  state.restoringTimer = state.countdown.status === 'running';
}

function anchorTimer() {
  state.timerAnchor = {
    atMs: performance.now(),
    wallGapMs: Date.now() - performance.now(),
    calibrationMs: hasValidCalibration() ? state.calibrationOffsetMs : null,
    valueMs: isCountupTimer() ? state.countdown.elapsedMs : state.countdown.remainingMs
  };
}

function compensateSleep() {
  const anchor = state.timerAnchor;
  if (!anchor || state.restoringTimer || state.countdown.status !== 'running') return;
  const wallGapMs = Date.now() - performance.now();
  const missingMs = state.calibrationOffsetMs - anchor.calibrationMs;
  const wallChangeMs = wallGapMs - anchor.wallGapMs;
  // Both NTP and the wall clock must confirm a gap in the monotonic clock.
  if (anchor.calibrationMs !== null && missingMs > LARGE_OFFSET_JUMP_MS
    && wallChangeMs > LARGE_OFFSET_JUMP_MS && Math.abs(missingMs - wallChangeMs) < LARGE_OFFSET_JUMP_MS) {
    anchor.valueMs += isCountupTimer() ? missingMs : -missingMs;
  }
  anchor.wallGapMs = wallGapMs;
  anchor.calibrationMs = state.calibrationOffsetMs;
}

function restoreTimerAfterSync() {
  if (!state.restoringTimer || !hasValidCalibration()) {
    return;
  }

  const nowMs = timerNowMs();
  if (isCountupTimer()) {
    state.countdown.elapsedMs = Math.max(0, nowMs - state.countdown.startedAtMs);
  } else {
    state.countdown.remainingMs = Math.max(0, state.countdown.endAtMs - nowMs);
  }
  state.restoringTimer = false;
  anchorTimer();
}

function setDisplayMode(mode, persist = true) {
  state.displayMode = mode === 'timer' || mode === 'countdown' ? 'timer' : 'clock';
  document.body.classList.toggle('countdown-mode', state.displayMode === 'timer');
  elements.clockModeButton.classList.toggle('active', state.displayMode === 'clock');
  elements.countdownModeButton.classList.toggle('active', state.displayMode === 'timer');
  elements.countdownPanel.hidden = state.displayMode !== 'timer';
  if (persist) writeStorage(MODE_STORAGE_KEY, state.displayMode);
}

function resetTimerState() {
  state.restoringTimer = false;
  state.timerAnchor = null;
  state.countdown.status = 'idle';
  state.countdown.endAtMs = null;
  state.countdown.startedAtMs = null;
  if (isCountupTimer()) {
    state.countdown.elapsedMs = 0;
  } else {
    state.countdown.remainingMs = state.countdown.durationMs;
  }
}

function setTimerType(type) {
  const nextType = type === 'countup' ? 'countup' : 'countdown';
  if (state.countdown.type !== nextType) {
    state.countdown.type = nextType;
    resetTimerState();
  }
  setDisplayMode('timer');
  saveCountdown();
}

function readDurationMs() {
  const value = Number.parseInt(elements.durationInput.value, 10);
  const minutes = Number.isFinite(value) ? Math.min(999, Math.max(1, value)) : DEFAULT_COUNTDOWN_MINUTES;
  elements.durationInput.value = String(minutes);
  return minutes * 60 * 1000;
}

function getCountdownRemainingMs() {
  if (state.countdown.status === 'running' && !state.restoringTimer) {
    if (state.countdown.targetMode === 'end-time' && Number.isFinite(state.countdown.endAtMs)) {
      return Math.max(0, state.countdown.endAtMs - timerNowMs());
    }
    if (state.timerAnchor && !isCountupTimer()) {
      return Math.max(0, state.timerAnchor.valueMs - (performance.now() - state.timerAnchor.atMs));
    }
  }

  return Math.max(0, state.countdown.remainingMs);
}

function getTimerElapsedMs() {
  if (state.countdown.status === 'running' && !state.restoringTimer && state.timerAnchor && isCountupTimer()) {
    return Math.max(0, state.timerAnchor.valueMs + performance.now() - state.timerAnchor.atMs);
  }

  return Math.max(0, state.countdown.elapsedMs);
}

function setCountdownDuration(minutes) {
  if (state.countdown.status === 'running') return;
  const safeMinutes = Number.isFinite(minutes) ? minutes : DEFAULT_COUNTDOWN_MINUTES;
  const durationMs = Math.min(999, Math.max(1, safeMinutes)) * 60 * 1000;
  state.countdown.durationMs = durationMs;
  elements.durationInput.value = String(Math.round(durationMs / 60000));

  state.countdown.status = 'idle';
  state.countdown.remainingMs = durationMs;
  state.countdown.endAtMs = null;

  saveCountdown();
}

function startCountdown(remainingMs = null) {
  if (state.restoringTimer) {
    return;
  }
  if (isCountupTimer()) {
    const elapsedMs = state.countdown.status === 'paused' ? state.countdown.elapsedMs : 0;
    state.countdown.elapsedMs = elapsedMs;
    state.countdown.startedAtMs = timerNowMs() - elapsedMs;
    state.countdown.endAtMs = null;
    state.countdown.status = 'running';
    anchorTimer();
    setDisplayMode('timer');
    saveCountdown();
    return;
  }

  const durationMs = remainingMs === null ? readDurationMs() : Math.max(0, remainingMs);

  state.countdown.durationMs = remainingMs === null ? durationMs : state.countdown.durationMs;
  state.countdown.remainingMs = durationMs;
  state.countdown.targetMode = 'duration';
  state.countdown.endAtMs = timerNowMs() + durationMs;
  state.countdown.status = durationMs > 0 ? 'running' : 'finished';
  anchorTimer();
  setDisplayMode('timer');
  saveCountdown();
}

function startCountdownToEndTime() {
  if (isCountupTimer() || !hasValidCalibration() || state.countdown.status === 'running') {
    return;
  }

  const nowMs = timerNowMs();
  const targetMs = beijingTimeTodayEpochMs(elements.endTimeInput.value, nowMs);
  if (!targetMs) {
    elements.endTimeInput.focus();
    return;
  }

  const remainingMs = Math.max(0, targetMs - nowMs);
  state.timerAnchor = null;
  state.countdown.durationMs = remainingMs;
  state.countdown.remainingMs = remainingMs;
  state.countdown.endAtMs = targetMs;
  state.countdown.targetMode = 'end-time';
  state.countdown.status = remainingMs > 0 ? 'running' : 'finished';
  elements.durationInput.value = String(Math.max(1, Math.round(remainingMs / 60000)));
  setDisplayMode('timer');
  saveCountdown();
}

function pauseCountdown() {
  if (state.countdown.status !== 'running' || state.restoringTimer) {
    return;
  }

  if (isCountupTimer()) {
    state.countdown.elapsedMs = getTimerElapsedMs();
    state.countdown.startedAtMs = null;
  } else {
    state.countdown.remainingMs = getCountdownRemainingMs();
    state.countdown.endAtMs = null;
  }
  state.countdown.endAtMs = null;
  state.countdown.status = 'paused';
  saveCountdown();
}

function resetCountdown() {
  state.restoringTimer = false;
  state.timerAnchor = null;
  if (isCountupTimer()) {
    state.countdown.elapsedMs = 0;
    state.countdown.startedAtMs = null;
    state.countdown.status = 'idle';
    saveCountdown();
    return;
  }

  const durationMs = readDurationMs();
  state.countdown.durationMs = durationMs;
  state.countdown.remainingMs = durationMs;
  state.countdown.endAtMs = null;
  state.countdown.status = 'idle';
  saveCountdown();
}

function finishCountdown() {
  if (!['running', 'paused'].includes(state.countdown.status) || state.restoringTimer) {
    return;
  }

  if (isCountupTimer()) {
    state.countdown.elapsedMs = getTimerElapsedMs();
    state.countdown.startedAtMs = null;
  } else {
    state.countdown.remainingMs = 0;
    state.countdown.endAtMs = null;
  }
  state.countdown.status = 'finished';
  saveCountdown();
}

function updateCountdownPanel(remainingMs) {
  const countup = isCountupTimer();
  const elapsedMs = getTimerElapsedMs();
  const status = state.countdown.status;
  const isRunning = status === 'running';
  const isPaused = status === 'paused';
  const isFinished = status === 'finished';
  const endAtMs = state.countdown.endAtMs;
  const durationMinutes = Math.round(state.countdown.durationMs / 60000);

  elements.timerCountdownButton.classList.toggle('active', !countup);
  elements.timerCountupButton.classList.toggle('active', countup);
  document.body.classList.toggle('timer-countup', countup);
  elements.timerEndButton.textContent = countup ? '停止' : '结束';
  elements.timerEndButton.disabled = (!isRunning && !isPaused) || state.restoringTimer;
  elements.countdownEndTimeButton.disabled = countup || !hasValidCalibration() || isRunning;
  elements.durationInput.disabled = isRunning;
  elements.endTimeInput.disabled = isRunning;

  elements.countdownStartButton.textContent = isPaused ? '继续' : isRunning ? (countup ? '计时中' : '进行中') : '开始';
  elements.countdownStartButton.disabled = isRunning;
  elements.countdownPauseButton.disabled = !isRunning || state.restoringTimer;
  elements.countdownResetButton.disabled = countup
    ? status === 'idle' && elapsedMs === 0
    : status === 'idle' && remainingMs === state.countdown.durationMs;

  if (state.restoringTimer) {
    elements.countdownStateText.textContent = '正在恢复计时';
  } else if (countup && isRunning) {
    elements.countdownStateText.textContent = `正计时中 · 已计 ${formatCountup(elapsedMs)}`;
  } else if (countup && isPaused) {
    elements.countdownStateText.textContent = `已暂停 · 已计 ${formatCountup(elapsedMs)}`;
  } else if (countup && isFinished) {
    elements.countdownStateText.textContent = `计时结束 · 已计 ${formatCountup(elapsedMs)}`;
  } else if (countup) {
    elements.countdownStateText.textContent = '未开始 · 正计时';
  } else if (isRunning) {
    elements.countdownStateText.textContent = `倒计时中 · 剩余 ${formatCountdown(remainingMs)}`;
  } else if (isPaused) {
    elements.countdownStateText.textContent = `已暂停 · 剩余 ${formatCountdown(remainingMs)}`;
  } else if (isFinished) {
    elements.countdownStateText.textContent = '倒计时结束';
  } else {
    elements.countdownStateText.textContent = `未开始 · ${formatDurationLabel(state.countdown.durationMs)}`;
  }

  elements.countdownEndText.textContent = countup && state.countdown.startedAtMs
    ? `开始 ${timeFormatter.format(new Date(state.countdown.startedAtMs))}`
    : countup
    ? ''
    : endAtMs
    ? endTimeLabel(endAtMs)
    : '--';

  if (!state.storageAvailable) elements.countdownEndText.textContent = '刷新后无法恢复';
  for (const button of elements.presetButtons) {
    button.disabled = isRunning;
    button.classList.toggle('active', Number(button.dataset.minutes) === durationMinutes);
  }
}

function renderClock() {
  if (isNtpSource(state.source) && !hasValidCalibration() && elements.syncStatusText.textContent !== '校准已过期') {
    state.syncFailed = true;
    setStatus('failed', '校准已过期');
    updateLocalOffset();
  }
  const now = new Date(correctedNowMs());
  const seconds = now.getSeconds() + now.getMilliseconds() / 1000;
  const countup = isCountupTimer();
  let countdownRemainingMs = getCountdownRemainingMs();
  const timerElapsedMs = getTimerElapsedMs();

  if (!countup && !state.restoringTimer && state.countdown.status === 'running' && countdownRemainingMs <= 0) {
    finishCountdown();
    countdownRemainingMs = 0;
  }

  const countdownProgress = state.countdown.durationMs > 0
    ? ((state.countdown.durationMs - countdownRemainingMs) / state.countdown.durationMs) * 100
    : 100;
  const countdownDetail = state.countdown.endAtMs
    ? endTimeLabel(state.countdown.endAtMs)
    : formatDurationLabel(state.countdown.durationMs);

  if (state.displayMode === 'timer') {
    if (state.restoringTimer) {
      setClockText('--:--:--');
      elements.dateLine.textContent = countup ? '正计时' : '倒计时';
      elements.timezoneLine.textContent = '等待时间同步';
      elements.secondsFill.style.width = '0%';
    } else if (countup) {
      setClockText(formatCountup(timerElapsedMs));
      elements.dateLine.textContent = '正计时';
      elements.timezoneLine.textContent = state.countdown.status === 'running'
        ? '正在计时'
        : '正向计时';
      elements.secondsFill.style.width = `${Math.min(100, Math.max(0, (timerElapsedMs % 60000) / 600))}%`;
    } else {
      setClockText(formatCountdown(countdownRemainingMs));
      const holdover = state.countdown.status === 'running' && state.countdown.targetMode === 'end-time'
        && (state.source !== 'ntp' || state.syncFailed || !hasValidCalibration());
      elements.dateLine.textContent = state.countdown.status === 'finished' ? '倒计时结束'
        : holdover ? '倒计时 · ' + (hasValidCalibration() ? '沿用校准' : '校准失效') : '倒计时';
      elements.timezoneLine.textContent = countdownDetail;
      elements.secondsFill.style.width = `${Math.min(100, Math.max(0, countdownProgress))}%`;
    }
  } else {
    setClockText(timeFormatter.format(now));
    elements.dateLine.textContent = dateFormatter.format(now);
    elements.timezoneLine.textContent = `北京时间 · ${clockSourceLabel()}`;
    elements.secondsFill.style.width = `${Math.min(100, (seconds / 60) * 100)}%`;
  }

  document.body.classList.toggle('countdown-running', state.countdown.status === 'running');
  document.body.classList.toggle('countdown-warning',
    state.displayMode === 'timer'
      && !countup
      && state.countdown.status === 'running'
      && countdownRemainingMs <= COUNTDOWN_WARNING_MS);
  document.body.classList.toggle('countdown-finished',
    state.displayMode === 'timer' && !countup && state.countdown.status === 'finished');
  updateCountdownPanel(countdownRemainingMs);

  requestAnimationFrame(renderClock);
}

function updateStatusPanel(data) {
  elements.serverValue.textContent = data.server || '服务器时间';
  elements.ntpDelayValue.textContent = formatDelayMs(state.ntpDelayMs);
  elements.rttValue.textContent = formatDelayMs(state.rttMs);
  elements.updatedValue.textContent = state.lastSyncAtMs
    ? timeFormatter.format(new Date(state.lastSyncAtMs))
    : '--';
  elements.serverOffsetValue.textContent = formatSignedOffset(state.serverOffsetMs);
  updateLocalOffset();
}

function applyClockSample(sample) {
  const calibrated = isNtpSource(sample.data.source);
  const validForMs = (sample.data.staleOkMs ?? DEFAULT_STALE_OK_MS) - (sample.data.cacheAgeMs ?? 0);
  const expiresAt = (sample.receivedAt ?? performance.now()) + validForMs;
  if (calibrated && expiresAt <= performance.now()) {
    throw new Error('NTP calibration has expired');
  }
  const sourceChanged = calibrated !== isNtpSource(state.source);
  if (sourceChanged) {
    state.offsetHistory = [];
  }
  const nextOffset = updateOffsetHistory(sample.clientOffsetMs);

  if (!state.hasSynced || sourceChanged || Math.abs(nextOffset - state.clockOffsetMs) > LARGE_OFFSET_JUMP_MS) {
    state.clockOffsetMs = nextOffset;
  } else {
    state.clockOffsetMs = state.clockOffsetMs * 0.65 + nextOffset * 0.35;
  }

  state.hasSynced = true;
  state.syncFailed = false;
  state.source = sample.data.source;
  state.server = sample.data.server;
  state.ntpDelayMs = sample.data.delayMs;
  state.rttMs = sample.networkRttMs;
  state.serverOffsetMs = sample.data.offsetMs;
  state.lastSyncAtMs = correctedNowMs();
  if (calibrated) {
    state.calibrationOffsetMs = state.clockOffsetMs;
    state.calibrationExpiresAt = expiresAt;
    state.calibratedWallGap = Date.now() - performance.now();
    compensateSleep();
    restoreTimerAfterSync();
    // Only the first trusted calibration can promote a provisional timer.
    if (state.countdown.status === 'running' && state.countdown.epochBasis === 'local') {
      saveCountdown();
    }
  }
  updateStatusPanel(sample.data);

  if (sample.data.source === 'ntp') {
    setStatus('synced', 'NTP 已同步');
  } else if (sample.data.source === 'ntp-stale') {
    setStatus('synced', '沿用最近校准');
  } else {
    setStatus('failed', '使用服务器时间');
  }
}

async function takeClockSample(forceRefresh = false, timeoutMs = REQUEST_TIMEOUT_MS) {
  const startedAt = monotonicEpochMs();
  const url = forceRefresh ? '/api/time?refresh=1' : '/api/time';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let data;
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    if (!response.ok) {
      throw new Error(`Time API returned HTTP ${response.status}`);
    }
    data = await response.json();
    if (!Number.isFinite(data.epochMs)) {
      throw new Error('Time API returned an invalid timestamp');
    }
  } finally {
    clearTimeout(timeout);
  }
  const endedAt = monotonicEpochMs();
  const rttMs = endedAt - startedAt;
  const serverProcessingMs = Number.isFinite(data.serverProcessingMs)
    ? Math.max(0, data.serverProcessingMs)
    : 0;
  const networkRttMs = Math.max(0, rttMs - serverProcessingMs);
  const serverAtClientReceiveMs = data.epochMs + networkRttMs / 2;

  return {
    data,
    receivedAt: endedAt - performance.timeOrigin,
    rttMs,
    networkRttMs,
    serverProcessingMs,
    clientOffsetMs: serverAtClientReceiveMs - endedAt
  };
}

function selectClockSample(samples) {
  const availableSamples = samples
    .filter((sample) => sample
      && sample.data
      && Number.isFinite(sample.data.epochMs)
      && Number.isFinite(sample.clientOffsetMs)
      && Number.isFinite(sample.networkRttMs))
    .sort((a, b) => a.networkRttMs - b.networkRttMs);

  if (availableSamples.length === 0) {
    return null;
  }

  const sourceRank = (sample) => sample.data.source === 'ntp' ? 0 : sample.data.source === 'ntp-stale' ? 1 : 2;
  const bestRank = Math.min(...availableSamples.map(sourceRank));
  const validSamples = availableSamples.filter((sample) => sourceRank(sample) === bestRank);

  const fastest = validSamples[0];
  const medianRtt = median(validSamples.map((sample) => sample.networkRttMs)) ?? fastest.networkRttMs;
  const rttLimit = Math.max(10, fastest.networkRttMs + 12, medianRtt * 1.8);
  const offsetMedian = median(validSamples.map((sample) => sample.clientOffsetMs));
  const offsetLimit = Math.max(25, fastest.networkRttMs + 10);
  const stableSamples = validSamples.filter((sample) =>
    Math.abs(sample.clientOffsetMs - offsetMedian) <= offsetLimit);
  if (stableSamples.length <= validSamples.length / 2) {
    return null;
  }
  const usableSamples = stableSamples.filter((sample) => sample.networkRttMs <= rttLimit);
  if (usableSamples.length === 0) return null;
  const robustOffset = weightedAverage(usableSamples);
  const representative = usableSamples
    .slice()
    .sort((a, b) => {
      const offsetDiff = Math.abs(a.clientOffsetMs - robustOffset) - Math.abs(b.clientOffsetMs - robustOffset);
      return offsetDiff !== 0 ? offsetDiff : a.networkRttMs - b.networkRttMs;
    })[0];

  return {
    ...representative,
    clientOffsetMs: robustOffset,
    networkRttMs: fastest.networkRttMs,
    syncStats: {
      totalSamples: samples.length,
      validSamples: validSamples.length,
      usedSamples: usableSamples.length,
      fastestRttMs: fastest.networkRttMs,
      medianRttMs: medianRtt
    }
  };
}

function syncClock(options = {}) {
  if (!state.syncPromise) {
    state.syncPromise = performClockSync(options).finally(() => {
      state.syncPromise = null;
    });
  }
  return state.syncPromise;
}

async function performClockSync(options) {
  const forceRefresh = options.forceRefresh === true;
  const showPending = options.showPending !== false;
  const sampleCount = options.samples || 3;
  const samples = [];
  const errors = [];
  const deadlineMs = performance.now() + SYNC_ROUND_TIMEOUT_MS;

  elements.syncButton.disabled = true;
  if (showPending) {
    setStatus('pending', '正在同步');
  }

  try {
    for (let index = 0; index < sampleCount; index += 1) {
      const remainingMs = deadlineMs - performance.now();
      if (remainingMs <= 0) {
        break;
      }
      try {
        samples.push(await takeClockSample(forceRefresh && index === 0, Math.min(REQUEST_TIMEOUT_MS, remainingMs)));
      } catch (error) {
        errors.push(error);
        break;
      }

      if (index < sampleCount - 1) {
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }

    const preferred = selectClockSample(samples);

    if (!preferred) {
      throw new AggregateError(errors, 'No usable API time sample');
    }

    applyClockSample(preferred);
  } catch (error) {
    console.error(error);
    state.syncFailed = true;
    setStatus('failed', '同步失败');
  } finally {
    elements.syncButton.disabled = false;
  }
}

function scheduleSync() {
  clearInterval(state.syncTimer);
  state.syncTimer = setInterval(() => {
    syncClock({ samples: AUTO_SYNC_SAMPLES, showPending: false }).catch((error) => console.error(error));
  }, SYNC_INTERVAL_MS);
}

async function toggleFullscreen() {
  if (!document.fullscreenElement) {
    await document.documentElement.requestFullscreen();
  } else {
    await document.exitFullscreen();
  }
}

function updateFullscreenState() {
  document.body.classList.toggle('fullscreen-active', Boolean(document.fullscreenElement));
  requestAnimationFrame(fitClockText);
}

function toggleTheme() {
  document.body.classList.toggle('light');
  writeStorage(THEME_STORAGE_KEY, document.body.classList.contains('light') ? 'light' : 'dark');
}

function init() {
  if (readStorage(THEME_STORAGE_KEY) === 'light') {
    document.body.classList.add('light');
  }

  loadCountdown();
  setDisplayMode(readStorage(MODE_STORAGE_KEY), false);
  window.addEventListener('storage', (event) => {
    if (event.key === COUNTDOWN_STORAGE_KEY || event.key === null) reloadChangedTimer();
  });
  window.addEventListener('pagehide', () => {
    if (state.countdown.status === 'running' && state.countdown.epochBasis === 'local') saveCountdown();
  });

  elements.syncButton.addEventListener('click', () => {
    syncClock({ forceRefresh: true, samples: MANUAL_SYNC_SAMPLES }).catch((error) => console.error(error));
  });
  elements.themeButton.addEventListener('click', toggleTheme);
  elements.fullscreenButton.addEventListener('click', () => {
    toggleFullscreen().catch((error) => console.error(error));
  });
  document.addEventListener('fullscreenchange', updateFullscreenState);
  window.addEventListener('resize', () => requestAnimationFrame(fitClockText));
  elements.clockModeButton.addEventListener('click', () => setDisplayMode('clock'));
  elements.countdownModeButton.addEventListener('click', () => setDisplayMode('timer'));
  elements.timerCountdownButton.addEventListener('click', () => setTimerType('countdown'));
  elements.timerCountupButton.addEventListener('click', () => setTimerType('countup'));
  elements.durationInput.addEventListener('change', () => {
    setCountdownDuration(readDurationMs() / 60000);
  });
  elements.countdownStartButton.addEventListener('click', () => {
    if (state.countdown.status === 'paused') {
      startCountdown(state.countdown.remainingMs);
    } else {
      startCountdown();
    }
  });
  elements.countdownPauseButton.addEventListener('click', pauseCountdown);
  elements.countdownResetButton.addEventListener('click', resetCountdown);
  elements.timerEndButton.addEventListener('click', finishCountdown);
  elements.countdownEndTimeButton.addEventListener('click', startCountdownToEndTime);

  for (const button of elements.presetButtons) {
    button.addEventListener('click', () => {
      setCountdownDuration(Number(button.dataset.minutes));
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      reloadChangedTimer();
      syncClock({ samples: AUTO_SYNC_SAMPLES, showPending: false }).catch((error) => console.error(error));
    }
  });

  updateLocalOffset();
  renderClock();
  syncClock({ forceRefresh: true, samples: MANUAL_SYNC_SAMPLES }).catch((error) => console.error(error));
  scheduleSync();
}

init();
