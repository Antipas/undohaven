# Changelog

## 0.1.11

Package description and keywords now name session-log upload, dsh, and deepseek-harness. The README leads with `dsh plugin --profile web add dsh-log-gate`.

## 0.1.10

`GET /api/log-gate/token` accepts a same-origin browser GET that omits `Origin`. Chromium does not send `Origin` on that request, so the settings page received 403 and could not load status. The route still requires the loopback host. It allows a matching `Origin`, `Sec-Fetch-Site: same-origin`, or a `Referer` whose origin is that host. Any other `Sec-Fetch-Site`, a cross-origin `Referer`, or a request with none of those signals is rejected.

## 0.1.9

Activation no longer reads `ctx.connection` before that service is injected. The settings page registers `settings.section`. `dsh-log-gate audit` treats a profile that lists `dsh-log-gate` in `dsh.profile.bundles` as enabled. `engines.dsh` is `>=0.2.1-rc.5 <0.4.0`.

## 0.1.8

The patch reader skips MCP `env` and `headers` values, so a plaintext token in `cordis.patch.yml` is not copied into the audit object.

The readme states that this gate does not see shell uploads to public temp hosts. Use `undohaven drop` for those files.

## 0.1.7

The Chinese audit line links to `https://undohaven.com/zh/pricing`. The English line stays on `https://undohaven.com/pricing`.

## 0.1.6

`/api/log-gate/status` requires a per-install `0600` token and a same-host Origin. The published `files` list omits tests. Dependencies stay exact.

## 0.1.5

The audit report links UndoHaven to `https://undohaven.com/pricing?utm_source=log-gate`.

## 0.1.4

`cordis.patch.yml` uses `insert:` so `dsh plugin add` loads the plugin layer.
