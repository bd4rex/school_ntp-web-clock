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
CACHE_MAX_AGE_MS=1500
STALE_OK_MS=300000
API_SYNC_SAMPLES=5
API_SYNC_MIN_INTERVAL_MS=10000
```

`src/ntp.js` implements NTP packet creation, timestamp conversion, response parsing, and offset/delay calculation.

## NTP Selection

The backend queries all configured NTP servers and selects the best valid result:

1. Reject invalid responses, invalid stratum values, and unsafe leap states.
2. Prefer lower NTP round-trip delay.
3. If delay is similar, prefer smaller absolute offset.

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
4. Drop samples with unusually high delay.
5. Compute offset median.
6. Drop offset outliers.
7. Use a delay-weighted average for the final offset.

`samples` is capped at `9` to protect NTP sources from accidental high-frequency calls.
Concurrent burst requests are coalesced, and successful or failed burst attempts share a global cooldown controlled by `API_SYNC_MIN_INTERVAL_MS`.

## Frontend Time Model

`public/app.js` periodically calls `/api/time`. For each HTTP sample:

```text
networkRttMs = httpRoundTripMs - serverProcessingMs
serverAtReceiveMs = epochMs + networkRttMs / 2
clientOffsetMs = serverAtReceiveMs - clientReceiveMs
```

The displayed time is then:

```text
Date.now() + smoothedClientOffsetMs
```

The frontend takes multiple HTTP samples per sync round, filters high latency and outliers, and smooths the offset with a rolling window.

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

Both modes use calibrated browser time, not raw `Date.now()` alone. The visible controls are start, stop/end, pause, and reset. Countdown mode also supports duration presets and a target end time.

State is persisted in browser storage so refreshes can keep the current timer view.

## Diagnostics

The UI separates:

- NTP source: selected server for backend NTP sample.
- NTP delay: backend UDP round-trip to NTP.
- Web round-trip: browser-to-HTTP API round-trip estimate.
- Server time offset: server system clock offset against NTP.

Server offset is diagnostic only. It is not applied twice to the frontend display.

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
