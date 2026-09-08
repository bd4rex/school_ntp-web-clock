# Deployment Guide

This guide explains how to deploy NTP Web Clock on a Linux server. All organization-specific addresses, usernames, and paths are represented as placeholders.

## Placeholders

Replace these before deployment:

| Placeholder | Meaning |
| --- | --- |
| `<SERVER_IP>` | Server address users open in the browser |
| `<SERVER_NAME>` | DNS name, such as `clock.example.edu` |
| `<DEPLOY_USER>` | Linux account that runs the service |
| `<APP_DIR>` | Application directory, such as `/opt/ntp-web-clock` or `%h/apps/ntp-web-clock` |
| `<NTP_SERVER_1>` | Primary NTP source |
| `<NTP_SERVER_2>` | Secondary NTP source |
| `<NTP_SERVER_3>` | Tertiary NTP source |

## Requirements

- Linux server.
- Node.js 18 or later.
- UDP 123 access from the server to the configured NTP sources.
- TCP access to the selected web port, or a reverse proxy such as nginx or Caddy.

Check Node.js:

```bash
node -v
```

The project has no external npm dependencies, so `npm install` is not required.

## Runtime Parameters

The service is configured with environment variables:

```ini
Environment=HOST=0.0.0.0
Environment=PORT=8080
Environment=TZ=Asia/Shanghai
Environment=TIMEZONE=Asia/Shanghai
Environment=NTP_SERVERS=<NTP_SERVER_1>,<NTP_SERVER_2>,<NTP_SERVER_3>
Environment=NTP_TIMEOUT_MS=900
Environment=NTP_MIN_INTERVAL_MS=1500
Environment=CACHE_MAX_AGE_MS=1500
Environment=STALE_OK_MS=300000
Environment=API_SYNC_SAMPLES=5
Environment=API_SYNC_MIN_INTERVAL_MS=10000
```

| Parameter | Purpose | Notes |
| --- | --- | --- |
| `HOST` | Bind address | Use `0.0.0.0` for direct LAN access, `127.0.0.1` behind a reverse proxy |
| `PORT` | HTTP port | Default `8080` |
| `TZ` | Node process timezone | Usually `Asia/Shanghai` for China deployments |
| `TIMEZONE` | Timezone reported by the API | Usually matches `TZ` |
| `NTP_SERVERS` | Comma-separated NTP sources | Replace with reachable internal or public NTP hosts |
| `NTP_TIMEOUT_MS` | Per-source NTP timeout | Internal networks can use `500-900`; public networks may need `1000-1500` |
| `NTP_MIN_INTERVAL_MS` | Minimum interval between ordinary/forced NTP attempts, including failures | Default `1500`; bounded burst sampling has its own cooldown |
| `CACHE_MAX_AGE_MS` | Fresh NTP cache duration | Recommended `1500` for web clock usage |
| `STALE_OK_MS` | How long to reuse the latest NTP calibration after temporary NTP failure | Recommended `300000` |
| `API_SYNC_SAMPLES` | Default samples for `/api/time/sync` | Recommended `5` |
| `API_SYNC_MIN_INTERVAL_MS` | Global cooldown between backend burst sync attempts | Recommended `10000` |

## Manual Run

Copy or clone the repository to `<APP_DIR>`:

```bash
cd <APP_DIR>
npm test
HOST=0.0.0.0 PORT=8080 NTP_SERVERS=<NTP_SERVER_1>,<NTP_SERVER_2>,<NTP_SERVER_3> npm start
```

Open:

```text
http://<SERVER_IP>:8080/
```

Check the API:

```bash
curl http://<SERVER_IP>:8080/api/health
curl http://<SERVER_IP>:8080/api/time
```

## User-Level systemd Deployment

The included unit file uses a user-level service. Edit `deploy/ntp-web-clock.service` before installing it:

```ini
WorkingDirectory=%h/apps/ntp-web-clock
Environment=NTP_SERVERS=<NTP_SERVER_1>,<NTP_SERVER_2>,<NTP_SERVER_3>
```

Install and start:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/ntp-web-clock.service ~/.config/systemd/user/
loginctl enable-linger <DEPLOY_USER>
systemctl --user daemon-reload
systemctl --user enable --now ntp-web-clock.service
```

Status and logs:

```bash
systemctl --user status ntp-web-clock.service
journalctl --user -u ntp-web-clock.service -n 80 --no-pager
```

Restart after updates:

```bash
systemctl --user restart ntp-web-clock.service
systemctl --user is-active ntp-web-clock.service
```

## Updating A Deployment

Recommended flow:

```bash
cd <APP_DIR>
git pull --ff-only
npm test
systemctl --user restart ntp-web-clock.service
systemctl --user status ntp-web-clock.service
```

Preserve the installed systemd unit and site-specific NTP configuration when replacing application files. The repository unit contains generic example settings.

If uploading packaged files instead of using Git, keep the previous version:

```bash
mv <APP_DIR> <APP_DIR>.previous
mv <APP_DIR>.upload <APP_DIR>
systemctl --user restart ntp-web-clock.service
```

Rollback:

```bash
systemctl --user stop ntp-web-clock.service
mv <APP_DIR> <APP_DIR>.bad
mv <APP_DIR>.previous <APP_DIR>
systemctl --user start ntp-web-clock.service
```

## Server System Time

The page display is based on backend NTP sampling, not only on server system time. Still, the server system clock should use the same trusted NTP group so fallback behavior and diagnostics remain stable.

For `systemd-timesyncd`, create a site-specific file:

```bash
sudo mkdir -p /etc/systemd/timesyncd.conf.d
sudo tee /etc/systemd/timesyncd.conf.d/10-ntp-web-clock.conf >/dev/null <<'EOF'
[Time]
NTP=<NTP_SERVER_1> <NTP_SERVER_2> <NTP_SERVER_3>
FallbackNTP=<NTP_SERVER_1> <NTP_SERVER_2> <NTP_SERVER_3>
PollIntervalMinSec=16
PollIntervalMaxSec=64
EOF
sudo systemctl restart systemd-timesyncd
```

Verify:

```bash
timedatectl timesync-status
```

## Reverse Proxy

For website deployment, run Node locally:

```ini
Environment=HOST=127.0.0.1
Environment=PORT=8080
```

nginx example:

```nginx
server {
    listen 80;
    server_name <SERVER_NAME>;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

## Validation Checklist

- `npm test` passes.
- `systemctl --user is-active ntp-web-clock.service` returns `active`.
- `/api/health` returns JSON.
- `/api/time` returns `source: "ntp"` or `source: "ntp-stale"` during short NTP outages.
- Browser clock shows `NTP 已同步` after successful sync.
- Fullscreen mode hides controls and keeps the clock body visible.
- Mobile timer layout has no horizontal overflow.
- A running timer survives a reload with a skewed client clock and resumes after API calibration.
- Paused count-up timers can be stopped while preserving the result.

## Troubleshooting

If the page falls back to `system` time:

- Confirm `NTP_SERVERS` is reachable from the server.
- Confirm UDP 123 is allowed by firewall and routing.
- Check `journalctl --user -u ntp-web-clock.service`.
- Increase `NTP_TIMEOUT_MS` for slow public networks.

If the page is unavailable:

- Confirm `HOST` and `PORT`.
- Confirm the firewall allows the port.
- Confirm reverse proxy target matches `HOST` and `PORT`.
- Check whether another service already uses the port.
