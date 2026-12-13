# Development Notes

This document describes the architecture, time-sync algorithm, frontend behavior, and maintenance workflow for NTP Web Clock.

## Goal

The project provides a browser-visible clock for exam rooms, classrooms, and internal dashboards. The browser display should follow a trusted NTP source rather than relying only on the viewer computer's local clock.

## Architecture

```text
Browser UI
  -> HTTP /api/time or /api/time/sync
Node.js server
  -> UDP NTP requests
Configured NTP sources
```

The browser cannot use NTP directly, so the backend performs NTP sampling and exposes calibrated time over HTTP.

## Stack

- Node.js 18+
- Native `http` server.
- Native UDP NTP client.
- Plain HTML, CSS, and JavaScript.
- Node.js built-in test runner, `node --test`.
- No external npm dependencies.

## Directory Layout

```text
ntp-web-clock/
├── public/
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── src/
│   ├── server.js
│   └── ntp.js
├── test/
│   └── ntp.test.js
├── deploy/
│   └── ntp-web-clock.service
├── README.md
├── DEPLOYMENT.md
├── DEVELOPMENT.md
├── TIMESTAMP_LOG.md
└── package.json
```

## Backend

`src/server.js` handles:

- Static files from `public/`.
- `/api/time`
- `/api/time/sync`
- `/api/time.txt`
- `/api/health`
- Short-term NTP cache.
- Stale NTP fallback.
- System-time fallback when no NTP result is available.

Important environment variables:

```text
HOST=0.0.0.0
PORT=8080
TIMEZONE=Asia/Shanghai
NTP_SERVERS=<NTP_SERVER_1>,<NTP_SERVER_2>,<NTP_SERVER_3>
NTP_TIMEOUT_MS=900
NTP_MIN_INTERVAL_MS=1500
CACHE_MAX_AGE_MS=1500
STALE_OK_MS=300000
API_SYNC_SAMPLES=5
API_SYNC_MIN_INTERVAL_MS=10000
```

`src/ntp.js` implements NTP packet creation, timestamp conversion, response parsing, and offset/delay calculation.

## NTP Selection

The backend queries all configured NTP servers and selects the best valid result:

1. Reject invalid responses, invalid stratum values, unsafe leap states, and impossible negative delays.
2. Normalize each sample against its monotonic receive timestamp so a server wall-clock adjustment cannot split otherwise agreeing samples.
3. Find the median calibration and a tolerance of twice the lower median source uncertainty, with a 10 ms floor. Uncertainty includes delay, root delay, and root dispersion. Using the lower middle uncertainty for even source counts prevents one of two responders from widening the tolerance. Reject outliers and require a majority of the responding sources.
4. Prefer lower NTP round-trip delay among the agreeing sources; break ties with smaller absolute offset.

This is a lightweight consistency filter, not a full NTP clock-discipline implementation or authenticated NTP. A sole responding source stays usable for availability; two disagreeing sources fail calibration. The API exposes the source counts and accepted candidates.

UDP elapsed time, cache age, burst filtering, cooldowns, and HTTP processing duration use `performance.now()`. Epoch timestamps remain Unix milliseconds. Socket settlement is idempotent; the error listener remains installed so late DNS/connect failures are handled after timeout or close.

Standard four-timestamp NTP formulas are used:

```text
offset = ((receive - requestSent) + (transmit - responseReceived)) / 2
delay  = (responseReceived - requestSent) - (transmit - receive)
```

## `/api/time/sync`

The enhanced API runs multiple backend NTP samples. It is useful for external systems that want a single call with better filtering.

Algorithm:

1. Collect `samples` NTP results.
2. Drop invalid samples.
3. Sort by non-negative NTP delay.
4. Compute the offset median across valid samples. Require a strict majority within the tolerance before filtering delay.
5. Exclude high-delay samples from the agreeing group and compute a delay-weighted average.
6. Reject an inconsistent round and preserve the previous trusted cache.

`samples` is capped at `9` to protect NTP sources from accidental high-frequency calls.
Concurrent burst requests are coalesced, and successful or failed burst attempts share a global cooldown controlled by `API_SYNC_MIN_INTERVAL_MS`.

Ordinary, forced, and text requests share `NTP_MIN_INTERVAL_MS` (default 1500 ms), measured from the latest pool attempt, including failures. During a burst they reuse a fresh result or join one pool query. The running burst checks the samples collected so far before sharing a result. Only a successful completed burst updates the main cache. A burst may reuse a fresh or in-flight ordinary sample as its first result. If every fresh attempt fails, the cached first sample cannot turn the burst into a success. Cooldown reuse never extends stale-sample lifetime.

