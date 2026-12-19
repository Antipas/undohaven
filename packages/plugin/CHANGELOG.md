# Changelog

## 0.1.20

Package description and keywords now name backup, rollback, rescue, upgrade, and migration. The README leads with `dsh plugin --profile web add dsh-undohaven` and the dsh `>=0.2.1-rc.5 <0.4.0` range.

## 0.1.19

`GET /api/undohaven/token` accepts a same-origin browser GET that omits `Origin`. Chromium does not send `Origin` on that request, so the settings page received 403 and could not load status or snapshots. The route still requires the loopback host. It allows a matching `Origin`, `Sec-Fetch-Site: same-origin`, or a `Referer` whose origin is that host. Any other `Sec-Fetch-Site`, a cross-origin `Referer`, or a request with none of those signals is rejected.

## 0.1.18

Activation no longer reads `ctx.connection` before that service is injected, so a strict context does not throw and the loopback routes still mount. The settings page registers `settings.section` after `settings.plugins.tab` was removed. `engines.dsh` is `>=0.2.1-rc.5 <0.4.0`.

## 0.1.17

The settings tab lists `cordis.patch.yml` backups by time and differing key names, and points at poison-message quarantine. Backup contents are not shown.

## 0.1.16

Depends on undohaven-core 0.1.19.

## 0.1.15

Source review against dsh 0.2.3-alpha.3. This package does not use tool executors or slot DOM selectors. A live alpha.3 run is still required for the settings tab. Re-exports `dropFile` and `takeDrop`. `POST /api/undohaven/guard/update` waits until no turn is open and records any turn still running before an update that restarts dsh. The next boot prompts to continue those turns, and the settings tab shows that prompt.

Startup notices when `cordis.patch.yml` is an empty template beside a `.bak-*` file and shows that in the settings tab. While dsh is running, each real change to that file is kept as an encrypted version. The tab points at `undohaven guard repair 400` and `undohaven guard undo 400`.

## 0.1.12

`auth.json`, `*.key`, `*.pem`, and `id_rsa` / `id_ed25519` are never part of a snapshot. `.env` and `.credentials.yaml` stay out unless credential backup is turned on. Depends on undohaven-core 0.1.15.

## 0.1.11

Depends on undohaven-core 0.1.14. No plugin behavior change in this release.

## 0.1.10

The plugin watches `storages/*.json` while dsh is running and keeps the previous copy locally. The settings tab can restore only scheduled tasks, or one session. Pro uploads those local copies on the existing snapshot timer. `undohaven-core` is pinned to 0.1.13.

## 0.1.9

The settings tab links English Pro to `https://undohaven.com/pricing` and 专业版 to `https://undohaven.com/zh/pricing`.

## 0.1.8

Loopback routes require a per-install `0600` token and a same-host Origin. Guard baselines installed plugins on startup. Pro accounts also pin a pre-change snapshot. `undohaven-core` is pinned to 0.1.10.

## 0.1.7

The settings tab links Pro and any upgrade prompt to `https://undohaven.com/pricing?utm_source=plugin`.

## 0.1.6

`cordis.patch.yml` uses `insert:` so `dsh plugin add` loads the plugin layer.
