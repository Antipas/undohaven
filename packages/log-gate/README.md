# dsh-log-gate

![dsh-plugin](https://img.shields.io/badge/dsh--plugin-181717)

```bash
dsh plugin --profile web add dsh-log-gate
```

Need to keep chosen dsh sessions out of official session-log upload? This unofficial third-party plugin skips those sessions. Compatible with dsh. Not affiliated with DeepSeek. Backup is a different tool: UndoHaven.

第三方插件，不是 dsh 官方组件。它只做一件事：按你的规则，让会话日志上传跳过某些会话。备份不是它的工作；文末提到的 UndoHaven 是另一个独立工具。

`cordis.patch.yml` inserts the `log-gate` row. A bare `- id:` looks for an entry that is not in the base profile, and dsh prints `entry "log-gate" not found`.

## 它实际调用的接口

dsh 0.2.2-rc.1 的会话日志插件（配置 id `session-log-deepseek`）公开了 `ctx.sessionLogDeepSeek.registerExclusion()`。判断函数是同步的，只能看到 `sessionId` 和可选的 `purpose`。返回 `true` 时，这次请求不带 `dsh_session_log`，也不会写下 `delivery-accepted`。

本插件在判断时用 `ctx.sessions.get(sessionId)` 读取该实时会话的 `header.cwd`，再按项目名、目录或 glob 匹配。没有改 dsh，也没有拦 HTTP。

The session-log plugin (config id `session-log-deepseek`) exposes `registerExclusion()`. The predicate sees `sessionId` and an optional `purpose` only. This plugin reads `header.cwd` from the live session and matches project name, directory, or glob. It does not patch dsh and does not hook the network. On dsh 0.2.2-rc.5, after session-workspace-root, `header.cwd` is still the original project. The gate keeps matching that project. It does not follow a Host `workspace-root/change`.

## 配置

`mode: all`（默认）拦住每一个实时会话。`mode: listed` 只拦住 `rules` 命中的会话。

```yaml
- id: log-gate
  name: dsh-log-gate
  config:
    mode: listed
    rules:
      - secret-proj
      - /home/me/work/private
      - /home/me/clients/**
```

- 没有斜杠、也没有 `* ? [` 的规则，按 cwd 的最后一段（项目名）匹配。
- 普通路径匹配该目录及其子目录。
- 带 glob 的规则用 Node 的 `path.matchesGlob`。

设置页「日志闸门 / Log gate」和 `GET /api/log-gate/status`（仅本机）列出当前实时会话哪些会被拦住。

## 做不到的事

- 判断函数拿不到路径。会话如果不在实时 store 里，`listed` 模式读不到 cwd，**不会**拦住它。`all` 模式只看 session id，仍然拦住。
- 匹配的是会话创建时的 cwd，不是 agent 后来走进去的每一个目录。
- 官方上传开关 `session-log-deepseek` 的 `enabled` 在排除规则之前生效。开关关掉时，排除规则不会被问到。本插件不替你改那个开关。
- 遥测（`session-telemetry-otel`，默认 `FEEDBACK_ONLY`）是另一个开关。这个插件不动它。
- 拦住不会删日志，也不会写 `delivery-accepted`。之后关掉闸门或删掉规则，下一次官方 API 请求可能把当时没传的后缀补传上去。这是官方实现里的行为，不是额外的补传通道。
- 不能保证桌面端一定渲染这个设置页。状态同时写在 dsh 日志里。
- 看不到 shell 里的 `curl`。它不会拦住发往 tempfile.org、0x0.st、catbox.moe 这类公开临时网盘的请求。那种链接谁拿到谁都能下。要传敏感文件时用 `undohaven drop <file>`：本机加密，密钥在链接片段里。判断函数在 `undohaven-core` 的 `inspectPublicUpload`。OpenCode 插件会在工具调用前用它。这个闸门拿不到那次 HTTP。

## 体检

```bash
dsh-log-gate audit
dsh-log-gate audit --json
```

报告列出官方会话日志开关、遥测相关的环境变量和补丁、本机目录大小，以及本地日志里越过最近一次 `delivery-accepted` 的后缀。最后有一句 UndoHaven 的说明和 https://undohaven.com/zh/pricing?utm_source=log-gate 。

## Capabilities a trust scan will see

dsh-log-gate is an unofficial third party, compatible with dsh, and not affiliated with DeepSeek.

- **Network.** The settings tab calls only the same-origin routes `/api/log-gate/token` and `/api/log-gate/status`. The audit report prints `https://undohaven.com/pricing?utm_source=log-gate` as a link. The plugin does not request that host. It also does not see a shell `curl` to a public temp host. That check is `inspectPublicUpload` in `undohaven-core`. Use `undohaven drop <file>` for a sensitive file.
- **Environment.** `dsh-log-gate audit` reads `DSH_HOME`, `DSH_AGENTS_HOME`, `DSH_TELEMETRY_DISABLED`, and `DSH_TELEMETRY_MODE`. The route token path can be overridden with `DSH_LOG_GATE_TOKEN_FILE`.
- **Files.** The audit reads `cordis.patch.yml` and `package.json` under the dsh profiles directory, and the local session logs under the dsh home. A profile that lists `dsh-log-gate` in `dsh.profile.bundles` counts as enabled even when the patch has no `log-gate` row. The route token file is mode `0600`. A browser call must send `x-undohaven-token`. `GET /api/log-gate/token` is answered only for a same-origin loopback request.
- **Settings injection.** It registers one settings page, `日志闸门 / Log gate`, through `settings.section`. dsh 0.2.2-rc.3 removed `settings.plugins.tab`. The page is listed in Settings, and the Plugins page shows it on the `dsh-log-gate` row. It does not inject a system prompt and it does not override a `@deepseek-ai` bundle. `cordis.patch.yml` only inserts the `log-gate` row. `engines.dsh` is `>=0.2.1-rc.5 <0.4.0`.

## 验证

`npm test` 里的 `packages/log-gate/test/gate.test.js` 会加载本机安装的会话日志插件，注册本插件的排除规则，并确认命中的会话不会进入 `snapshotEvents`（因此不会带上 `dsh_session_log`）。没有向官方 API 发请求。