## Frontend Time Model

`public/app.js` periodically calls `/api/time`. For each HTTP sample:

```text
networkRttMs = httpRoundTripMs - serverProcessingMs
serverAtReceiveMs = epochMs + networkRttMs / 2
clientOffsetMs = serverAtReceiveMs - (performance.timeOrigin + performance.now())
```

The displayed time is then:

```text
performance.timeOrigin + performance.now() + smoothedClientOffsetMs
```

The frontend groups samples by source quality, requires majority agreement in the preferred group, filters high latency, and smooths accepted offsets. If the round fails, the full-screen clock indicates holdover. The remaining lifetime is the API's `staleOkMs` minus the sample age and time since receipt. Older servers default to a five-minute lifetime. A system fallback or expired calibration disables new end-time timers.

Only one sync round can run at a time. Requests (including body reads) abort after 3 seconds, and a round has an 8-second budget. Failed rounds release the controls and permit the next scheduled retry.

## Sync Frequency

The frontend uses:

- Automatic sync every 10 seconds.
- Multiple HTTP samples per automatic sync.
- More samples for first sync and manual sync.
- Forced backend NTP refresh for manual sync.

The server also caches fresh NTP samples briefly so normal browser traffic does not hit NTP for every HTTP request.

## Timer

The timer has two modes:

- Countdown.
- Count-up.

Count-up and duration countdown use monotonic runtime anchors, so calibration changes do not change the elapsed duration. Target end-time countdowns follow the calibrated epoch deadline. Running timer persistence stores calibrated epoch timestamps for recovery across page loads; restored calibrated timers wait for `ntp` or `ntp-stale` without expiring or overwriting their saved deadline. A system fallback can update the clock display but cannot restore those timers or replace their last NTP time base. Reset remains available during recovery.

Timers can start locally before calibration. Their saved `epochBasis` is `local`; reloading restores the last saved duration/result paused, since the unsynchronized deadline cannot be compared with NTP safely. Once NTP calibration succeeds in the original page, subsequent saves use `epochBasis: ntp`. Absolute end-time starts require an NTP calibration.

The visible controls are start, stop/end, pause, and reset. Both running and paused timers can be stopped; count-up preserves the result until the next start/reset. Countdown mode also supports duration presets and a target end time.

Same-origin tabs share timer actions through storage events. Before saving, each tab compares the current record with the last one it read or wrote. Routine calibration leaves the timer record alone, except when a provisional timer first becomes calibrated. If storage access fails the clock and controls keep running in memory.

On wake, the app compensates a gap in monotonic time only when both the trusted calibration change and the local wall clock confirm it. A local clock adjustment by itself cannot add time. A running countdown locks the duration and target fields. A target still in the future, including the last fraction of a second, stays on the same day. Targets at or before now roll to the next day and are labeled accordingly.

## Diagnostics

The UI separates:

- NTP source: selected server for backend NTP sample.
- NTP delay: backend UDP round-trip to NTP.
- Web round-trip: browser-to-HTTP API round-trip estimate.
- Server time offset: NTP time minus the server system clock.
- Device time offset: the calibrated display time minus the browser device's current system time (`Date.now()`). The display shows the magnitude prefixed by “慢” for a slow device or “快” for a fast device. Zero has no prefix.

Both offsets are diagnostic. The device estimate updates on each accepted calibration, including a still-valid cached NTP sample. It is cleared when calibration expires or the API falls back to system time. Display units switch from milliseconds to seconds at one second and to days at one day. The three decimal places are a display convention. Browser timer resolution and network delay limit accuracy.

## Development Workflow

```bash
npm test
npm start
```

Recommended checks before committing:

```bash
node --check public/app.js
node --check src/server.js
npm test
```

When changing UI layout, verify at least:

- Desktop width around `1366px`.
- Narrow desktop around `1024px`.
- Mobile width around `375px`.
- Fullscreen mode.

## Repository Hygiene

- Keep real deployment IPs, private NTP hosts, usernames, and deployment paths out of committed files.
- Use placeholders such as `<SERVER_IP>`, `<APP_DIR>`, and `<NTP_SERVER_1>`.
- Keep machine-specific upload details in `TIMESTAMP_LOG.md`.
- Do not commit `.playwright-cli/`, `node_modules/`, local logs, or screenshots.
