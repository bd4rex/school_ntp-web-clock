# Timestamp Log

This file records repository upload and handoff events. It is intentionally separate from Git commit history so the project can be tracked across different GitHub repositories, deployment hosts, and developer machines.

Keep entries short, factual, and timestamped. Do not write private passwords, tokens, or unmasked internal addresses here.

## Current Repository

| Field | Value |
| --- | --- |
| Repository | `https://github.com/bd4rex/school_ntp-web-clock.git` |
| Default branch | `main` |
| Visibility at first upload | `private` |
| Local project directory | `<LOCAL_PROJECT_DIR>` |
| Runtime config policy | Internal NTP hosts, server IPs, usernames, and deploy paths are represented with placeholders in committed files |

## Entries

### 2026-06-03 10:00:39 CST

- Event: Initial GitHub upload.
- Repository: `https://github.com/bd4rex/ntp-web-clock.git`
- Branch: `main`
- Commit before sanitization: `0e47f27f599b1b36decc53c51a4ec9816353c7e1`
- Notes: Repository was created as private. The project was initialized as an independent Git repository inside `ntp-web-clock`, not from the parent workspace directory.

### 2026-06-03 10:04:01 CST

- Event: Sanitization and documentation pass prepared.
- Reason: Replace site-specific NTP hosts, server IPs, usernames, and deploy paths with placeholders so the repository can be reused across environments.
- Result: Initial commit was amended locally before force-push because the first upload contained site-specific deployment examples.
- Sanitized base commit: `852d3bb67aa180bd86c7b472084e990f9a1db44b`

### 2026-06-03 10:06:22 CST

- Event: Timestamp log finalized for repository and machine handoff.
- Repository: `https://github.com/bd4rex/ntp-web-clock.git`
- Branch: `main`
- Notes: Use this file together with `git log --oneline --decorate --all` and `git remote -v` when switching between repositories or developer machines.

### 2026-07-10 14:43:20 CST

- Event: Local P1/P2 review remediation completed.
- Branch: `main`
- Base commit: `91beb77`
- Changes: hardened HTTP URL parsing, validated NTP response origin/timestamp, coalesced burst sync requests with a cooldown, corrected health stale semantics, and fixed count-up rounding.
- Validation: 7 automated tests passed; desktop, mobile, timer, and fullscreen UI checks passed.
- Upload state: local working tree only; not committed, pushed, or deployed in this entry.

### 2026-07-10 14:55:19 CST

- Event: Review fixes pushed to GitHub and deployed.
- Repository: `https://github.com/bd4rex/ntp-web-clock.git`
- Branch: `main`
- Runtime change commit: `df473e9`
- Deployment target: `<DEPLOYMENT_SERVER>` using the existing server-specific systemd unit and NTP configuration.
- Validation: remote 7/7 tests passed; `/api/time` and `/api/health` returned fresh NTP data; hostile Host request did not stop the service; desktop, mobile, count-up, countdown, and fullscreen UI checks passed.
- Version marker: deployment directory contains `.deployed-commit` for cross-machine comparison.

### 2026-09-08 08:29:25 CST

- Event: September review remediation prepared for merge and deployment.
- Repository: `https://github.com/bd4rex/ntp-web-clock.git`
- Branch: `codex/september-review-fixes`; target branch: `main`.
- Base commit: `a06ef36`.
- Changes: late DNS/connect error handling; monotonic NTP/API/browser timing; safe calibrated and provisional timer recovery; NTP source consensus; browser sync timeout/coalescing; ordinary/forced/burst acquisition limits; paused timer stop; deployment and algorithm documentation.
- Verification: 35 regression tests passed across the focused local suites and on the deployment server's Node.js 22 runtime. Browser desktop/mobile/fullscreen, light theme, pause/stop, skewed-clock reload, fallback recovery, and timeout/retry checks passed. Three configured NTP sources agreed in a direct server-side probe.
- Upload state: candidate tested in a separate `<STAGING_DIR>`; production still on the base commit at this point. See the following release entry for the completed merge/deployment.

### 2026-09-08 08:38:46 CST

- Event: September review fixes merged, pushed to GitHub, and deployed.
- Repository: `https://github.com/bd4rex/ntp-web-clock.git`
- Branch: `main`; merged from `codex/september-review-fixes`.
- Runtime change commit: `782b69a`; merge commit: `b2326d4`.
- Deployment target: `<DEPLOYMENT_SERVER>`. The installed systemd unit and site-specific NTP configuration were preserved; the previous `a06ef36` deployment was retained for rollback.
- Verification: 35 regression tests passed on the deployment server's Node.js 22 runtime. Live JSON, burst, text, and health APIs passed; all three configured NTP sources agreed; repeated forced requests reused the acquisition cache. Desktop, mobile, fullscreen, timer recovery, and pause/stop browser checks passed with no console errors or warnings.
- Version tracking: this release-log-only commit is the final deployment revision. Compare the server's `.deployed-commit` with `git rev-parse main` and the remote `main` branch; runtime files remain those of merge commit `b2326d4`.

