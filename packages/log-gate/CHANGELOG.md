# Changelog

## Unreleased

Session-log upload is omitted when a mounted DeepSeek Messages route resolves to a host other than `api.deepseek.com`. The resolved URL is the route `baseURL`, then `DEEPSEEK_BASE_URL`, then `https://api.deepseek.com/anthropic`. An unreadable destination, or `DEEPSEEK_BASE_URL` seen without the loader, is warned and the upload still proceeds.

## 0.1.7

The Chinese audit line links to `https://undohaven.com/zh/pricing`. The English line stays on `https://undohaven.com/pricing`.

## 0.1.6

`/api/log-gate/status` requires a per-install `0600` token and a same-host Origin. The published `files` list omits tests. Dependencies stay exact.

## 0.1.5

The audit report links UndoHaven to `https://undohaven.com/pricing?utm_source=log-gate`.

## 0.1.4

`cordis.patch.yml` uses `insert:` so `dsh plugin add` loads the plugin layer.
