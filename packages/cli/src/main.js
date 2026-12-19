import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { join, resolve } from 'node:path'
import { newDeviceLabel } from 'undohaven-core'
import {
  CloudClient,
  HouhuiError,
  bi,
  cloudFromConfig,
  createSnapshot,
  doctor,
  readShippedRelease,
  startupCheckup,
  repairStartup,
  rescueScan,
  rescueDisable,
  undoStartupRepair,
  establishKeys,
  exportArchive,
  UPGRADE,
  readPrompts,
  decryptManifest,
  readSnapshotRecord,
  reportAnonymousEvent,
  showLimitNudge,
  writePrompts,
  importArchive,
  listSnapshots,
  loadConfig,
  loadDek,
  loadKeyFile,
  loadStorageConfig,
  migrateMachine,
  redactStorage,
  saveStorageConfig,
  onRuntimeStart,
  publicKeyFields,
  resolveAgentsHome,
  resolveDataDir,
  resolveDshHome,
  restoreSnapshot,
  applyPathRemap,
  parseRemapSpec,
  pinSnapshot,
  scanGuard,
  rollbackGuard,
  listPluginHistory,
  noteSessionFault,
  repairSession,
  undoSessionRepair,
  routeGuardRepair,
  routeGuardUndo,
  inspectWipedProfiles,
  listConfigVersions,
  restoreProfileConfig,
  matchBlock,
  loadBlocklist,
  preflightPlugin,
  ROLLBACK_LIMIT,
  inspectSessionHome,
  repairBrokenSessions,
  undoBrokenSessionRepair,
  quarantinePoisonSessions,
  listPatchBackups,
  scanRenamedConfig,
  prepareGuardUpdate,
  resumeAfterGuardUpdate,
  rotatePassphrase,
  saveConfig,
  collectPluginState,
  diffPluginState,
  installProfile,
  loadPluginState,
  restoreOnePlugin,
  restorePluginState,
  savePluginState,
  saveKeyFile,
  unlockPassphrase,
  upgradeRuntime,
  DROP_HINT,
  dropFile,
  takeDrop,
} from 'undohaven-core'

function parseArgs(argv) {
  const args = argv.slice(2)
  const flags = {}
  const positionals = []
  let command = null
  const take = (key, value) => {
    if (flags[key] === undefined) flags[key] = value
    else if (Array.isArray(flags[key])) flags[key].push(value)
    else flags[key] = [flags[key], value]
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (!command && !arg.startsWith('-')) {
      command = arg
      continue
    }
    if (arg === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
      if (eq !== -1) take(key, arg.slice(eq + 1))
      else if (args[i + 1] === undefined || args[i + 1].startsWith('-')) take(key, true)
      else {
        take(key, args[i + 1])
        i += 1
      }
      continue
    }
    positionals.push(arg)
  }
  return { command, flags, positionals }
}

function context(flags) {
  const env = process.env
  return {
    dshHome: resolveDshHome(flags['dsh-home'], env),
    agentsHome: resolveAgentsHome(flags['agents-home'], env),
    dataDir: resolveDataDir(flags['data-dir'] || flags.home, env, resolveDshHome(flags['dsh-home'], env)),
    apiBase: flags.api || env.UNDOHAVEN_API || null,
    json: flags.json === true || flags.json === 'true',
    env,
  }
}

async function passphraseOf(flags) {
  if (process.env.UNDOHAVEN_PASSPHRASE) return process.env.UNDOHAVEN_PASSPHRASE
  if (typeof flags.passphrase === 'string') return flags.passphrase
  if (!process.stdin.isTTY) {
    throw new HouhuiError('need_passphrase', '请设置 UNDOHAVEN_PASSPHRASE 或在终端里输入口令', 'Set UNDOHAVEN_PASSPHRASE or run in a terminal to type the passphrase')
  }
  return promptHidden(`${bi('口令', 'Passphrase')}: `)
}

function promptHidden(label) {
  return new Promise((resolve, reject) => {
    process.stdout.write(label)
    const stdin = process.stdin
    stdin.setRawMode(true)
    stdin.resume()
    let value = ''
    const onData = (buf) => {
      const text = buf.toString('utf8')
      if (text === '\u0003') {
        stdin.setRawMode(false)
        stdin.pause()
        stdin.off('data', onData)
        reject(new HouhuiError('cancelled', '已取消', 'Cancelled'))
        return
      }
      if (text === '\r' || text === '\n' || text === '\u0004') {
        stdin.setRawMode(false)
        stdin.pause()
        stdin.off('data', onData)
        process.stdout.write('\n')
        resolve(value)
        return
      }
      if (text === '\u007f' || text === '\b') {
        value = value.slice(0, -1)
        return
      }
      value += text
    }
    stdin.on('data', onData)
  })
}

function printRecovery(words, json) {
  const warning = {
    zh: '把这 24 个单词抄到机器外面。口令和恢复码都丢了，云端备份就永远解不开。服务器只保存被包裹的密钥，没有你的口令。',
    en: 'Write these 24 words down off this machine. If you lose both the passphrase and the recovery code, the cloud backup can never be decrypted. The server stores only wrapped keys, never your passphrase.',
  }
  if (json) {
    console.log(JSON.stringify({ event: 'recovery_code', words, warning }))
    return
  }
  console.log(`\n${warning.zh}\n${warning.en}\n`)
  words.forEach((word, index) => {
    console.log(`${String(index + 1).padStart(2, ' ')}. ${word}`)
  })
  console.log('')
}

async function cloudFor(ctx) {
  const loaded = await cloudFromConfig(ctx.dataDir, { apiBase: ctx.apiBase })
  if (ctx.apiBase && loaded.config.apiBase !== ctx.apiBase) {
    loaded.config.apiBase = ctx.apiBase
    await saveConfig(ctx.dataDir, loaded.config)
  }
  if (!loaded.cloud && ctx.apiBase && loaded.config.accessToken) {
    return { config: loaded.config, cloud: new CloudClient({ apiBase: ctx.apiBase, token: loaded.config.accessToken }) }
  }
  return loaded
}

function emit(ctx, payload) {
  if (ctx.json) console.log(JSON.stringify(payload))
  else console.log(payload.text)
}

function doctorOpts(ctx, flags) {
  return {
    env: ctx.env,
    runtimeFile: typeof flags.runtime === 'string' ? flags.runtime : undefined,
    appRoot: typeof flags['app-root'] === 'string' ? flags['app-root'] : undefined,
    appAsar: typeof flags['app-asar'] === 'string' ? flags['app-asar'] : undefined,
    shippedVersion: typeof flags.release === 'string' ? flags.release : undefined,
  }
}

function formatStartupFinding(item) {
  const lines = [`[${item.level}] ${item.code} ${item.path}`, `  ${item.zh}`, `  ${item.en}`]
  if (item.quote) lines.push(`  ${item.quote}`)
  if (item.url) lines.push(`  ${item.url}`)
  return lines.join('\n')
}

async function cmdDoctor(ctx, flags, positionals) {
  const action = positionals[0] || 'check'
  if (action === 'repair') return cmdDoctorRepair(ctx, flags)
  if (action === 'undo') return cmdDoctorUndo(ctx, flags)
  if (action !== 'check') {
    throw new HouhuiError('bad_doctor', '用法：undohaven doctor [repair|undo]', 'Usage: undohaven doctor [repair|undo]')
  }
  const startup = await startupCheckup(ctx.dshHome, doctorOpts(ctx, flags))
  const home = await doctor(ctx.dshHome, ctx.env)
  const startupBom = new Set(startup.findings.filter((item) => item.code === 'utf8_bom').map((item) => item.path))
  const homeFindings = home.findings.filter((item) => !(item.code === 'bom' && startupBom.has(item.path)))
  const findings = [...startup.findings, ...homeFindings]
  const errors = findings.filter((item) => item.level === 'error').length
  const warnings = findings.filter((item) => item.level === 'warn').length
  const report = {
    dshHome: ctx.dshHome,
    mode: 'read-only',
    ok: errors === 0,
    errors,
    warnings,
    findings,
    shipped: startup.shipped,
    notes: startup.notes,
    profiles: startup.profiles,
  }
  if (ctx.json) {
    console.log(JSON.stringify(report))
  } else {
    console.log(bi(
      `启动体检 ${ctx.dshHome}（只读，dsh 没启动也能跑）`,
      `Startup checkup ${ctx.dshHome} (read-only, runs when dsh is not running)`,
    ))
    if (findings.length === 0) console.log(bi('没有发现问题', 'No findings'))
    for (const item of findings) console.log(formatStartupFinding(item))
    for (const note of startup.notes) {
      console.log(`note ${note.code}\n  ${note.zh}\n  ${note.en}\n  ${note.quote}\n  ${note.url}`)
    }
    console.log(bi(`${errors} 个错误，${warnings} 个警告`, `${errors} errors, ${warnings} warnings`))
    if (errors > 0) {
      console.log(bi(
        '免费版只报告。Pro 可以 undohaven doctor repair，修复前会加密留底，之后 undohaven doctor undo。',
        'The free checkup only reports. Pro can run undohaven doctor repair, which encrypts a snapshot first, then undohaven doctor undo.',
      ))
    }
  }
  return report.ok ? 0 : 1
}

