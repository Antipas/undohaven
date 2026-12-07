export { HouhuiError, bi } from './errors.js'
export { parseYaml, YamlError } from './yaml.js'
export { chunkBuffer, CdcStream, MIN_SIZE, AVG_SIZE, MAX_SIZE, cutEnd } from './cdc.js'
export {
  ARGON2,
  seal,
  open,
  deriveKek,
  generateDek,
  createKeySet,
  wordsFromEntropy,
  entropyFromWords,
  generateRecovery,
  unwrapWithPassphrase,
  unwrapWithRecovery,
  hmacChunkId,
  chunkIdKey,
  chunkEncKey,
  manifestKey,
  sha256,
  b64,
  fromB64,
  randomId,
} from './crypto.js'
export { resolveDshHome, resolveAgentsHome, resolveDataDir, safeJoin } from './paths.js'
export { classifyDsh, classifyAgents, scanRoot, isSessionFile, isStraySessionsDir, isModelWeight, escapesTree, DEFAULT_MAX_FILE_BYTES } from './scan.js'
export { inspectZstd, repairZstd, repairJsonl, readSessionHeader, decompressZstdFrames } from './session.js'
export { snapshotSqlite } from './sqlite.js'
export { doctor } from './doctor.js'
export {
  OFFICIAL_BUNDLES,
  DOCTOR_LINKS,
  DOCTOR_QUOTES,
  readShippedRelease,
  startupCheckup,
  repairStartup,
  rescueDisable,
  undoStartupRepair,
} from './startup-doctor.js'
export { rescueScan } from './doctor-compat.js'
export { fileLockHeld, assertDshStopped, portOpen, windowsSessionSemaphoreName, textListsDshProcess } from './lock.js'
export { detectDshVersions } from './versions.js'
export { CloudClient } from './cloud.js'
export {
  loadConfig,
  saveConfig,
  loadState,
  saveState,
  loadKeyFile,
  saveKeyFile,
  loadDek,
  establishKeys,
  unlockPassphrase,
  rotatePassphrase,
  publicKeyFields,
} from './keys.js'
export {
  createSnapshot,
  listSnapshots,
  readSnapshotEntry,
  restoreSnapshot,
  pinSnapshot,
  onRuntimeStart,
  exportArchive,
  readArchive,
  importArchive,
  upgradeRuntime,
  reinstallProfiles,
  migrateMachine,
  cloudFromConfig,
  decryptManifest,
  publishSnapshot,
  uploadPendingLocal,
} from './engine.js'
export { isWatchedStorage } from './items.js'
export { captureStorageChanges, watchStorages } from './watch.js'
export { PLANS, PRICES, PRICE_ENV, effectivePlan, versionLine, isCrossMajorDowngrade } from './plans.js'
export {
  applyPathRemap,
  assessWorkingDirectory,
  encodeSegment,
  parseRemapSpec,
  pathsEquivalent,
  planPathRemap,
  projectKey,
  remapPath,
  rewriteSessionBytes,
  settlePathRemap,
  worktreeLayout,
} from './path-remap.js'
export { padBlob, unpadBlob, loadStorageConfig, saveStorageConfig, redactStorage, s3Call, newDeviceLabel } from './byo.js'
export { UPGRADE, readPrompts, writePrompts } from './prompts.js'
export { ANONYMOUS_FUNNEL, anonymousMeta, funnelOptedIn, limitNudgeLine, reportAnonymousEvent, showLimitNudge, TRIAL_URL } from './funnel.js'
export {
  DROP_HINT,
  DROP_ID,
  DROP_LIMITS,
  assertDropCiphertext,
  b64url,
  dropApiBase,
  dropFile,
  dropObjectKey,
  fromB64url,
  maxPlaintextBytes,
  normalizeExpiryHours,
  openDrop,
  packDropPlaintext,
  parseDropLink,
  sanitizeDropName,
  sealDrop,
  takeDrop,
} from './drop.js'
export { BROWSER_RUNTIME, dropPageHtml } from './drop-browser.js'
export { DROP_MIGRATION_SQL, DROP_SQL, createD1DropStore, createMemoryDropStore, handleDropRequest, listenDropServer, sweepExpired } from './drop-worker.js'
export { PUBLIC_TEMP_HOSTS, inspectPublicUpload, publicHostsIn, refusePublicUpload } from './public-upload.js'
export { readPaddedChunk, readSnapshotRecord } from './store.js'
export { createFileSnapshot, listFileSnapshots, readFileManifest, restoreFileSnapshot } from './filesnap.js'
export {
  GUARD_SEED,
  ROLLBACK_LIMIT,
  diffCapabilities,
  disableBlocked,
  hashDirectory,
  listInstalledPlugins,
  loadBlocklist,
  matchBlock,
  readBaseline,
  declaredFromManifest,
  listPluginHistory,
  notePluginPoints,
  inboxCallHits,
  inboxShapeHits,
  foreignEventHits,
  foreignTypeOwners,
  preflightPlugin,
  rollbackGuard,
  scanGuard,
  sessionBreakHits,
  suspectInboxPlugins,
} from './guard.js'
export { FRAMEWORK_EVENT_TYPES, isFrameworkEventType } from './event-types.js'
export { releaseHardLink, writeReplacing } from './safe-write.js'
export {
  fateOfEvents,
  listInFlightTurns,
  prepareGuardUpdate,
  resumeAfterGuardUpdate,
} from './guard-update.js'
export {
  examEvents,
  inspectSessionHome,
  loadSessionDocument,
  locateOfficialSessionRestore,
  packEventSeqs,
  pluginCause,
  quarantinePoisonSessions,
  repairBrokenSessions,
  undoBrokenSessionRepair,
} from './session-repair.js'
export {
  SESSION_FAULTS,
  decodeSession,
  encodeSession,
  faultPlace,
  findSessionLogs,
  indexReplay,
  isContentRiskText,
  isMissingRoleText,
  loadFaultErrors,
  noteSessionFault,
  parseProviderError,
  repairEvents,
  repairSession,
  repeatedFault,
  undoSessionRepair,
} from './poison-repair.js'
export {
  MODEL_VISIBLE_NOTE,
  POISON_LINKS,
  WRITE_SIDE_GUARD,
  framePoisonSession,
  isContentLessToolAddition,
  isExternalContentTool,
  lacksMessageIdentity,
  planPoisonRepair,
  presentPoisonFinding,
  resolveToolAdditionContent,
  sessionPoisonHits,
  v4FramingOk,
} from './poison-quarantine.js'
export {
  PATCH_SENSITIVE_NOTE,
  RENAMED_CONFIG_KEYS,
  diffPatchKeyNames,
  inspectRenamedConfigText,
  listPatchBackups,
  scanRenamedConfig,
  versionAtLeast,
} from './config-guard.js'
export {
  routeGuardRepair,
  routeGuardUndo,
} from './guard-route.js'
export {
  applyDisabledFlags,
  collectPluginState,
  diffPluginState,
  installProfile,
  loadPluginState,
  restoreOnePlugin,
  restorePluginState,
  savePluginState,
} from './plugins.js'
export {
  applyConfigRestore,
  captureProfileChanges,
  inspectWipedProfiles,
  isEmptyPatchTemplate,
  listConfigVersions,
  rememberProfileWipe,
  restoreProfileConfig,
  splitPatch,
  watchProfiles,
  wipePrompt,
} from './profile-keep.js'