### 2026-12-12 16:11:16 CST

- Repository handoff from `https://github.com/bd4rex/ntp-web-clock.git` to `https://github.com/bd4rex/school_ntp-web-clock.git`. Local origin and the current clone instructions now use the new address.
- Branch `codex/december-clock-fixes` based on `main` at `e079b18`. The prior deployment was `2c5008c`.
- Prepared the three P1 and six P2 fixes from the December review. Changes cover sample agreement, cross-tab timer actions, sleep recovery, holdover status, end-time boundaries, ordinary API latency, storage errors, fullscreen sizing and running timer controls.
- Local verification included 50 passing tests, three full-screen modes at six viewport sizes and isolated browser checks for conflicting samples, two tabs, suspended monotonic time, unavailable storage and a slow NTP source.
- Upload and deployment status are recorded in the release entry below.

### 2026-12-12 20:20:45 CST

- Released to `https://github.com/bd4rex/school_ntp-web-clock.git` on `main`. Fix commit `73c9f88` was merged as `c2fccab`.
- Activated the tested build on `<DEPLOYMENT_SERVER>`. Retained `2c5008c` for rollback and preserved the site-specific systemd and NTP settings.
- All 50 tests passed locally and on the deployment host with Node.js 22. After the switch, live JSON, text, health and enhanced time endpoints passed. All three campus sources agreed.
- Browser verification on the production URL covered countdown reload, cross-tab pause and end, count-up stop and 320-pixel fullscreen. The simulated storage, sleep and network failures were confined to local tests.
- The release-log commit following `c2fccab` changes only this document. Compare the deployment marker with the remote `main` commit when handing off.

### 2026-12-13 12:33:00 CST

- Local changes on `main` based on `890dd44` in `https://github.com/bd4rex/school_ntp-web-clock.git`. No upload or deployment in this entry.
- Added the device time offset and fast/slow indication beside the server offset. Both use the same sign convention. An expired calibration or system fallback clears the device reading.
- All 53 tests passed. Browser checks covered real NTP calibration, simulated device skew, calibration expiry and recovery, light and dark themes, narrow screens, timer mode and fullscreen.

### 2026-12-13 12:37:38 CST

- Pushed `codex/device-time-offset` at `2c08ea3` to `https://github.com/bd4rex/school_ntp-web-clock.git` and merged it into `main` as `1e5bd02`.
- Deployed the frontend, tests and documentation to `<DEPLOYMENT_SERVER>` without restarting the service. Preserved the installed systemd unit and the NTP settings. Verified a rollback copy of `890dd44`.
- All 53 tests passed locally and on the deployment server with Node.js 22. All three NTP sources agreed. Production checks confirmed the device offset and direction, manual refresh, light and dark themes, five viewport widths and hidden diagnostics in fullscreen.
- The release-log commit after `1e5bd02` updates only this record. Its SHA is the deployment marker for comparison with GitHub `main`.

### 2026-12-13 12:42:06 CST

- Local display update on `main` based on `a53885e`. The device offset now uses a single fast or slow label with the unsigned magnitude. The server offset retains its sign.
- All 53 tests passed. Verified the diagnostic row at 1366, 1024 and 320 pixels. No upload or deployment in this entry.

### 2026-12-13 12:46:59 CST

- Published `codex/plain-device-offset` at `2c9b2ec` to `https://github.com/bd4rex/school_ntp-web-clock.git` and merged into `main` at `12230bb`.
- Deployed the fast/slow wording on `<DEPLOYMENT_SERVER>` without restarting the service. Retained a verified rollback copy of `a53885e` and the existing NTP configuration.
- All 53 tests passed locally and on the server with Node.js 22. The three NTP sources agreed. Live checks covered the device and server offset labels, manual sync, 1366, 375 and 320 pixel layouts, and fullscreen.
- The release-log commit following `12230bb` is the final deployment marker.

## Handoff Checklist

When switching to another computer:

```bash
git clone https://github.com/bd4rex/school_ntp-web-clock.git ntp-web-clock
cd ntp-web-clock
npm test
```

Then create a local, uncommitted deployment override or edit the systemd unit on the server:

```text
NTP_SERVERS=<NTP_SERVER_1>,<NTP_SERVER_2>,<NTP_SERVER_3>
WorkingDirectory=<APP_DIR>
```

When switching to another repository:

1. Record the old repository URL, new repository URL, branch, and commit ID here.
2. Confirm `git remote -v`.
3. Confirm `git status --short --branch`.
4. Push the intended branch.
5. Run `npm test` after cloning from the new remote.

When deploying to another server:

1. Record the deployment date here without writing private addresses unless they are masked.
2. Replace `<SERVER_IP>`, `<APP_DIR>`, and `<NTP_SERVER_*>` in local deployment files.
3. Verify `/api/health`.
4. Verify browser desktop, mobile, and fullscreen layouts.