async function cmdDoctorRepair(ctx, flags) {
  const { tier } = await guardTier(ctx)
  if (tier !== 'pro') {
    await repairStartup({ tier, dshHome: ctx.dshHome, dataDir: ctx.dataDir, env: ctx.env })
  }
  const dek = await ensureDek(ctx)
  const result = await repairStartup({
    ...doctorOpts(ctx, flags),
    tier,
    dek,
    dshHome: ctx.dshHome,
    dataDir: ctx.dataDir,
    install: flags['no-install'] === true || flags['no-install'] === 'true' ? false : undefined,
  })
  const summary = result.repaired
    ? bi(
      `已先加密留底 ${result.snapshotId}，再修复。撤销：undohaven doctor undo。半解压目录删了不会在撤销时放回来。`,
      `Encrypted snapshot ${result.snapshotId} was taken before the repair. Undo: undohaven doctor undo. Removed half-extracted directories are not put back.`,
    )
    : bi('没有可以自动修的项目。', 'Nothing repairable was found.')
  const detail = (result.actions || []).map((action) => `${action.action || 'action'} ${action.profile || ''} ${action.bundle || ''} ${action.path || ''}`.trim())
  const installs = (result.install || []).map((item) => `install ${item.profile}: ${item.installed ? 'ok' : item.reason}`)
  const text = [summary, ...detail, ...installs].filter(Boolean).join('\n')
  emit(ctx, { text, ...result, tier })
  return result.repaired && result.errors > 0 ? 1 : 0
}

async function cmdDoctorUndo(ctx) {
  const { tier } = await guardTier(ctx)
  if (tier !== 'pro') {
    await undoStartupRepair({ tier, dshHome: ctx.dshHome, dataDir: ctx.dataDir, env: ctx.env })
  }
  const dek = await ensureDek(ctx)
  const result = await undoStartupRepair({
    tier,
    dek,
    dshHome: ctx.dshHome,
    dataDir: ctx.dataDir,
    env: ctx.env,
  })
  emit(ctx, { text: bi(result.zh, result.en), ...result })
  return 0
}

async function ensureDek(ctx) {
  try {
    return (await loadDek(ctx.dataDir)).dek
  } catch (error) {
    if (error.code !== 'locked') throw error
  }
  const pass = await passphraseOf({})
  const existing = await loadKeyFile(ctx.dataDir)
  if (existing?.wrappedDek) return (await unlockPassphrase(ctx.dataDir, pass)).dek
  const created = await establishKeys(ctx.dataDir, pass)
  printRecovery(created.words, ctx.json)
  if (!ctx.json) {
    console.log(bi(
      '快照只在这台机器上，不需要账户，也不会上传。',
      'The snapshot stays on this machine. No account, and nothing is uploaded.',
    ))
  }
  return created.dek
}

async function maybePrompt(ctx, kind) {
  const text = UPGRADE[kind]
  if (!text) return
  const prompts = await readPrompts(ctx.dataDir)
  prompts.upgrade = text
  await writePrompts(ctx.dataDir, prompts)
  if (ctx.json) console.error(JSON.stringify({ upgrade: kind, ...text }))
  else console.error(`\n${text.zh}\n${text.en}\n`)
}

async function cmdSnapshot(ctx, flags) {
  const { cloud } = await cloudFor(ctx)
  const dek = await ensureDek(ctx)
  const includeCredentials = flags['include-credentials'] === true || flags['include-credentials'] === 'true'
  const tags = flags.tag ? (Array.isArray(flags.tag) ? flags.tag : String(flags.tag).split(',')) : []
  const snap = await createSnapshot({
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    includeCredentials,
    kind: flags.kind || 'manual',
    tags,
    dek,
    cloud,
    env: ctx.env,
  })
  await reportAnonymousEvent(ctx.dataDir, 'first_snapshot', null, ctx.env).catch(() => {})
  if (snap.plan === 'free' && Number(snap.pruned) > 0) {
    const nudge = await showLimitNudge(ctx.dataDir, 'history', ctx.env)
    if (nudge.shown) console.error(nudge.line)
  }
  if (snap.cloudError) {
    const message = snap.cloudError instanceof Error ? snap.cloudError.message : String(snap.cloudError)
    if (/quota|容量/.test(message)) await reportAnonymousEvent(ctx.dataDir, 'limit_hit', { reason: 'snapshot' }, ctx.env).catch(() => {})
    if (ctx.json) console.log(JSON.stringify({ ok: false, id: snap.id, cloud: false, error: message, bytes: snap.bytes }))
    else console.error(bi(`本地快照已保存 ${snap.id}，云端同步失败`, `Local snapshot ${snap.id} was saved; cloud sync failed`))
    console.error(message)
    return 1
  }
  emit(ctx, {
    text: bi(`快照 ${snap.id}，${snap.fileCount} 个文件，${snap.bytes} 字节${snap.cloud ? '，已上传' : '，仅本地'}`, `Snapshot ${snap.id}, ${snap.fileCount} files, ${snap.bytes} bytes${snap.cloud ? ', uploaded' : ', local only'}`),
    ...snap,
    manifest: undefined,
    cloudError: undefined,
  })
  if (!ctx.json && !snap.cloud) {
    console.log(bi(
      '本机快照扛不住 DSH_HOME 被删（讨论 #15923）。机外加密副本：undohaven login && undohaven trial（14 天专业版试用，不需要银行卡）。',
      'A local snapshot will not survive DSH_HOME deletion (Discussion #15923). Off-machine encrypted copy: undohaven login && undohaven trial (14-day no-card Pro trial).',
    ))
  }
  if (cloud && snap.cloud) {
    try {
      const account = await cloud.account()
      const cap = account.features?.storageBytes || 1
      if (account.plan === 'free' && account.usageBytes / cap >= 0.8) {
        await maybePrompt(ctx, 'quota')
        await reportAnonymousEvent(ctx.dataDir, 'limit_hit', { reason: 'quota' }, ctx.env).catch(() => {})
      }
    } catch {
      /* quota hint is optional */
    }
  }
  return 0
}

async function cmdList(ctx) {
  const { cloud } = await cloudFor(ctx)
  const rows = await listSnapshots({ dataDir: ctx.dataDir, cloud, allowCloudFailure: !ctx.json })
  if (ctx.json) console.log(JSON.stringify({ snapshots: rows }))
  else if (rows.length === 0) console.log(bi('还没有快照', 'No snapshots yet'))
  else {
    for (const row of rows) {
      console.log(`${row.createdAt}  ${row.id}  ${row.kind}  ${row.bytes} B  ${row.files ?? '?'} files  dsh ${row.dshVersion ?? '?'}  ${row.cloud ? 'cloud' : 'local'}${row.pinned ? '  pinned' : ''}`)
    }
  }
  return 0
}

function remapArgs(flags) {
  const raw = flags.remap
  if (raw == null || raw === true) return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list.map((item) => parseRemapSpec(String(item)))
}

async function tierOf(cloud) {
  if (!cloud?.account) return 'free'
  try {
    const account = await cloud.account()
    if (account.plan === 'pro' || account.features?.pathRemap || account.features?.machineMigration || account.features?.guardRealtime) {
      return 'pro'
    }
  } catch {
    return 'free'
  }
  return 'free'
}

function remapNote(remap) {
  if (!remap || remap.status === 'unchanged') return { zh: '', en: '' }
  if (remap.status === 'remapped' || remap.status === 'official') {
    const count = remap.files?.length || 0
    return {
      zh: ` 已按确认改写 ${count} 个会话的第一帧路径。`,
      en: ` Rewrote the first-frame path of ${count} session(s) after confirmation.`,
    }
  }
  if (remap.status === 'needs_confirmation') {
    const lines = (remap.proposals || []).map((row) => `${row.from} -> ${row.to || '?'}`)
    return {
      zh: ` 这些路径在这台机器上不存在，会话字节没有改。专业版确认后才改写：${lines.join('；') || '请用 --remap 旧=新'}`,
      en: ` These paths are not on this machine, so session bytes were not changed. Pro rewrites them only after confirmation: ${lines.join('; ') || 'pass --remap old=new'}`,
    }
  }
  if (remap.status === 'pro_required') {
    return {
      zh: ' 有路径对不上这台机器。换机路径重指是专业版功能，这次没有改会话字节。',
      en: ' Some paths do not match this machine. Cross-machine path remapping is a Pro feature, so session bytes were not changed.',
    }
  }
  if (remap.status === 'rolled_back') {
    return {
      zh: ` 路径改写后宿主没有加载成功（${remap.verifyError || remap.code}），已退回改写前快照 ${remap.snapshotId}。`,
      en: ` The host did not load the remapped session (${remap.verifyError || remap.code}). Rolled back to snapshot ${remap.snapshotId}.`,
    }
  }
  return { zh: '', en: '' }
}

async function promptRemap(ctx, remap, applyOpts) {
  if (!remap || remap.status !== 'needs_confirmation' || ctx.json || !process.stdin.isTTY) return remap
  const proposals = remap.proposals || []
  console.error(bi(
    '恢复已经写回。下面的路径在这台机器上不存在。确认后只改每个会话日志的第一帧头，并更新 workspace.json。',
    'The snapshot is written back. These paths are not on this machine. After confirmation only the first frame of each session log is rewritten, and workspace.json is updated.',
  ))
  for (const row of proposals) console.error(`${row.from} -> ${row.to || bi('（需要 --remap）', '(pass --remap)')}`)
  for (const row of remap.paths || []) {
    if (!proposals.some((item) => item.from === row.path || (item.covers || []).includes(row.path))) {
      console.error(row.path)
    }
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await rl.question(bi('改写这些路径？[y/N] ', 'Rewrite these paths? [y/N] '))
    if (answer.trim().toLowerCase() !== 'y') return remap
  } finally {
    rl.close()
  }
  const mappings = proposals.filter((row) => row.from && row.to)
  if (!mappings.length) {
    console.error(bi('没有可以自动套用的新路径。请加上 --remap 旧路径=新路径。', 'No destination was suggested. Pass --remap old=new.'))
    return remap
  }
  return applyPathRemap({ ...applyOpts, confirmRemap: true, remap: mappings, tier: 'pro' })
}

async function cmdRestore(ctx, flags) {
  const localFile = flags.local
  let id = flags.to
  if (localFile) {
    const imported = await importArchive(localFile, { dataDir: ctx.dataDir })
    id = id || imported.record.id
    if (flags.to && flags.to !== imported.record.id) {
      throw new HouhuiError('snapshot_mismatch', '导出文件里的快照编号和 --to 不一致', 'Export file snapshot id does not match --to')
    }
  }
  if (!id) throw new HouhuiError('need_target', '请提供 --to <快照> 或 --local <文件>', 'Pass --to <snapshot> or --local <file>')
  const dek = await ensureDek(ctx)
  const { cloud } = await cloudFor(ctx)
  const tier = await tierOf(cloud)
  const remap = remapArgs(flags)
  const scope = flags.scope || 'all'
  if (!['sessions', 'storages', 'config', 'profile', 'all', 'tasks', 'session'].includes(scope)) {
    throw new HouhuiError('bad_scope', '范围只能是 sessions、storages、config、profile、tasks、session 或 all', 'Scope must be sessions, storages, config, profile, tasks, session, or all')
  }
  const result = await restoreSnapshot({
    dek,
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    id,
    scope,
    session: flags.session,
    cloud: localFile ? null : cloud,
    env: ctx.env,
    tier,
    remap,
    confirmRemap: (flags.yes === true || remap.length > 0) && tier === 'pro',
  })
  result.remap = await promptRemap(ctx, result.remap, {
    dek,
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    env: ctx.env,
    skipLockCheck: false,
  })
  const note = remapNote(result.remap)
  const skippedLinks = (result.hardLinks || []).filter((item) => item.skipped).length
  emit(ctx, {
    text: bi(
      `已恢复 ${result.files} 个文件，来自 ${result.id}${result.safetyId ? `。恢复前安全快照 ${result.safetyId}` : ''}${skippedLinks ? `。跳过了 ${skippedLinks} 个硬链接，没有顺着链接改到别的文件。` : ''}${note.zh}`,
      `Restored ${result.files} files from ${result.id}${result.safetyId ? `. Safety snapshot ${result.safetyId}` : ''}${skippedLinks ? `. Skipped ${skippedLinks} hard link(s) and did not write through them.` : ''}${note.en}`,
    ),
    ok: true,
    ...result,
    safetyCloudError: result.safetyCloudError ? String(result.safetyCloudError.message || result.safetyCloudError) : null,
  })
  const prompts = await readPrompts(ctx.dataDir)
  if (!prompts.rollbackShown) {
    prompts.rollbackShown = true
    await writePrompts(ctx.dataDir, prompts)
    await maybePrompt(ctx, 'rollback')
  }
  await reportAnonymousEvent(ctx.dataDir, 'rollback', { scope: flags.scope || 'all' }, ctx.env).catch(() => {})
  if (!localFile && cloud) {
    try { await cloud.track('rollback_success', { id: result.id }) } catch { /* offline is fine */ }
  }
  if (result.remap?.status === 'rolled_back') return 1
  if (result.remap?.status === 'pro_required' && remap.length) return 4
  return 0
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function cmdLogin(ctx, flags) {
  const apiBase = ctx.apiBase || (await loadConfig(ctx.dataDir)).apiBase
  if (!apiBase) {
    throw new HouhuiError('need_api', '请用 --api 指定服务地址', 'Pass --api with the service URL')
  }
  const anon = new CloudClient({ apiBase })
  const code = await anon.deviceCode({
    name: typeof flags['device-name'] === 'string' ? flags['device-name'] : newDeviceLabel(),
    purpose: 'login',
  })
  if (ctx.json) console.log(JSON.stringify({ event: 'device_code', ...code }))
  else {
    console.log(bi(`打开 ${code.verification_uri}`, `Open ${code.verification_uri}`))
    console.log(bi(`用户码 ${code.user_code}`, `User code ${code.user_code}`))
  }
  let token = null
  const deadline = Date.now() + (code.expires_in || 900) * 1000
  let interval = (code.interval || 5) * 1000
  while (Date.now() < deadline) {
    await sleep(interval)
    try {
      token = await anon.deviceToken(code.device_code)
      break
    } catch (error) {
      if (error.code === 'authorization_pending') continue
      if (error.code === 'device_limit') {
        const nudge = await showLimitNudge(ctx.dataDir, 'device', ctx.env)
        if (nudge.shown) console.error(nudge.line)
        throw error
      }
      if (error.code === 'slow_down') {
        interval += 5000
        continue
      }
      throw error
    }
  }
  if (!token?.access_token) throw new HouhuiError('login_timeout', '设备授权超时', 'Device authorization timed out')
  const authed = new CloudClient({ apiBase, token: token.access_token })
  const account = await authed.account()
  let keys = await loadKeyFile(ctx.dataDir)
  let created = null
  if (!account.keys) {
    const pass = await passphraseOf(flags)
    created = await establishKeys(ctx.dataDir, pass)
    keys = created
    await authed.putKeys({ ...publicKeyFields(created), rotate: false })
    printRecovery(created.words, ctx.json)
  } else if (flags.recovery) {
    const words = process.env.UNDOHAVEN_RECOVERY || flags.recovery_words
    if (!words) throw new HouhuiError('need_recovery', '请用 UNDOHAVEN_RECOVERY 提供 24 个单词', 'Set UNDOHAVEN_RECOVERY to the 24 words')
    const remoteKeys = {
      salt: account.keys.salt,
      kdf: account.keys.kdf,
      wrappedDek: account.keys.wrappedDek,
      wrappedDekRecovery: account.keys.wrappedDekRecovery,
    }
    await saveKeyFile(ctx.dataDir, {
      salt: Buffer.from(remoteKeys.salt, 'base64'),
      kdf: remoteKeys.kdf,
      wrappedDek: Buffer.from(remoteKeys.wrappedDek, 'base64'),
      wrappedDekRecovery: Buffer.from(remoteKeys.wrappedDekRecovery, 'base64'),
      dek: null,
    })
    const pass = await passphraseOf(flags)
    keys = await rotatePassphrase(ctx.dataDir, words, pass)
    await authed.putKeys({ ...publicKeyFields(keys), rotate: true })
  } else {
    const pass = await passphraseOf(flags)
    keys = await unlockPassphrase(ctx.dataDir, pass, {
      salt: account.keys.salt,
      kdf: account.keys.kdf,
      wrappedDek: account.keys.wrappedDek,
      wrappedDekRecovery: account.keys.wrappedDekRecovery,
    })
  }
  await saveConfig(ctx.dataDir, {
    apiBase,
    accessToken: token.access_token,
    userId: token.user_id,
    deviceId: token.device_id,
    includeCredentials: false,
  })
  const prompts = await readPrompts(ctx.dataDir)
  if (!prompts.installTracked) {
    try {
      await authed.track('install_first_run', { deviceId: token.device_id })
      prompts.installTracked = true
      await writePrompts(ctx.dataDir, prompts)
    } catch {
      /* login already succeeded */
    }
  }
  if (ctx.json) {
    console.log(JSON.stringify({ event: 'logged_in', userId: token.user_id, deviceId: token.device_id, plan: account.plan, created: !!created }))
  } else {
    console.log(bi(`已登录 ${token.user_id}，套餐 ${account.plan}`, `Logged in as ${token.user_id}, plan ${account.plan}`))
    if (created) console.log(bi('上面的恢复码只显示这一次', 'The recovery code above is shown only once'))
  }
  return 0
}

async function cmdLogout(ctx) {
  const { config, cloud } = await cloudFor(ctx)
  if (cloud) {
    try {
      await cloud.request('POST', '/v1/devices/revoke-self', { body: {} })
    } catch {
      /* local logout still proceeds */
    }
  }
  config.accessToken = null
  config.deviceId = null
  await saveConfig(ctx.dataDir, config)
  const keys = await loadKeyFile(ctx.dataDir)
  if (keys) {
    keys.dek = null
    await saveKeyFile(ctx.dataDir, keys)
  }
  emit(ctx, { text: bi('已退出并锁上本地数据密钥', 'Logged out and locked the local data key'), ok: true })
  return 0
}

async function cmdMigrate(ctx, flags) {
  const { cloud } = await cloudFor(ctx)
  if (!cloud) throw new HouhuiError('login_required', '请先登录', 'Log in first')
  if (!flags.to) throw new HouhuiError('need_target', '请用 --to 选择快照', 'Pass --to with the snapshot id')
  const remap = remapArgs(flags)
  const dek = await ensureDek(ctx)
  const result = await migrateMachine({
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    id: flags.to,
    cloud,
    env: ctx.env,
    scope: flags.scope || 'all',
    tier: 'pro',
    remap,
    confirmRemap: flags.yes === true || remap.length > 0,
    dek,
  })
  result.restored.remap = await promptRemap(ctx, result.restored.remap, {
    dek,
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    env: ctx.env,
  })
  const note = remapNote(result.restored.remap)
  emit(ctx, {
    text: bi(
      `已迁移 ${result.restored.files} 个文件，并重装 ${result.reinstalled.length} 个 profile${note.zh}`,
      `Migrated ${result.restored.files} files and reinstalled ${result.reinstalled.length} profiles${note.en}`,
    ),
    ok: true,
    ...result,
    restored: { ...result.restored, safetyCloudError: result.restored.safetyCloudError ? String(result.restored.safetyCloudError.message || result.restored.safetyCloudError) : null },
  })
  if (result.restored.remap?.status === 'rolled_back') return 1
  return 0
}

function formatRenamed(hit) {
  return `${hit.phase}  ${hit.file || hit.profile || ''}  ${hit.key} -> ${hit.replacement}  ${hit.path}`
}

async function cmdUpgrade(ctx, flags, positionals) {
  const version = positionals[0] || flags.version
  if (!version || version === true) throw new HouhuiError('need_version', '用法：undohaven upgrade <version>', 'Usage: undohaven upgrade <version>')
  const before = await scanRenamedConfig(ctx.dshHome, { version: String(version), phase: 'before-upgrade' })
  const { cloud } = await cloudFor(ctx)
  const snap = await upgradeRuntime(String(version), {
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    cloud,
    env: ctx.env,
    stdio: ctx.json ? 'pipe' : 'inherit',
  })
  const after = await scanRenamedConfig(ctx.dshHome, { version: String(version), phase: 'after-upgrade' })
  const lines = [
    bi(`升级前快照 ${snap.id}，开始安装 ${version}`, `Pre-upgrade snapshot ${snap.id}; installing ${version}`),
    ...before.map((hit) => formatRenamed(hit)),
    ...after.map((hit) => formatRenamed(hit)),
  ]
  if (before.length || after.length) {
    lines.push(bi(
      '这些旧配置键会被新版本静默忽略。上面只写了键名，没有写值。',
      'These old config keys are ignored by the new version, with no warning. Only the key names are listed, not the values.',
    ))
  }
  emit(ctx, { text: lines.join('\n'), ok: true, id: snap.id, version, renamed: { before, after } })
  return 0
}

async function cmdExport(ctx, flags) {
  const file = flags.local
  if (!file || file === true) throw new HouhuiError('need_file', '用法：undohaven export --local <文件>', 'Usage: undohaven export --local <file>')
  const keys = await loadKeyFile(ctx.dataDir)
  if (!keys?.dek) await loadDek(ctx.dataDir)
  const result = await exportArchive(file, {
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    includeCredentials: flags['include-credentials'] === true,
    keys,
    env: ctx.env,
  })
  if (!ctx.json) {
    console.log(bi('这个文件只用口令加密，不经过云端。口令和恢复码都丢了就打不开。', 'This file is encrypted with your passphrase only. It is unreadable if you lose both the passphrase and the recovery code.'))
  }
  emit(ctx, { text: bi(`已导出 ${result.id} 到 ${result.file}`, `Exported ${result.id} to ${result.file}`), ok: true, ...result })
  return 0
}

async function requireByo(ctx) {
  const { cloud } = await cloudFor(ctx)
  if (!cloud) {
    throw new HouhuiError('byo_not_allowed', '自有存储是专业版。请先登录并开通试用或订阅。https://undohaven.com/zh/pricing?utm_source=cli', 'Bring-your-own storage is Pro. Log in and start a trial or subscribe. https://undohaven.com/pricing?utm_source=cli', { exitCode: 4 })
  }
  const account = await cloud.account()
  if (!account.features?.byoStorage) {
    throw new HouhuiError('byo_not_allowed', '当前套餐不能使用自有存储。https://undohaven.com/zh/pricing?utm_source=cli', 'This plan cannot use bring-your-own storage. https://undohaven.com/pricing?utm_source=cli', { exitCode: 4 })
  }
}

async function cmdStorage(ctx, flags, positionals) {
  const action = positionals[0]
  if (action === 'show' || !action) {
    const config = redactStorage(await loadStorageConfig(ctx.dataDir))
    emit(ctx, { text: JSON.stringify(config), ...config })
    return 0
  }
  if (action === 'reset') {
    await saveStorageConfig(ctx.dataDir, { mode: 'local' })
    emit(ctx, { text: bi('已改回本机存储', 'Storage is local again'), mode: 'local' })
    return 0
  }
  if (action === 'set' && positionals[1] === 'dir') {
    if (!positionals[2]) throw new HouhuiError('need_path', '用法：undohaven storage set dir <路径>', 'Usage: undohaven storage set dir <path>')
    await requireByo(ctx)
    await saveStorageConfig(ctx.dataDir, { mode: 'dir', dir: resolve(positionals[2]) })
    emit(ctx, { text: bi(`分块改存到 ${positionals[2]}`, `Chunks now go to ${positionals[2]}`), mode: 'dir' })
    return 0
  }
  if (action === 'set' && positionals[1] === 's3') {
    const secret = flags['secret-access-key'] || process.env.UNDOHAVEN_S3_SECRET_ACCESS_KEY
    if (!flags.endpoint || !flags.bucket || !flags['access-key-id'] || !secret) {
      throw new HouhuiError('need_s3', '需要 --endpoint --bucket --access-key-id 和密钥', 'Need --endpoint, --bucket, --access-key-id, and a secret')
    }
    await requireByo(ctx)
    await saveStorageConfig(ctx.dataDir, {
      mode: 's3',
      s3: {
        endpoint: flags.endpoint,
        bucket: flags.bucket,
        region: flags.region || 'auto',
        prefix: flags.prefix || 'undohaven',
        accessKeyId: flags['access-key-id'],
        secretAccessKey: secret,
        forcePathStyle: true,
      },
    })
    emit(ctx, { text: bi(`分块改存到桶 ${flags.bucket}。密钥只在本机。`, `Chunks now go to bucket ${flags.bucket}. The secret stays on this machine.`), mode: 's3' })
    return 0
  }
  throw new HouhuiError('bad_storage', '用法：storage show | reset | set dir | set s3', 'Usage: storage show, reset, set dir, or set s3')
}

async function cmdInit(ctx) {
  const dek = await ensureDek(ctx)
  const { cloud } = await cloudFor(ctx)
  const snap = await createSnapshot({
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    kind: 'manual',
    tags: ['init'],
    dek,
    cloud,
    env: ctx.env,
  })
  await reportAnonymousEvent(ctx.dataDir, 'first_snapshot', null, ctx.env).catch(() => {})
  emit(ctx, {
    text: bi(
      `已安装。第一份快照 ${snap.id}。回滚：undohaven restore --to ${snap.id}`,
      `Installed. First snapshot ${snap.id}. Roll back: undohaven restore --to ${snap.id}`,
    ),
    id: snap.id,
    cloud: !!snap.cloud,
  })
  return snap.cloudError ? 1 : 0
}

async function cmdFunnel(ctx, positionals) {
  const config = await loadConfig(ctx.dataDir)
  const action = positionals[0] || 'status'
  if (action === 'on') config.funnelOptIn = true
  else if (action === 'off') config.funnelOptIn = false
  else if (action !== 'status') {
    throw new HouhuiError('bad_funnel', '用法：undohaven funnel on|off|status', 'Usage: undohaven funnel on, off, or status')
  }
  if (action === 'on' || action === 'off') await saveConfig(ctx.dataDir, config)
  if (config.funnelOptIn) await reportAnonymousEvent(ctx.dataDir, 'install', null, ctx.env).catch(() => {})
  emit(ctx, {
    text: config.funnelOptIn
      ? bi('已打开匿名使用统计。没有账户信息。', 'Anonymous usage pings are on. No account is attached.')
      : bi('匿名使用统计是关的。', 'Anonymous usage pings are off.'),
    funnelOptIn: !!config.funnelOptIn,
  })
  return 0
}

async function pluginsFromRecord(ctx, record) {
  if (record?.plugins) return record.plugins
  if (!record?.encryptedManifest) return null
  const { dek } = await loadDek(ctx.dataDir)
  return decryptManifest(record, dek).plugins || null
}

async function cmdPlugins(ctx, flags, positionals) {
  const action = positionals[0] || 'snapshot'
  if (action === 'snapshot') {
    const state = await collectPluginState(ctx.dshHome)
    await savePluginState(ctx.dataDir, state)
    const count = Object.values(state.profiles).reduce((sum, profile) => sum + Object.keys(profile.dependencies).length, 0)
    emit(ctx, {
      text: bi(`已记下 ${count} 个插件包。`, `Recorded ${count} plugin package${count === 1 ? '' : 's'}.`),
      profiles: Object.keys(state.profiles),
      packages: count,
    })
    return 0
  }
  if (action === 'diff' || action === 'restore') {
    const saved = flags.from
      ? await pluginsFromRecord(ctx, await readSnapshotRecord(ctx.dataDir, flags.from))
      : await loadPluginState(ctx.dataDir)
    if (!saved) throw new HouhuiError('no_plugin_state', '还没有插件快照。', 'No plugin snapshot yet.')
    const current = await collectPluginState(ctx.dshHome)
    const diff = diffPluginState(saved, current)
    if (action === 'diff') {
      emit(ctx, { text: JSON.stringify(diff.profiles, null, 2), ...diff })
      return 0
    }
    const changed = await restorePluginState(ctx.dshHome, saved)
    const installs = []
    if (flags.install) {
      for (const name of changed) installs.push({ profile: name, ...(await installProfile(join(ctx.dshHome, 'profiles', name), ctx.env)) })
    }
    emit(ctx, {
      text: bi(`已写回 ${changed.join(', ') || '没有 profile'}。`, `Wrote ${changed.join(', ') || 'no profiles'}.`),
      profiles: changed,
      installs,
    })
    return 0
  }
  throw new HouhuiError('bad_plugins', '用法：undohaven plugins snapshot|restore|diff', 'Usage: undohaven plugins snapshot, restore, or diff')
}

async function cmdS3Keys(ctx, flags, positionals) {
  const { cloud } = await cloudFor(ctx)
  if (!cloud) throw new HouhuiError('login_required', '请先登录', 'Log in first')
  const action = positionals[0] === 'keys' ? positionals[1] : positionals[0]
  if (action === 'list') {
    const keys = await cloud.listS3Keys()
    emit(ctx, { text: keys.map((key) => `${key.accessKeyId} ${key.bucket} ${key.status}`).join('\n') || bi('还没有密钥', 'No keys yet'), keys })
    return 0
  }
  if (action === 'revoke') {
    const id = positionals[positionals[0] === 'keys' ? 2 : 1]
    if (!id) throw new HouhuiError('need_key', '用法：undohaven s3 keys revoke <id>', 'Usage: undohaven s3 keys revoke <id>')
    await cloud.revokeS3Key(id)
    emit(ctx, { text: bi(`已撤销 ${id}`, `Revoked ${id}`), ok: true, accessKeyId: id })
    return 0
  }
  if (action === 'create') {
    const created = await cloud.createS3Key({ label: flags.label || '', bucket: flags.bucket || 'undohaven' })
    emit(ctx, {
      text: bi(
        `密钥只显示这一次。\nendpoint https://s3.undohaven.com\nbucket ${created.bucket}\naccess ${created.accessKeyId}\nsecret ${created.secretAccessKey}`,
        `The secret is shown once.\nendpoint https://s3.undohaven.com\nbucket ${created.bucket}\naccess ${created.accessKeyId}\nsecret ${created.secretAccessKey}`,
      ),
      ...created,
    })
    return 0
  }
  throw new HouhuiError('bad_s3', '用法：undohaven s3 keys create|list|revoke', 'Usage: undohaven s3 keys create, list, or revoke')
}

async function guardTier(ctx) {
  const { cloud, config } = await cloudFor(ctx)
  const apiBase = config.apiBase || ctx.apiBase || 'https://undohaven.com'
  if (!cloud) return { tier: 'free', apiBase }
  try {
    const account = await cloud.account()
    const pro = account.plan === 'pro' || account.features?.guardRealtime
    return { tier: pro ? 'pro' : 'free', apiBase }
  } catch {
    return { tier: 'free', apiBase }
  }
}

async function cmdRescue(ctx, flags, positionals) {
  const action = positionals[0] && positionals[0] !== 'restore' ? positionals[0] : (flags.to ? 'restore' : 'scan')
  if (action === 'list' || action === 'ls') {
    const rows = await listSnapshots({ dataDir: ctx.dataDir, allowCloudFailure: true })
    const lines = rows.map((row) => `${row.createdAt}  ${row.id}  ${row.kind}  ${row.files ?? '?'} files`)
    emit(ctx, { text: lines.join('\n') || bi('还没有快照。dsh 没启动也可以先拍一份。', 'No snapshots yet. You can take one even when dsh is not running.'), snapshots: rows })
    return 0
  }
  if (action === 'sessions') return cmdSessionExam(ctx, flags, 'rescue')
  if (action === 'scan') return cmdRescueScan(ctx, flags)
  if (action === 'disable') return cmdRescueDisable(ctx, flags)
  if (action === 'undo') return cmdDoctorUndo(ctx)
  const id = flags.to || positionals[1]
  if (!id) throw new HouhuiError('need_target', '用法：undohaven rescue --to <快照>', 'Usage: undohaven rescue --to <snapshot>')
  const dek = await ensureDek(ctx)
  const result = await restoreSnapshot({
    dek,
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    id,
    scope: 'profile',
    env: ctx.env,
  })
  emit(ctx, {
    text: bi(`已把 profile 的 package.json、pnpm-lock 和 cordis.patch.yml 写回到 ${result.id}。dsh 不需要在运行。`, `Wrote profile package.json, pnpm-lock, and cordis.patch.yml from ${result.id}. dsh does not need to be running.`),
    ...result,
  })
  return 0
}

async function rescueOpts(ctx, flags) {
  const shipped = await readShippedRelease(doctorOpts(ctx, flags))
  return { ...doctorOpts(ctx, flags), shipped: shipped.version }
}

async function cmdRescueScan(ctx, flags) {
  const report = await rescueScan(ctx.dshHome, await rescueOpts(ctx, flags))
  if (ctx.json) {
    console.log(JSON.stringify(report))
  } else {
    console.log(bi(
      `宿主外急救 ${ctx.dshHome}（只读，不启动 dsh）`,
      `Out-of-host rescue scan ${ctx.dshHome} (read-only, does not start dsh)`,
    ))
    if (report.findings.length === 0) console.log(bi('没有发现把宿主包写成依赖的插件。', 'No plugin declares a host package as its own dependency.'))
    for (const item of report.findings) console.log(formatStartupFinding(item))
    console.log(bi(
      '停用嫌疑插件：undohaven rescue disable（Pro，先加密快照）。官方插件被市场拒绝卸载（not-removable）时，用 undohaven doctor repair 强制移走被顶替的宿主包。回到一份快照：undohaven rescue --to <id>。撤销刚才的停用：undohaven rescue undo。',
      'Disable the suspect: undohaven rescue disable (Pro, snapshot first). When the marketplace refuses an official plugin (not-removable), undohaven doctor repair moves the replaced host packages aside. Roll back to a snapshot: undohaven rescue --to <id>. Undo the disable: undohaven rescue undo.',
    ))
  }
  return report.ok ? 0 : 1
}

async function cmdRescueDisable(ctx, flags) {
  const { tier } = await guardTier(ctx)
  if (tier !== 'pro') {
    await rescueDisable({ tier, dshHome: ctx.dshHome, dataDir: ctx.dataDir, env: ctx.env })
  }
  const dek = await ensureDek(ctx)
  const result = await rescueDisable({
    ...(await rescueOpts(ctx, flags)),
    tier,
    dek,
    dshHome: ctx.dshHome,
    dataDir: ctx.dataDir,
  })
  const text = result.repaired
    ? bi(
      `已先加密留底 ${result.snapshotId}，再停用嫌疑插件行。不需要 dsh 在运行。撤销：undohaven rescue undo。`,
      `Encrypted snapshot ${result.snapshotId} was taken before disabling the suspect plugin row. dsh does not need to be running. Undo: undohaven rescue undo.`,
    )
    : bi('没有可以在宿主外面停用的嫌疑插件。', 'No suspect plugin can be disabled from outside the host.')
  emit(ctx, { text, ...result, tier })
  return result.repaired && result.errors > 0 ? 1 : 0
}

function formatSessionFinding(item) {
  const cause = item.plugin ? `cause ${item.sourceKind || 'plugin'} plugin ${item.plugin}` : (item.sourceKind ? `source ${item.sourceKind}` : '')
  const pending = item.pending ? ' needs-repair' : ''
  const bak = item.bak ? ` bak ${item.bak}` : ''
  return `${item.sessionId}  ${item.code}${pending}  seq ${item.seq ?? '-'}  ${item.type || '-'}  ${cause}${bak}`.trim()
}

async function cmdSessionExam(ctx, flags, from) {
  const errors = flags.error ? (Array.isArray(flags.error) ? flags.error : [flags.error]).filter((item) => typeof item === 'string') : []
  const report = await inspectSessionHome(ctx.dshHome, {
    env: ctx.env,
    sessionId: typeof flags.session === 'string' ? flags.session : undefined,
    errors,
  })
  const poison = report.findings.filter((item) => item.code === 'missing-role' || item.code === 'tool-addition' || item.code === 'content-risk')
  const lines = [
    bi(
      `会话体检 ${ctx.dshHome}（只读）。${report.affected} / ${report.sessions} 份 v4 会话有问题。`,
      `Session exam ${ctx.dshHome} (read-only). ${report.affected} of ${report.sessions} v4 sessions have a problem.`,
    ),
    ...report.byPlugin.map((item) => `plugin ${item.plugin}  ${item.sourceKind}  sessions ${item.sessions.length}`),
    ...report.findings.map((item) => formatSessionFinding(item)),
  ]
  if (poison.length) {
    lines.push(bi(
      '坏消息只报告是哪一条、哪一类错误。确认后 Pro 才能隔离：undohaven guard repair quarantine --session <id> --yes。替换工具结果会改变模型看到的内容。',
      'Poison findings name the event and the error class only. After you confirm, Pro can quarantine: undohaven guard repair quarantine --session <id> --yes. Replacing a tool result changes what the model sees.',
    ))
  }
  if (from === 'rescue') {
    lines.push(bi(
      '这是只读体检。Pro 修复：undohaven guard repair。安装前拦截：undohaven guard preflight <插件目录>。',
      'This exam is read-only. Pro repair: undohaven guard repair. Before install: undohaven guard preflight <plugin-dir>.',
    ))
  }
  emit(ctx, { text: lines.filter(Boolean).join('\n'), ...report })
  return report.affected ? 1 : 0
}

async function undoJournalTimes(dataDir) {
  let poisonAt = 0
  try {
    const body = JSON.parse(await readFile(join(dataDir, 'repair-undo.json'), 'utf8'))
    if (body?.snapshotId) poisonAt = Date.parse(body.at) || 0
  } catch {
    poisonAt = 0
  }
  let sessionAt = 0
  let quarantineAt = 0
  try {
    const body = JSON.parse(await readFile(join(dataDir, 'session-repair-undo.json'), 'utf8'))
    const repairs = body?.repairs || []
    const pending = [...repairs].reverse().find((item) => item && item.undone !== true && item.snapshotId && item.kind !== 'quarantine')
    if (pending) sessionAt = Date.parse(pending.at) || 0
    const quarantine = [...repairs].reverse().find((item) => item && item.undone !== true && item.snapshotId && item.kind === 'quarantine')
    if (quarantine) quarantineAt = Date.parse(quarantine.at) || 0
  } catch {
    sessionAt = 0
    quarantineAt = 0
  }
  return { poisonAt, sessionAt, quarantineAt }
}

function confirmFlag(flags) {
  return flags.yes === true || flags.yes === 'true' || flags.confirm === true || flags.confirm === 'true'
}

async function cmdGuardRepair(ctx, flags, positionals, tier) {
  const route = routeGuardRepair({ positionals, flags })
  if (route.kind === 'quarantine') {
    if (!route.sessionId) {
      throw new HouhuiError('need_session', '用法：undohaven guard repair quarantine --session <id> [--error <原文>] --yes', 'Usage: undohaven guard repair quarantine --session <id> [--error <text>] --yes')
    }
    const errors = flags.error ? (Array.isArray(flags.error) ? flags.error : [flags.error]) : []
    for (const error of errors) {
      if (typeof error !== 'string') continue
      await noteSessionFault(ctx.dataDir, { sessionId: route.sessionId, error })
    }
    let dek = null
    if (tier === 'pro') dek = (await loadDek(ctx.dataDir)).dek
    const result = await quarantinePoisonSessions({
      tier,
      confirm: confirmFlag(flags),
      force: flags.force === true || flags.force === 'true',
      dataDir: ctx.dataDir,
      dshHome: ctx.dshHome,
      agentsHome: ctx.agentsHome,
      dek,
      env: ctx.env,
      sessionId: route.sessionId,
    })
    const suspects = (result.suspects || []).map((item) => `suspect ${item.name}@${item.version} ${item.calls.join(',')} ${item.missingIdentity ? 'missing-role' : 'inbox'}`)
    const text = result.needsConfirm
      ? bi(
        `还没有改会话。确认后才会隔离：undohaven guard repair quarantine --session ${result.sessionId} --yes。${result.modelNote ? result.modelNote.zh : ''}`,
        `The session was not changed. Quarantine runs only after you confirm: undohaven guard repair quarantine --session ${result.sessionId} --yes. ${result.modelNote ? result.modelNote.en : ''}`,
      )
      : result.repaired
        ? bi(
          `已先加密留底 ${result.snapshotId}，再隔离会话 ${result.sessionId}（${(result.files || []).flatMap((file) => file.actions || []).join(', ')}）。宿主 restore 已通过。原文件留在 .corrupt。撤销：undohaven guard undo quarantine。${result.modelNote ? result.modelNote.zh : ''}${result.writeSideGuard ? result.writeSideGuard.zh : ''}`,
          `Encrypted snapshot ${result.snapshotId} was taken before quarantining session ${result.sessionId} (${(result.files || []).flatMap((file) => file.actions || []).join(', ')}). The host restore accepted it. The original is kept as .corrupt. Undo: undohaven guard undo quarantine. ${result.modelNote ? result.modelNote.en : ''}${result.writeSideGuard ? result.writeSideGuard.en : ''}`,
        )
        : result.rolledBack
          ? bi(
            `宿主会话恢复没有通过（${result.verifyError || result.code}）。已退回加密快照 ${result.snapshotId}。`,
            `The host session restore did not accept the quarantine (${result.verifyError || result.code}). Rolled back to encrypted snapshot ${result.snapshotId}.`,
          )
          : bi(
            result.needsRepeat
              ? '同一个位置的这类错误还没重复出现。会话没有改。再记一次，或加上 --force。'
              : '没有可以隔离的坏消息。',
            result.needsRepeat
              ? 'This error class has not repeated at the same spot. The session was not changed. Note it once more, or pass --force.'
              : 'No poison message can be quarantined.',
          )
    emit(ctx, { text: [text, ...suspects].filter(Boolean).join('\n'), route: 'quarantine', ...result, tier })
    if (result.needsConfirm) return 2
    if (result.repaired) return 0
    return 1
  }
  if (route.kind === 'poison') {
    if (!route.sessionId) {
      throw new HouhuiError('need_session', '用法：undohaven guard repair 400 --session <id> [--error <400 原文>]', 'Usage: undohaven guard repair 400 --session <id> [--error <400 text>]')
    }
    const errors = flags.error ? (Array.isArray(flags.error) ? flags.error : [flags.error]) : []
    for (const error of errors) {
      if (typeof error !== 'string') continue
      await noteSessionFault(ctx.dataDir, { sessionId: route.sessionId, error })
    }
    let dek = null
    if (tier === 'pro') dek = (await loadDek(ctx.dataDir)).dek
    const result = await repairSession({
      tier,
      dataDir: ctx.dataDir,
      dshHome: ctx.dshHome,
      agentsHome: ctx.agentsHome,
      dek,
      env: ctx.env,
      sessionId: route.sessionId,
      force: flags.force === true || flags.force === 'true',
    })
    emit(ctx, {
      text: bi(
        `已先加密留底 ${result.snapshotId}，再处理会话 ${result.sessionId}（${result.action}）。撤销：undohaven guard undo 400`,
        `Encrypted snapshot ${result.snapshotId} was taken before repairing session ${result.sessionId} (${result.action}). Undo: undohaven guard undo 400`,
      ),
      route: 'poison',
      ...result,
    })
    return 0
  }
  const dek = tier === 'pro' ? await ensureDek(ctx) : null
  const result = await repairBrokenSessions({
    tier,
    dek,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    dataDir: ctx.dataDir,
    env: ctx.env,
    sessionId: route.sessionId,
  })
  const text = result.repaired
    ? bi(
      `已先加密留底 ${result.snapshotId}，再修好 ${result.files.length} 份会话。宿主 restore 已通过。原文件留在 .corrupt。撤销：undohaven guard undo sessions。`,
      `Encrypted snapshot ${result.snapshotId} was taken before repairing ${result.files.length} session(s). The host restore accepted them. Originals are kept as .corrupt. Undo: undohaven guard undo sessions.`,
    )
    : result.rolledBack
      ? bi(
        `宿主会话恢复没有通过（${result.verifyError || result.code}）。已退回加密快照 ${result.snapshotId}。`,
        `The host session restore did not accept the repair (${result.verifyError || result.code}). Rolled back to encrypted snapshot ${result.snapshotId}.`,
      )
      : bi('没有可以自动修的会话。', 'No session can be repaired automatically.')
  emit(ctx, { text, route: 'sessions', ...result, tier })
  return result.repaired ? 0 : (result.rolledBack ? 1 : 0)
}

async function cmdGuardUndo(ctx, positionals, tier) {
  const times = await undoJournalTimes(ctx.dataDir)
  const kind = routeGuardUndo({ positionals, ...times })
  if (!kind) {
    throw new HouhuiError(
      'nothing_to_undo',
      '没有可撤销的会话修复。重复 400 用 undohaven guard undo 400。坏消息隔离用 undohaven guard undo quarantine。v4 急救用 undohaven guard undo sessions。',
      'There is no session repair to undo. Repeated 400s use undohaven guard undo 400. Poison quarantine uses undohaven guard undo quarantine. v4 first aid uses undohaven guard undo sessions.',
    )
  }
  if (kind === 'quarantine') {
    const dek = tier === 'pro' ? await ensureDek(ctx) : null
    const result = await undoBrokenSessionRepair({
      tier,
      kind: 'quarantine',
      dek,
      dshHome: ctx.dshHome,
      agentsHome: ctx.agentsHome,
      dataDir: ctx.dataDir,
      env: ctx.env,
    })
    emit(ctx, { text: bi(result.zh, result.en), route: 'quarantine', ...result })
    return 0
  }
  if (kind === 'poison') {
    const dek = await ensureDek(ctx)
    const result = await undoSessionRepair({
      dataDir: ctx.dataDir,
      dshHome: ctx.dshHome,
      agentsHome: ctx.agentsHome,
      dek,
      env: ctx.env,
    })
    emit(ctx, {
      text: bi(`已用修复前的快照 ${result.snapshotId} 把会话 ${result.sessionId} 放回去。`, `Put session ${result.sessionId} back from the pre-repair snapshot ${result.snapshotId}.`),
      route: 'poison',
      ...result,
    })
    return 0
  }
  const dek = tier === 'pro' ? await ensureDek(ctx) : null
  const result = await undoBrokenSessionRepair({
    tier,
    dek,
    dshHome: ctx.dshHome,
    agentsHome: ctx.agentsHome,
    dataDir: ctx.dataDir,
    env: ctx.env,
  })
  emit(ctx, { text: bi(result.zh, result.en), route: 'sessions', ...result })
  return 0
}

async function cmdGuard(ctx, flags, positionals) {
  const action = positionals[0] || 'scan'
  const { tier, apiBase } = await guardTier(ctx)
  if (action === 'block') {
    const spec = positionals[1] || ''
    const blocklist = await loadBlocklist({ apiBase, tier, dataDir: ctx.dataDir })
    if (!spec) {
      const lines = (blocklist.entries || []).map((entry) => `${entry.name}@${(entry.versions || []).join(',')} ${entry.url}`)
      emit(ctx, { text: lines.join('\n') || 'empty', entries: blocklist.entries })
      return 0
    }
    const at = spec.lastIndexOf('@')
    const name = at > 0 ? spec.slice(0, at) : spec
    const version = at > 0 ? spec.slice(at + 1) : ''
    const hit = matchBlock(blocklist.entries, name, version)
    if (!hit) {
      emit(ctx, { text: bi(`${spec} 不在拦截名单里。`, `${spec} is not on the blocklist.`), blocked: false })
      return 0
    }
    emit(ctx, { text: bi(`拒绝安装或启用 ${spec}。${hit.url}`, `Refusing to install or enable ${spec}. ${hit.url}`), blocked: true, advisory: hit })
    return 1
  }
  if (action === 'history') {
    const name = positionals[1]
    if (!name) throw new HouhuiError('need_plugin', '用法：undohaven guard history <plugin>', 'Usage: undohaven guard history <plugin>')
    const history = await listPluginHistory(ctx.dataDir, name)
    const lines = history.map((item) => `${item.at}  ${item.snapshotId}  ${item.spec}`)
    emit(ctx, { text: lines.join('\n') || bi('还没有这个插件的回滚点。', 'No rollback points for this plugin yet.'), history })
    return 0
  }
  if (action === 'sessions') return cmdSessionExam(ctx, flags, 'guard')
  if (action === 'update' || action === 'resume') {
    const waitRaw = flags.wait
    const timeoutMs = action === 'resume'
      ? 0
      : (waitRaw == null || waitRaw === true ? 15000 : Number(waitRaw))
    if (action === 'update' && (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 120000)) {
      throw new HouhuiError('bad_wait', '等待毫秒数要在 0 和 120000 之间。', 'Wait must be between 0 and 120000 milliseconds.')
    }
    if (action === 'update') {
      const journal = await prepareGuardUpdate({
        dshHome: ctx.dshHome,
        dataDir: ctx.dataDir,
        timeoutMs,
      })
      const text = journal.idle
        ? bi(
          `现在没有在跑的回合（等了 ${journal.waitedMs} ms）。可以更新 Guard。更新会重启 dsh。`,
          `No turn is running (waited ${journal.waitedMs} ms). Guard can update. The update restarts dsh.`,
        )
        : bi(
          `还有 ${journal.turns.length} 个回合在跑。已记下。更新会重启 dsh，重启后运行 undohaven guard resume。`,
          `Recorded ${journal.turns.length} in-flight turn(s). The update restarts dsh. After it, run undohaven guard resume.`,
        )
      emit(ctx, { text, ...journal })
      return journal.idle ? 0 : 2
    }
    const result = await resumeAfterGuardUpdate({ dshHome: ctx.dshHome, dataDir: ctx.dataDir })
    const lines = result.prompts.map((item) => `${item.sessionId}  ${item.prompt}`)
    const skipped = result.skipped.map((item) => `${item.sessionId}  skipped (${item.reason})`)
    const text = [...lines, ...skipped].join('\n') || bi('没有需要续跑的回合。', 'No turn needs to be continued.')
    emit(ctx, { text, ...result })
    return 0
  }
  if (action === 'preflight') {
    const dir = positionals[1]
    if (!dir) throw new HouhuiError('need_plugin', '用法：undohaven guard preflight <插件目录>', 'Usage: undohaven guard preflight <plugin-dir>')
    const shipped = await readShippedRelease({ ...doctorOpts(ctx, flags), env: ctx.env })
    const result = await preflightPlugin(dir, { platform: process.platform, hostVersion: shipped.version })
    emit(ctx, { text: bi(result.zh, result.en), ...result })
    if (result.block) return 1
    if (result.inboxFlag) return 3
    if (result.warn || result.incomplete) return 2
    return 0
  }
  if (action === 'repair') return cmdGuardRepair(ctx, flags, positionals, tier)
  if (action === 'undo') return cmdGuardUndo(ctx, positionals, tier)
  if (action === 'rollback') {
    const name = positionals[1]
    if (!name) throw new HouhuiError('need_plugin', '用法：undohaven guard rollback <plugin> [--to <snapshot|version>]', 'Usage: undohaven guard rollback <plugin> [--to <snapshot|version>]')
    const result = await rollbackGuard({
      tier,
      dataDir: ctx.dataDir,
      name,
      to: flags.to,
      applyPlugin: async ({ id }) => {
        const record = await readSnapshotRecord(ctx.dataDir, id)
        const plugins = await pluginsFromRecord(ctx, record)
        if (!plugins) throw new HouhuiError('no_plugin_state', '这份快照没有插件清单。', 'This snapshot has no plugin list.')
        const changed = await restoreOnePlugin(ctx.dshHome, plugins, name)
        return { id, scope: 'plugin', changed }
      },
    })
    emit(ctx, {
      text: bi(`已从 ${result.id} 恢复插件声明和 dsh 配置目录。${result.limitation}`, `Restored the plugin spec and dsh config directory from ${result.id}. ${result.limitation}`),
      ...result,
    })
    return 0
  }
  if (action === 'fault') {
    const sessionId = flags.session || positionals[1]
    const error = Array.isArray(flags.error) ? flags.error.at(-1) : flags.error
    if (!sessionId || typeof error !== 'string') {
      throw new HouhuiError('need_error', '用法：undohaven guard fault --session <id> --error <400 原文>', 'Usage: undohaven guard fault --session <id> --error <400 text>')
    }
    const report = await noteSessionFault(ctx.dataDir, { sessionId, error })
    const exam = await inspectSessionHome(ctx.dshHome, { env: ctx.env, sessionId, errors: [error] }).catch(() => null)
    const hit = exam?.findings?.find((item) => item.code === 'missing-role' || item.code === 'tool-addition' || item.code === 'content-risk')
    const where = hit ? `${hit.code} seq ${hit.seq ?? '-'} ${hit.type || '-'}` : report.sample?.kind || '400'
    const quarantine = hit && (hit.code === 'missing-role' || hit.code === 'tool-addition' || hit.code === 'content-risk')
    emit(ctx, {
      text: quarantine
        ? bi(
          `坏消息 ${where}。免费版只报告。确认后 Pro：undohaven guard repair quarantine --session ${sessionId} --yes。替换工具结果会改变模型看到的内容。`,
          `Poison message ${where}. The free tier only reports it. After you confirm, Pro: undohaven guard repair quarantine --session ${sessionId} --yes. Replacing a tool result changes what the model sees.`,
        )
        : report.poisoned
          ? bi(`同一个位置已经连续 ${report.count} 次 400。可以 undohaven guard repair 400 --session ${sessionId}`, `The same spot has returned 400, ${report.count} times in a row. You can run undohaven guard repair 400 --session ${sessionId}`)
          : bi('已记下这次错误。同一个位置再出现一次，就可以修复。', 'Noted this error. One more at the same spot and it can be repaired.'),
      ...report,
      class: hit?.code || report.sample?.kind || null,
      seq: hit?.seq ?? null,
      eventType: hit?.type || null,
      sample: undefined,
    })
    return 0
  }
  if (action === 'config') {
    const found = await inspectWipedProfiles(ctx.dshHome)
    const versions = await listConfigVersions(ctx.dataDir)
    const backups = await listPatchBackups(ctx.dshHome)
    const lines = [
      bi(
        'cordis.patch.yml 的备份不显示内容，只有时间和有差异的键名。',
        'cordis.patch.yml backups are not shown. Only the time and the names of differing keys.',
      ),
    ]
    if (found.prompt) lines.push(found.prompt.zh, found.prompt.en, found.prompt.command)
    for (const row of backups) lines.push(`${row.at}  ${row.profile}/${row.name}  ${row.keys.join(', ') || '(no differing keys)'}`)
    for (const row of versions) lines.push(`${row.createdAt}  ${row.id}  ${(row.tags || []).join(',')}`)
    emit(ctx, {
      text: lines.join('\n'),
      wiped: found.profiles,
      prompt: found.prompt,
      backups,
      versions,
    })
    return 0
  }
  if (action === 'config-restore') {
    const profile = flags.profile || positionals[1]
    if (!profile || profile === true) {
      throw new HouhuiError('need_profile', '用法：undohaven guard config-restore --profile <name> [--item <id>] [--from bak|<snapshot>]', 'Usage: undohaven guard config-restore --profile <name> [--item <id>] [--from bak|<snapshot>]')
    }
    const items = flags.item ? (Array.isArray(flags.item) ? flags.item : [flags.item]).filter((item) => typeof item === 'string') : []
    let dek = null
    if (tier === 'pro') dek = (await loadDek(ctx.dataDir)).dek
    const result = await restoreProfileConfig({
      tier,
      dataDir: ctx.dataDir,
      dshHome: ctx.dshHome,
      agentsHome: ctx.agentsHome,
      dek,
      env: ctx.env,
      profile,
      items,
      from: typeof flags.from === 'string' ? flags.from : null,
    })
    emit(ctx, {
      text: bi(
        `已从 ${result.from} 还原 ${result.restored.join(', ') || '全部条目'}。还原前的快照是 ${result.snapshotId}。`,
        `Restored ${result.restored.join(', ') || 'every entry'} from ${result.from}. The snapshot taken first is ${result.snapshotId}.`,
      ),
      ...result,
    })
    return 0
  }
  if (action === 'diff' && tier !== 'pro') {
    throw new HouhuiError('pro_required', '能力差异是专业版功能。免费版仍有基线扫描和每周名单。https://undohaven.com/zh/pricing?utm_source=cli', 'Capability diff is a Pro feature. Free still has the baseline scan and the weekly blocklist. https://undohaven.com/pricing?utm_source=cli', { exitCode: 4 })
  }
  let dek = null
  if (tier === 'pro') {
    const keys = await loadDek(ctx.dataDir)
    dek = keys.dek
  }
  const result = await scanGuard({
    tier,
    apiBase,
    dataDir: ctx.dataDir,
    dshHome: ctx.dshHome,
    createSnapshot: dek ? async (plugin) => createSnapshot({
      dataDir: ctx.dataDir,
      dshHome: ctx.dshHome,
      agentsHome: ctx.agentsHome,
      dek,
      env: ctx.env,
      kind: 'pre-change',
      tags: ['guard', plugin.name],
    }) : null,
    pinSnapshot: dek ? async (id) => pinSnapshot({ dataDir: ctx.dataDir, dshHome: ctx.dshHome, dek, env: ctx.env }, id) : null,
  })
  if (action === 'diff') {
    const lines = result.changes.map((change) => formatGuardChange(change))
    emit(ctx, { text: lines.join('\n') || bi('没有新的能力。', 'No new capabilities.'), changes: result.changes, blocked: result.blocked })
    return result.blocked.length ? 1 : 0
  }
  const lines = [
    `tier ${result.tier}`,
    ...result.blocked.map((item) => `blocked ${item.name}@${item.version} ${item.advisory.url}`),
    ...(result.sessionRisk || []).map((item) => {
      const patterns = item.patterns?.length ? item.patterns.join(', ') : item.pattern
      const prefix = item.level === 'red' ? 'RED' : 'session-risk'
      return `${prefix} ${item.name}@${item.version}: ${patterns}`
    }),
    ...result.changes.map((item) => formatGuardChange(item)),
    ROLLBACK_LIMIT,
  ]
  emit(ctx, { text: lines.filter(Boolean).join('\n'), tier: result.tier, blocked: result.blocked, changes: result.changes })
  return result.blocked.length ? 1 : 0
}

function formatGuardChange(change) {
  const bits = [
    change.delta?.shell ? 'shell' : '',
    change.delta?.credentials ? 'credentials' : '',
    change.delta?.network ? 'network' : '',
    ...(change.delta?.installScripts || []).map((item) => `install:${item}`),
    ...(change.delta?.domains || []),
    ...(change.declared || []).map((item) => `declared:${item}`),
  ].filter(Boolean)
  const from = change.from || 'new'
  return `${change.name} ${from} -> ${change.to}: ${bits.join(', ') || 'no new shell, credentials, network, install script, or domain'}`
}

async function cmdTrial(ctx) {
  const { cloud } = await cloudFor(ctx)
  if (!cloud) throw new HouhuiError('login_required', '请先登录', 'Log in first')
  const trial = await cloud.startTrial()
  emit(ctx, { text: bi(`已开始 ${trial.days} 天试用，不需要银行卡。`, `Started a ${trial.days}-day trial. No card required.`), ok: true, ...trial })
  return 0
}

async function cmdDrop(ctx, flags, positionals) {
  const file = positionals[0]
  if (!file || file === true) throw new HouhuiError('need_file', '用法：undohaven drop <文件>', 'Usage: undohaven drop <file>')
  const result = await dropFile(file, {
    apiBase: ctx.apiBase || undefined,
    expiryHours: flags.hours,
    env: ctx.env,
    headers: ctx.env.UNDOHAVEN_DROP_IP ? { 'cf-connecting-ip': ctx.env.UNDOHAVEN_DROP_IP } : undefined,
  })
  if (ctx.json) console.log(JSON.stringify({ ok: true, ...result }))
  else {
    console.log(result.url)
    console.error(bi(DROP_HINT.zh, DROP_HINT.en))
  }
  return 0
}

async function cmdTake(ctx, flags, positionals) {
  const link = positionals[0]
  if (!link || link === true) throw new HouhuiError('need_link', '用法：undohaven take <链接>', 'Usage: undohaven take <url>')
  const result = await takeDrop(link, {
    apiBase: ctx.apiBase || undefined,
    output: flags.output && flags.output !== true ? flags.output : undefined,
    force: flags.force === true,
  })
  emit(ctx, {
    text: bi(`已写入 ${result.path}（${result.bytes} 字节）`, `Wrote ${result.path} (${result.bytes} bytes)`),
    ok: true,
    ...result,
  })
  return 0
}

function help() {
  return [
    'UndoHaven / 后悔药',
    'Unofficial third-party tool compatible with dsh. Losing both passphrase and recovery code = unrecoverable.',
    '默认只在本机做加密快照，不需要登录。 / Default is an encrypted local snapshot. No login.',
    '',
    'undohaven init',
    'undohaven doctor [repair|undo] [--runtime file] [--app-root dir] [--release version] [--no-install]',
    'undohaven snapshot [--include-credentials] [--tag name]',
    'undohaven list',
    'undohaven restore --to <id> [--scope sessions|storages|config|tasks|session|all] [--session <id>] [--local <file>] [--remap old=new] [--yes]',
    'undohaven login [--api URL] [--device-name name] [--recovery]',
    'undohaven logout',
    'undohaven trial',
    'undohaven funnel on|off|status',
    'undohaven storage show | reset | set dir <path> | set s3 --endpoint --bucket --access-key-id',
    'undohaven s3 keys create|list|revoke',
    'undohaven plugins snapshot|restore|diff',
    'undohaven rescue [scan|sessions|disable|undo|list] | undohaven rescue --to <id>',
    'undohaven guard scan|diff|history <plugin>|rollback <plugin> [--to <snapshot|version>]|block [name@version]',
    'undohaven guard sessions [--session <id>]',
    'undohaven guard preflight <plugin-dir>',
    'undohaven guard repair [--session <id>]',
    'undohaven guard repair 400 --session <id> [--error <400 text>] [--force]',
    'undohaven guard repair quarantine --session <id> [--error <text>] --yes',
    'undohaven guard fault --session <id> --error <text>',
    'undohaven guard undo [400|sessions|quarantine]',
    'undohaven guard config',
    'undohaven guard config-restore --profile <name> [--item <id>] [--from bak|<snapshot>]',
    'undohaven guard update [--wait ms]',
    'undohaven guard resume',
    'undohaven drop <file> [--hours 1|6|24|48]',
    'undohaven take <url> [--output path]',
    'undohaven migrate-machine --to <id> [--remap old=new] [--yes]',
    'undohaven upgrade <version>',
    'undohaven export --local <file>',
    '',
    '--dsh-home --agents-home --data-dir --api --json',
  ].join('\n')
}

export async function main(argv = process.argv) {
  const { command, flags, positionals } = parseArgs(argv)
  try {
    if (!command || command === 'help' || flags.help) {
      console.log(help())
      return 0
    }
    const ctx = context(flags)
    if (command === 'funnel') return await cmdFunnel(ctx, positionals)
    await reportAnonymousEvent(ctx.dataDir, 'install', null, ctx.env).catch(() => {})
    if (command === 'init') return await cmdInit(ctx)
    if (command === 'doctor') return await cmdDoctor(ctx, flags, positionals)
    if (command === 'snapshot') return await cmdSnapshot(ctx, flags)
    if (command === 'list') return await cmdList(ctx, flags)
    if (command === 'restore') return await cmdRestore(ctx, flags)
    if (command === 'login') return await cmdLogin(ctx, flags)
    if (command === 'logout') return await cmdLogout(ctx)
    if (command === 'migrate-machine') return await cmdMigrate(ctx, flags)
    if (command === 'upgrade') return await cmdUpgrade(ctx, flags, positionals)
    if (command === 'export') return await cmdExport(ctx, flags)
    if (command === 'storage') return await cmdStorage(ctx, flags, positionals)
    if (command === 's3') return await cmdS3Keys(ctx, flags, positionals)
    if (command === 'plugins') return await cmdPlugins(ctx, flags, positionals)
    if (command === 'rescue') return await cmdRescue(ctx, flags, positionals)
    if (command === 'guard') return await cmdGuard(ctx, flags, positionals)
    if (command === 'trial') return await cmdTrial(ctx)
    if (command === 'drop') return await cmdDrop(ctx, flags, positionals)
    if (command === 'take') return await cmdTake(ctx, flags, positionals)
    if (command === 'startup') {
      const { cloud } = await cloudFor(ctx)
      const result = await onRuntimeStart({
        dataDir: ctx.dataDir,
        dshHome: ctx.dshHome,
        agentsHome: ctx.agentsHome,
        cloud,
        env: ctx.env,
      })
      emit(ctx, { text: bi(`启动快照 ${result.snapshot.id}`, `Startup snapshot ${result.snapshot.id}`), ok: true, id: result.snapshot.id, pinned: result.pinned?.id ?? null, versions: result.versions })
      return result.snapshot.cloudError ? 1 : 0
    }
    console.error(help())
    return 2
  } catch (error) {
    if (error instanceof HouhuiError) {
      if (flags.json) console.error(JSON.stringify({ ok: false, code: error.code, zh: error.zh, en: error.en }))
      else console.error(error.message)
      return error.exitCode ?? 1
    }
    console.error(error?.stack || String(error))
    return 1
  }
}
