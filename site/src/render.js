import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const ANSWERS = JSON.parse(readFileSync(join(ROOT, 'answers.json'), 'utf8'))
const LONGTAIL = JSON.parse(readFileSync(join(ROOT, 'longtail.json'), 'utf8'))
const DOCS = JSON.parse(readFileSync(join(ROOT, 'docs.json'), 'utf8'))
const META = JSON.parse(readFileSync(join(ROOT, 'meta.json'), 'utf8'))

export const ORIGIN = 'https://undohaven.com'
export const EMAIL = 'support@undohaven.com'
export const SITE_UPDATED = '2026-12-03'
export const PAGE_UPDATED = '2026-12-19'
export const PLUGIN_INSTALL = 'dsh plugin --profile web add dsh-undohaven'
export const CLI_INSTALL = 'npx undohaven init'
export const LOG_GATE_INSTALL = 'dsh plugin --profile web add dsh-log-gate'

const PLUGIN_CATEGORIES = [
  'agi', 'browser', 'dev', 'docs', 'git', 'identity', 'fun', 'memory', 'model',
  'notify', 'market', 'remote', 'security', 'session', 'skill', 'theme', 'tools',
  'ui', 'usage', 'vision', 'voice', 'workflow',
]

const MODIFIED_PATHS = new Set([
  '/',
  '/answers',
  '/answers/snapshot-before-dsh-upgrade',
  '/answers/upgrade-dsh-safely',
  '/answers/agent-deleted-home-directory',
  '/docs',
  '/docs/install',
  '/docs/rescue',
  '/log-gate',
])

const AGENT_EXAMPLE = `import { wrapFetchWithPaymentFromConfig } from '@x402/fetch'
import { ExactEvmScheme } from '@x402/evm'
import { privateKeyToAccount } from 'viem/accounts'

const account = privateKeyToAccount(process.env.X402_PAYER_KEY)
const paidFetch = wrapFetchWithPaymentFromConfig(fetch, {
  schemes: [{ network: 'eip155:8453', client: new ExactEvmScheme(account) }],
})
const response = await paidFetch('https://undohaven.com/x402/snapshot', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ label: 'agent-snapshot', files: { 'note.txt': 'hello' } }),
})`

export function allAnswers() {
  return [...ANSWERS, ...LONGTAIL]
}

export function publicPaths() {
  return [
    '/', '/pricing', '/docs', '/encryption', '/privacy', '/terms', '/refund',
    '/log-gate', '/contact', '/answers', '/plugins', '/guides/dsh-config-manager',
    ...PLUGIN_CATEGORIES.map((id) => `/plugins/${id}`),
    ...DOCS.map((doc) => `/docs/${doc.slug}`),
    ...allAnswers().map((item) => `/answers/${item.slug}`),
  ]
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function enUrlPath(path) {
  return path === '' ? '/' : path
}

function zhUrlPath(path) {
  if (path === '/' || path === '') return '/zh/'
  return `/zh${path}`
}

function absolute(path) {
  return `${ORIGIN}${path}`
}

function lastmodFor(path) {
  return MODIFIED_PATHS.has(path) ? PAGE_UPDATED : SITE_UPDATED
}

function layout(lang, path, title, body, { jsonLd, description, acceptLanguage } = {}) {
  const desc = description || META.home[lang].description
  const selfPath = lang === 'zh' ? zhUrlPath(path) : enUrlPath(path)
  const canonical = absolute(selfPath)
  const english = absolute(enUrlPath(path))
  const chinese = absolute(zhUrlPath(path))
  const here = (target) => (lang === 'zh' ? zhUrlPath(target) : target)
  const toggle = lang === 'zh'
    ? `<a href="${enUrlPath(path)}" hreflang="en">English</a>`
    : `<a href="${zhUrlPath(path)}" hreflang="zh-CN">中文</a>`
  const accountNav = lang === 'zh'
    ? `<a href="/device">登录</a> · <a href="/account">账户</a>`
    : `<a href="/device">Log in</a> · <a href="/account">Account</a>`
  const answersLabel = lang === 'zh' ? '问答' : 'Answers'
  const suggestion = lang === 'en' && /\bzh\b/i.test(acceptLanguage || '')
    ? `<p class="lang-suggest"><a href="${zhUrlPath(path)}">中文页面</a></p>`
    : ''
  return `<!doctype html>
<html lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(desc)}">
  <link rel="icon" href="/favicon.ico" type="image/x-icon">
  <link rel="canonical" href="${canonical}">
  <link rel="alternate" hreflang="en" href="${english}">
  <link rel="alternate" hreflang="zh-CN" href="${chinese}">
  <link rel="alternate" hreflang="x-default" href="${english}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(desc)}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:type" content="website">
  <meta property="og:image" content="${ORIGIN}/og.png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${esc(title)}">
  <meta name="twitter:description" content="${esc(desc)}">
  <meta name="twitter:image" content="${ORIGIN}/og.png">
  <script defer data-domain="undohaven.com" data-api="/stats/event" src="/js/script.js"></script>
  ${jsonLd ? `<script type="application/ld+json">${jsonLd.replace(/</g, '\\u003c')}</script>` : ''}
  <style>
    body { margin:0; background:#140e0c; color:#f4efe4; font-family: Palatino, "Songti SC", serif; }
    main, header, footer { width:min(880px, calc(100% - 32px)); margin:0 auto; }
    a { color:#c6a15b; }
    h1 { font-weight:500; font-size:clamp(36px, 6vw, 60px); line-height:1; }
    .en, .zh { opacity:.85; }
    .card { border:1px solid rgba(244,239,228,.16); border-radius:16px; padding:16px; margin:12px 0; }
    code { font-family: ui-monospace, monospace; }
    .hi { outline:1px solid #c44536; }
    .lang-suggest { border:1px solid rgba(198,161,91,.5); border-radius:12px; padding:8px 12px; }
    button.copy-install, button.buy, button.copy-agent { background:#c44536; color:#fff; border:0; border-radius:999px; padding:8px 14px; font:inherit; cursor:pointer; }
    button.buy { margin-top:8px; }
    .buys { display:flex; flex-wrap:wrap; gap:12px; align-items:center; }
  </style>
</head>
<body>
  <header><p><a href="${here('/')}">UndoHaven</a> · <a href="${here('/pricing')}">${lang === 'zh' ? '价格' : 'Pricing'}</a> · <a href="${here('/docs')}">${lang === 'zh' ? '文档' : 'Docs'}</a> · <a href="${here('/answers')}">${answersLabel}</a> · <a href="${here('/plugins')}">${lang === 'zh' ? '插件' : 'Plugins'}</a> · <a href="${here('/log-gate')}">${lang === 'zh' ? '日志闸门' : 'Log gate'}</a> · <a href="${here('/encryption')}">${lang === 'zh' ? '加密' : 'Encryption'}</a> · <a href="${here('/answers/what-can-undohaven-see')}">${lang === 'zh' ? '能看到什么' : 'What we see'}</a> · ${accountNav} · ${toggle}</p></header>
  ${suggestion}
  <main>${body}</main>
  <footer>
    <p>${lang === 'zh' ? 'UndoHaven（后悔药）是兼容 dsh 的非官方第三方工具。' : 'UndoHaven is an unofficial third-party tool compatible with dsh.'}</p>
    <p><a href="${here('/contact')}">${lang === 'zh' ? '联系' : 'Contact'}</a> · <a href="${here('/plugins')}">${lang === 'zh' ? 'dsh 插件目录' : 'dsh plugin directory'}</a> · <a href="mailto:${EMAIL}">${EMAIL}</a></p>
  </footer>
</body></html>`
}

function copyScript(command) {
  return `<script>
      document.querySelectorAll('.copy-install').forEach(function (button) {
        button.addEventListener('click', function () {
          var cmd = button.getAttribute('data-cmd') || ${JSON.stringify(command)}
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(cmd)
        })
      })
    </script>`
}

function installPanel(lang, command = CLI_INSTALL) {
  const pricing = lang === 'zh' ? '/zh/pricing' : '/pricing'
  const steps = lang === 'zh'
    ? ['安装：复制这条命令。', '第一份快照：它会加密留在这台机器上。', '回滚：undohaven restore --to SNAPSHOT_ID']
    : ['Install: copy this command.', 'First snapshot: it stays encrypted on this machine.', 'Roll back: undohaven restore --to SNAPSHOT_ID']
  const free = lang === 'zh'
    ? `免费版是本机加密快照：1 GB、7 天、1 台设备。<a href="${pricing}">价格</a>`
    : `Free is a local encrypted snapshot: 1 GB, 7 days, 1 device. <a href="${pricing}">Pricing</a>`
  const label = lang === 'zh' ? '复制' : 'Copy'
  return `<div class="card">
      <p><code>${esc(command)}</code> <button type="button" class="copy-install" data-cmd="${esc(command)}">${label}</button></p>
      <ol>${steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>
      <p>${free}</p>
    </div>
    ${copyScript(command)}`
}

function homeInstall(lang) {
  const label = lang === 'zh' ? '复制' : 'Copy'
  const alt = lang === 'zh' ? '也可以用命令行：' : 'CLI alternative:'
  return `<div class="card">
      <p><code>${PLUGIN_INSTALL}</code> <button type="button" class="copy-install" data-cmd="${PLUGIN_INSTALL}">${label}</button></p>
      <p>${alt} <code>${CLI_INSTALL}</code> <button type="button" class="copy-install" data-cmd="${CLI_INSTALL}">${label}</button></p>
    </div>
    ${copyScript(PLUGIN_INSTALL)}`
}

function planOffer(lang, currency = 'usd') {
  const cny = currency === 'cny'
  const month = cny ? 'pro_month_cny' : 'pro_month_usd'
  const year = cny ? 'pro_year_cny' : 'pro_year_usd'
  const monthLabel = cny ? '购买专业版 · ¥15 / 月' : lang === 'zh' ? '购买专业版 · $6 / 月' : 'Buy Pro · $6 / month'
  const yearLabel = cny ? '购买专业版 · ¥128 / 年' : lang === 'zh' ? '购买专业版 · $48 / 年' : 'Buy Pro · $48 / year'
  return { month, year, monthLabel, yearLabel }
}

function buyForm(kind, label, path = '') {
  return `<form method="post" action="/billing/start"><input type="hidden" name="plan" value="${esc(kind)}"><input type="hidden" name="source" value="web"><input type="hidden" name="path" value="${esc(path)}"><button class="buy" type="submit">${esc(label)}</button></form>`
}

function heroBuys(lang, currency = 'usd') {
  const offer = planOffer(lang, currency)
  const path = lang === 'zh' ? '/zh/' : '/'
  return `<div class="buys">${buyForm(offer.month, offer.monthLabel, path)} ${buyForm(offer.year, offer.yearLabel, path)}</div>`
}

function homePricing(lang, currency = 'usd') {
  const { month, monthLabel, yearLabel } = planOffer(lang, currency)
  const all = lang === 'zh' ? '/zh/pricing' : '/pricing'
  const path = lang === 'zh' ? '/zh/' : '/'
  const allLabel = lang === 'zh' ? '查看全部定价' : 'See all pricing'
  const title = lang === 'zh' ? '价格' : 'Pricing'
  const switcher = lang === 'zh' ? `<p><a href="?currency=usd">USD</a> · <a href="?currency=cny">CNY</a></p>` : ''
  return `<section class="card" id="pricing">
    <h2>${title}</h2>
    ${switcher}
    <p>${monthLabel} · ${yearLabel}</p>
    <p>${buyForm(month, monthLabel, path)}</p>
    <p><a href="${all}">${allLabel}</a></p>
  </section>`
}

function commonIssues(lang) {
  const prefix = lang === 'zh' ? '/zh' : ''
  const title = lang === 'zh' ? '常见故障' : 'Common issues'
  const items = lang === 'zh'
    ? [
        [`${prefix}/answers/snapshot-before-dsh-upgrade`, '升级 dsh 之前先做快照'],
        [`${prefix}/answers/upgrade-dsh-safely`, '怎样安全升级 dsh'],
        [`${prefix}/answers/agent-deleted-home-directory`, 'agent 删了家目录还能救回什么'],
        [`${prefix}/answers/restore-deleted-dsh-session`, '恢复被删的 dsh 会话'],
        [`${prefix}/answers/move-dsh-to-new-computer`, '把 dsh 搬到新电脑'],
        [`${prefix}/docs/rescue`, 'dsh 起不来时救援 profile'],
      ]
    : [
        [`${prefix}/answers/snapshot-before-dsh-upgrade`, 'Snapshot before you upgrade dsh'],
        [`${prefix}/answers/upgrade-dsh-safely`, 'Upgrade dsh safely'],
        [`${prefix}/answers/agent-deleted-home-directory`, 'Agent deleted the home directory'],
        [`${prefix}/answers/restore-deleted-dsh-session`, 'Restore a deleted dsh session'],
        [`${prefix}/answers/move-dsh-to-new-computer`, 'Move dsh to a new computer'],
        [`${prefix}/docs/rescue`, "dsh won't start: rescue the profile"],
      ]
  return `<section class="card" id="common-issues">
    <h2>${title}</h2>
    <ul>${items.map(([href, label]) => `<li><a href="${href}">${esc(label)}</a></li>`).join('')}</ul>
  </section>`
}

function agentSection(lang) {
  const docs = lang === 'zh' ? '/zh/docs/x402' : '/docs/x402'
  const title = lang === 'zh' ? '给 AI agent' : 'For AI agents'
  const lead = lang === 'zh'
    ? '陌生人 agent 不用注册，用 x402（HTTP 402）付 USDC。UndoHaven（后悔药）是兼容 dsh 的非官方第三方工具，与 DeepSeek 没有隶属关系。'
    : 'A stranger agent pays with x402 (HTTP 402) in USDC. No signup. UndoHaven is an unofficial third-party tool compatible with dsh. It is not affiliated with DeepSeek.'
  return `<section class="card" id="for-ai-agents">
    <h2>${title}</h2>
    <p>${lead}</p>
    <p><a href="${docs}">${lang === 'zh' ? '按次付费文档' : 'Paid API docs'}</a> · <a href="/llms.txt">llms.txt</a></p>
    <pre><code class="agent-example">${esc(AGENT_EXAMPLE)}</code></pre>
  </section>`
}

export function homePage(lang = 'en', acceptLanguage = '', currency) {
  const resolvedCurrency = currency || (lang === 'zh' ? 'cny' : 'usd')
  const app = {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'UndoHaven',
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'Linux, macOS, Windows',
    offers: { '@type': 'AggregateOffer', lowPrice: '0', highPrice: '48', priceCurrency: 'USD', offerCount: 2 },
  }
  const meta = META.home[lang]
  const body = lang === 'zh' ? `
    <h1>agent 删了东西？吃颗后悔药。</h1>
    ${homeInstall('zh')}
    <p>本机加密快照，专业版可留机外加密副本。支持换机迁移，并在升级 dsh 0.3.0 前先做保护。</p>
    ${heroBuys('zh', resolvedCurrency)}
    <p class="card"><code>undohaven restore --to &lt;snapshot-id&gt;</code></p>
    <section class="card">
      <h2>实际会发生什么</h2>
      <p>全权限的 agent 可以连本地备份一起删掉家目录。rc 阶段有工作区看起来消失、文件其实还在的报告（讨论 #9986、#8357：<code>workspace create failed: gateway/service-unavailable</code>，<code>workspaceController</code> 不可用）。存储版本戳会挡住降级，除非先恢复升级前快照。</p>
    </section>
    <section class="card">
      <h2>信任</h2>
      <p>端到端加密。密钥留在本地。客户端开源（<code>packages/core/src/crypto.js</code>）。口令和恢复码都丢了，备份就解不开。订阅可在首次扣款后 14 天内退款，写信给 ${EMAIL}。见<a href="/zh/refund">退款政策</a>。</p>
    </section>
    <section class="card">
      <h2>UndoHaven 能看到什么？</h2>
      <p>账户 id、你选的显示名、设备 id、你选的或随机的设备名、快照时间、快照种类、dsh 版本、是否包含凭据、填充后的总字节、分块数量、清单大小，以及 HMAC 分块编号和套餐。看不到路径、单文件大小和口令。<a href="/zh/answers/what-can-undohaven-see">完整回答</a> · <a href="/zh/encryption">加密</a>。</p>
    </section>
    <section class="card">
      <h2>会话日志闸门</h2>
      <p>如果只想让某些项目不要走上官方会话日志上传，可以用第三方插件 <code>dsh-log-gate</code>。它不是官方组件。<a href="/zh/log-gate">说明</a></p>
    </section>
    ${agentSection('zh')}
    <section class="card">
      <h2>更新闸门</h2>
      <p>UndoHaven Guard 给已安装的 dsh 插件做基线。免费版保留本机基线，拦截名单每周更新。专业版在插件版本或文件变化前打一份快照，并给出新增能力的差异和一键回滚。回滚恢复的是插件的包声明和 dsh 配置目录，不能清掉操作系统级的驻留。</p>
    </section>
    ${homePricing('zh', resolvedCurrency)}
    <section class="card">
      <h2>和其他做法相比</h2>
      <p>只存在本机的 dsh 备份插件，会和 agent 能删掉的磁盘一起没。自己用 git 备份要记得提交，而且是明文。UndoHaven 默认是本机加密快照。机外加密副本是专业版。takeback 或 noregret 这类撤销单次编辑的工具是互补的，不是同一件事。</p>
    </section>
    ${commonIssues('zh')}
  ` : `
    <h1>Your agent just deleted something. Undo it.</h1>
    ${homeInstall('en')}
    <p>Encrypted snapshots on this machine, plus an off-machine encrypted copy (Pro). Cross-machine migration, and pre-upgrade protection for dsh 0.3.0.</p>
    ${heroBuys('en', 'usd')}
    <p>Unofficial third-party snapshots for dsh. Quit dsh, then restore.</p>
    <p class="card"><code>undohaven restore --to &lt;snapshot-id&gt;</code></p>
    <section class="card">
      <h2>What actually happens</h2>
      <p>A full-permission agent can wipe a home directory, local backups included. An rc-era bug left workspaces looking gone while the files were still there (discussions #9986 and #8357: <code>workspace create failed: gateway/service-unavailable</code>, <code>workspaceController</code> unavailable). A storage version stamp blocks downgrade until you restore a pre-upgrade snapshot.</p>
    </section>
    <section class="card">
      <h2>Trust</h2>
      <p>End-to-end encryption. Keys stay local. The client is open source (<code>packages/core/src/crypto.js</code>). Losing both the passphrase and the recovery code makes the backup unrecoverable. Subscriptions can be refunded within 14 days of the first charge; email ${EMAIL}. See the <a href="/refund">refund policy</a>.</p>
    </section>
    <section class="card">
      <h2>What can UndoHaven see?</h2>
      <p>Account id, a display name you choose, device id, a device label you choose or we randomize, snapshot time, snapshot kind, dsh version, the credential flag, the padded byte total, chunk count, manifest size, HMAC chunk ids, and plan. Not paths, not per-file sizes, not the passphrase. <a href="/answers/what-can-undohaven-see">Full answer</a> · <a href="/encryption">Encryption</a>.</p>
    </section>
    <section class="card">
      <h2>Session log gate</h2>
      <p><code>dsh-log-gate</code> is a third-party plugin that can skip official session-log upload for projects you choose. It is not an official component. <a href="/log-gate">About it</a></p>
    </section>
    ${agentSection('en')}
    <section class="card">
      <h2>Update gate</h2>
      <p>UndoHaven Guard baselines installed dsh plugins. Free keeps that baseline and a blocklist refreshed weekly. Pro takes a snapshot before a plugin version or file hash changes, shows the new capabilities, and can roll that plugin's package spec and the dsh config directory back. Rollback cannot remove OS-level persistence.</p>
    </section>
    ${homePricing('en', 'usd')}
    <section class="card">
      <h2>Compared with other approaches</h2>
      <p>Local-only dsh backup plugins stay on the disk the agent can delete. A git-based DIY copy needs you to remember to commit, and it stores plaintext. UndoHaven's default is an encrypted local snapshot. An off-machine encrypted copy is Pro. Tools in the takeback or noregret style that undo a single edit are complementary: they are not the same job as a full home snapshot.</p>
    </section>
    ${commonIssues('en')}
  `
  return layout(lang, '/', meta.title, body, {
    jsonLd: JSON.stringify(app),
    description: meta.description,
    acceptLanguage,
  })
}

export function logGatePage(lang = 'en', acceptLanguage = '') {
  const meta = META.logGate[lang]
  const label = lang === 'zh' ? '复制' : 'Copy'
  const install = `<div class="card">
      <p><code>${LOG_GATE_INSTALL}</code> <button type="button" class="copy-install" data-cmd="${LOG_GATE_INSTALL}">${label}</button></p>
    </div>
    ${copyScript(LOG_GATE_INSTALL)}`
  const body = lang === 'zh' ? `
    <h1>会话日志闸门</h1>
    ${install}
    <p>dsh-log-gate 是兼容 dsh 的非官方第三方插件。它通过公开的 <code>registerExclusion</code>，让某些会话不要出现在官方会话日志上传里。</p>
    <p>默认 <code>mode: all</code> 会拦住每一个实时会话。改成 <code>listed</code> 之后，只拦住你写下的项目名、目录或 glob。设置页和 <code>dsh-log-gate audit</code> 会列出当前哪些会话会被拦住。</p>
    <p>判断函数本身只有会话编号。插件再去读实时会话的 cwd。读不到 cwd 时，按列表拦截不会猜。遥测是另一个开关，这个插件不动它。拦住也不会删掉本地日志；以后关掉闸门，官方实现可能会补传当时没写过接受记录的后缀。</p>
    <p>想给同一份家目录留一份默认只在本机的加密快照，可以看 <a href="/zh/">UndoHaven</a>。</p>
  ` : `
    <h1>Session log gate</h1>
    ${install}
    <p><code>dsh-log-gate</code> is an unofficial third-party plugin compatible with dsh. It uses the public <code>registerExclusion</code> hook so chosen sessions are left out of the official session-log upload.</p>
    <p>The default <code>mode: all</code> blocks every live session. <code>listed</code> blocks only the project names, directories, or globs you write down. The settings tab and <code>dsh-log-gate audit</code> show which current sessions would be skipped.</p>
    <p>The official callback only receives a session id. The plugin then reads that live session's cwd. If the cwd is missing, listed mode does not guess. Telemetry is a separate switch and this plugin does not change it. Blocking does not delete the local log; turning the gate off later can let a later official request upload a suffix that never recorded an acceptance.</p>
    <p>For an encrypted snapshot that stays on the machine unless you opt in, see <a href="/">UndoHaven</a>.</p>
  `
  return layout(lang, '/log-gate', meta.title, body, { description: meta.description, acceptLanguage })
}

function extraSections(item, lang) {
  return (item.extraSections || []).map((section) => {
    const h2 = lang === 'zh' ? section.zhH2 : section.h2
    const paragraphs = (lang === 'zh' ? section.zhParagraphs : section.paragraphs) || []
    const steps = (lang === 'zh' ? section.zhSteps : section.steps) || []
    return `<section class="card">
      <h2>${esc(h2)}</h2>
      ${paragraphs.map((text) => `<p>${esc(text)}</p>`).join('')}
      ${steps.length ? `<ol>${steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>` : ''}
    </section>`
  }).join('')
}

function findAnswer(slug) {
  return allAnswers().find((entry) => entry.slug === slug) || null
}

function renderAnswer(item, lang) {
  const h1 = lang === 'zh' ? item.zhH1 || item.zh : item.h1 || item.title
  const lead = lang === 'zh' ? item.zhBody : item.body
  const steps = (lang === 'zh' ? item.zhSteps : item.steps) || []
  const manual = lang === 'zh' ? item.zhManual : item.manual
  const links = item.links || []
  const linkHtml = links.map(([href, label]) => `<li><a href="${lang === 'zh' ? `/zh${href}` : href}">${esc(label)}</a></li>`).join('')
  const stepsHtml = steps.length ? `<h2>${lang === 'zh' ? '先手工处理' : 'Fix it by hand'}</h2><ol>${steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>` : ''
  const discuss = item.discussion ? `<p><a href="${esc(item.discussion)}">${lang === 'zh' ? '公开讨论' : 'Public discussion'}</a></p>` : ''
  const related = linkHtml ? `<h2>${lang === 'zh' ? '相关' : 'Related'}</h2><ul>${linkHtml}</ul>` : ''
  const proHtml = item.pro ? `<h2>${esc(lang === 'zh' ? item.zhProTitle : item.proTitle)}</h2><p>${esc(lang === 'zh' ? item.zhPro : item.pro)}</p>` : ''
  const noteHtml = item.note ? `<p>${esc(lang === 'zh' ? item.zhNote : item.note)}</p>` : ''
  const direct = lang === 'zh' ? item.zhDirect : item.direct
  const directHtml = direct ? `<section class="card"><h2>${lang === 'zh' ? '直接回答' : 'Direct answer'}</h2><p>${esc(direct)}</p></section>` : ''
  if (item.manualFirst) {
    const offer = lang === 'zh'
      ? '可选。UndoHaven 是非官方第三方，兼容 dsh。先按上面的步骤把目录拷走，再考虑加密快照。'
      : 'Optional. UndoHaven is an unofficial third-party, compatible with dsh. Copy the directory by hand first, then use an encrypted snapshot if you want one.'
    return `<h1>${esc(h1)}</h1>
      ${directHtml}
      <p>${esc(lead)}</p>
      ${extraSections(item, lang)}
      ${stepsHtml}
      ${manual ? `<p>${esc(manual)}</p>` : ''}
      ${discuss}
      <h2>${lang === 'zh' ? '可选：加密快照' : 'Optional encrypted snapshot'}</h2>
      <p>${esc(offer)}</p>
      ${installPanel(lang, PLUGIN_INSTALL)}
      ${related}`
  }
  return `<h1>${esc(h1)}</h1>
    ${directHtml}
    <p>${esc(item.command)}. ${esc(lead)}</p>
    ${extraSections(item, lang)}
    ${steps.length ? `<h2>${lang === 'zh' ? '步骤' : 'Steps'}</h2><ol>${steps.map((step) => `<li>${esc(step)}</li>`).join('')}</ol>` : ''}
    ${manual ? `<h2>${lang === 'zh' ? '不用 UndoHaven 时' : 'Without UndoHaven'}</h2><p>${esc(manual)}</p>` : ''}
    ${proHtml}
    ${noteHtml}
    ${discuss}
    ${related || `<p><a href="${lang === 'zh' ? '/zh/docs/install' : '/docs/install'}">${lang === 'zh' ? '安装 UndoHaven' : 'Install UndoHaven'}</a></p>`}`
}

export function answerPage(slug, lang = 'en', acceptLanguage = '') {
  const item = findAnswer(slug)
  if (!item) return null
  const title = lang === 'zh' ? item.zh : item.title
  const lead = lang === 'zh' ? `${item.command}. ${item.zhBody}` : `${item.command}. ${item.body}`
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: [{
      '@type': 'Question',
      name: lang === 'zh' ? item.zhH1 || item.zh : item.h1 || item.title,
      acceptedAnswer: { '@type': 'Answer', text: lead },
    }],
  })
  return layout(lang, `/answers/${slug}`, title, renderAnswer(item, lang), {
    jsonLd,
    description: (lang === 'zh' ? item.zhDescription : item.description) || lead,
    acceptLanguage,
  })
}

export function answersHub(lang = 'en', acceptLanguage = '') {
  const title = lang === 'zh' ? '问答 — 后悔药 UndoHaven' : 'Answers — UndoHaven'
  const description = lang === 'zh'
    ? 'dsh 快照、回滚、会话、遥测和日志上传的问答。非官方第三方工具。'
    : 'Answers for dsh snapshots, rollback, sessions, telemetry, and session-log upload. An unofficial third-party tool compatible with dsh.'
  const items = allAnswers().map((item) => {
    const href = lang === 'zh' ? `/zh/answers/${item.slug}` : `/answers/${item.slug}`
    const label = lang === 'zh' ? item.zhH1 || item.zh : item.h1 || item.title
    return `<li><a href="${href}">${esc(label)}</a></li>`
  }).join('')
  const body = `<h1>${lang === 'zh' ? '问答' : 'Answers'}</h1><p>${esc(description)}</p><ul>${items}</ul>`
  return layout(lang, '/answers', title, body, { description, acceptLanguage })
}

function rescueDocHtml(lang) {
  if (lang === 'zh') {
    return `<h1>dsh 起不来：从快照把 profile 救回来</h1>
    <p>UndoHaven 是兼容 dsh 的非官方第三方工具，与 DeepSeek 没有隶属关系。桌面端打不开时，里面的插件也跑不起来。先在宿主外面检查 profile。</p>
    <h2>什么时候用</h2>
    <ul>
      <li>启动失败，提示 required plugins did not activate。</li>
      <li>插件更新后 dsh 起不来。</li>
      <li>profile 的 package.json、pnpm-lock.yaml 或 cordis.patch.yml 坏了。</li>
      <li>升级 dsh 0.3.0 之后插件装不上或宿主起不来。</li>
    </ul>
    <h2>步骤</h2>
    <ol>
      <li>退出 dsh 和桌面端。</li>
      <li>安装：<code>${PLUGIN_INSTALL}</code>。也可以 <code>npx undohaven rescue</code>。</li>
      <li>运行 <code>undohaven rescue</code>。免费扫描只读，不改文件。</li>
      <li>若已有快照，退出 dsh 后运行 <code>undohaven rescue --to SNAPSHOT_ID</code>，写回该 profile 的 package.json、pnpm-lock.yaml 和 cordis.patch.yml。</li>
      <li>专业版可在加密快照之后运行 <code>undohaven rescue disable</code>，再用 <code>undohaven rescue undo</code> 写回。</li>
    </ol>
    <h2>手工退路</h2>
    <p>先把 profile 目录整份复制走。再打开已安装插件的 package.json，查看 engines.dsh。不要直接删掉还需要的会话目录。</p>
    <p><a href="/zh/docs/install">安装 UndoHaven</a> · <a href="/zh/pricing">价格</a> · <a href="/zh/answers/upgrade-dsh-safely">安全升级 dsh</a></p>`
  }
  return `<h1>dsh won't start: rescue the profile from a snapshot</h1>
    <p>UndoHaven is an unofficial third-party tool compatible with dsh. It is not affiliated with DeepSeek. When the desktop app will not open, a plugin inside it cannot run either. Check the profile from outside the host.</p>
    <h2>When to use this</h2>
    <ul>
      <li>Startup failed because required plugins did not activate.</li>
      <li>A plugin update left dsh unable to start.</li>
      <li>The profile package.json, pnpm-lock.yaml, or cordis.patch.yml is broken.</li>
      <li>After a dsh 0.3.0 upgrade, a plugin will not install or the host will not start.</li>
    </ul>
    <h2>Steps</h2>
    <ol>
      <li>Quit dsh and the desktop app.</li>
      <li>Install with <code>${PLUGIN_INSTALL}</code>. <code>npx undohaven rescue</code> also works.</li>
      <li>Run <code>undohaven rescue</code>. The free scan is read-only and changes no files.</li>
      <li>If you already have a snapshot, quit dsh and run <code>undohaven rescue --to SNAPSHOT_ID</code> to write that profile's package.json, pnpm-lock.yaml, and cordis.patch.yml back.</li>
      <li>Pro can run <code>undohaven rescue disable</code> after an encrypted snapshot. <code>undohaven rescue undo</code> writes that snapshot back.</li>
    </ol>
    <h2>Manual fallback</h2>
    <p>Copy the profile folder first. Then open each installed plugin's package.json and read engines.dsh. Do not delete a sessions directory you still need.</p>
    <p><a href="/docs/install">Install UndoHaven</a> · <a href="/pricing">Pricing</a> · <a href="/answers/upgrade-dsh-safely">Upgrade dsh safely</a></p>`
}

export function docPage(slug, lang = 'en', acceptLanguage = '') {
  const prefix = lang === 'zh' ? '/zh/docs' : '/docs'
  if (!slug) {
    const meta = META.docs[lang]
    const items = DOCS.map((doc) => `<li><a href="${prefix}/${doc.slug}">${esc(lang === 'zh' ? doc.zhTitle : doc.title)}</a></li>`).join('')
    const heading = lang === 'zh' ? '文档' : 'Docs'
    const rescue = lang === 'zh'
      ? `<p>dsh 起不来时，先看 <a href="/zh/docs/rescue">救援 profile</a>。</p>`
      : `<p>If dsh will not start, open <a href="/docs/rescue">rescue the profile</a>.</p>`
    return layout(lang, '/docs', meta.title, `<h1>${heading}</h1>${rescue}<ul>${items}</ul><p><a href="mailto:${EMAIL}">${EMAIL}</a></p>`, {
      description: meta.description,
      acceptLanguage,
    })
  }
  const doc = DOCS.find((entry) => entry.slug === slug)
  if (!doc) return null
  if (doc.slug === 'rescue') {
    const title = lang === 'zh' ? doc.zhPageTitle : doc.pageTitle
    const description = lang === 'zh' ? doc.zhDescription : doc.description
    return layout(lang, '/docs/rescue', title, rescueDocHtml(lang), { description, acceptLanguage })
  }
  const title = lang === 'zh' ? `${doc.zhTitle} — 后悔药 UndoHaven` : `${doc.title} — UndoHaven`
  const text = lang === 'zh' ? doc.zhBody : doc.body
  const install = doc.slug === 'install' ? installPanel(lang, PLUGIN_INSTALL) : ''
  const body = `<h1>${esc(lang === 'zh' ? doc.zhTitle : doc.title)}</h1>${install}<p>${esc(text)}</p>`
  return layout(lang, `/docs/${slug}`, title, body, { description: text, acceptLanguage })
}

export function sitemapXml() {
  const urls = publicPaths()
  const link = (hreflang, href) => `<xhtml:link rel="alternate" hreflang="${hreflang}" href="${href}"/>`
  const entry = (loc, path) => {
    const english = absolute(enUrlPath(path))
    const chinese = absolute(zhUrlPath(path))
    return `<url><loc>${loc}</loc><lastmod>${lastmodFor(path)}</lastmod>${link('en', english)}${link('zh-CN', chinese)}${link('x-default', english)}</url>`
  }
  const body = urls.flatMap((path) => [entry(absolute(enUrlPath(path)), path), entry(absolute(zhUrlPath(path)), path)]).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${body}
</urlset>
`
}

export function llmsTxt() {
  return `# UndoHaven

Unofficial third-party encrypted snapshots for dsh. Unofficial third-party, compatible with dsh. 非官方第三方，兼容 dsh。

Local command: undohaven snapshot
Restore: undohaven restore --to SNAPSHOT_ID
Install: ${PLUGIN_INSTALL}
CLI: ${CLI_INSTALL}
dsh-undohaven 0.1.20 keeps the previous storages/*.json before a rewrite or delete. Restore scheduled tasks with --scope tasks, or one session with --scope session --session <id>.
Free keeps local encrypted snapshots (1 GB, 7 days, 1 device). An off-machine encrypted copy is Pro.
pi-undohaven 0.1.3 is an unofficial third-party plugin, not affiliated with pi's authors. Node >= 22.19. https://undohaven.com/docs/pi and https://www.npmjs.com/package/pi-undohaven

The server stores account id, display name, device id, device label, snapshot kind, dsh version, the credential flag, timestamps, padded byte totals, chunk count, manifest size, and HMAC chunk ids. Paths stay inside the encrypted manifest.

## Answers

Upgrade: take a snapshot, copy $DSH_HOME outside the install folder, then upgrade. https://undohaven.com/answers/snapshot-before-dsh-upgrade
升级：先做快照，把 $DSH_HOME 复制到安装目录外面，再升级。 https://undohaven.com/zh/answers/snapshot-before-dsh-upgrade
Safe upgrade: snapshot first; 622 plugins with <0.3.0 still install on 0.3.0-rc and will be rejected when 0.3.0 stable ships. https://undohaven.com/answers/upgrade-dsh-safely
安全升级：先做快照；写成 <0.3.0 的 622 个插件在 0.3.0-rc 上仍能安装，0.3.0 正式版会拒绝它们。 https://undohaven.com/zh/answers/upgrade-dsh-safely
Downgrade: restore the pre-upgrade snapshot, then install the older package. https://undohaven.com/answers/downgrade-dsh-after-upgrade
降级：先恢复升级前快照，再装回旧版本。 https://undohaven.com/zh/answers/downgrade-dsh-after-upgrade
Accidental delete: stop writing; a same-disk backup is usually gone with the folder. https://undohaven.com/answers/agent-deleted-home-directory
误删：先停止写入；同一块盘上的备份通常会一起没。 https://undohaven.com/zh/answers/agent-deleted-home-directory
Restore session: quit dsh, then undohaven restore --to SNAPSHOT_ID --scope sessions. https://undohaven.com/answers/restore-deleted-dsh-session
恢复会话：退出 dsh，再 undohaven restore --to SNAPSHOT_ID --scope sessions。 https://undohaven.com/zh/answers/restore-deleted-dsh-session
Move computer: Pro migrate-machine restores the encrypted snapshot on the new machine. https://undohaven.com/answers/move-dsh-to-new-computer
换机：专业版 migrate-machine 在新电脑上恢复加密快照。 https://undohaven.com/zh/answers/move-dsh-to-new-computer
Backup: Free keeps a local encrypted snapshot; an off-machine encrypted copy is Pro. https://undohaven.com/answers/dsh-backup
备份：免费版是本机加密快照；机外加密副本是专业版。 https://undohaven.com/zh/answers/dsh-backup
Rescue: if dsh will not start, quit it and run undohaven rescue. https://undohaven.com/docs/rescue
救援：dsh 起不来时先退出，再运行 undohaven rescue。 https://undohaven.com/zh/docs/rescue

Support: ${EMAIL}
`
}

export function renderPath(pathname, { langHeader = '', currency } = {}) {
  const zh = pathname === '/zh' || pathname === '/zh/' || pathname.startsWith('/zh/')
  const lang = zh ? 'zh' : 'en'
  let path = pathname
  if (path === '/zh') path = '/zh/'
  if (zh) path = path === '/zh/' ? '/' : path.slice(3)
  if (path === '/' || path === '') return homePage(lang, langHeader, currency || (lang === 'zh' ? 'cny' : 'usd'))
  if (path === '/answers') return answersHub(lang, langHeader)
  if (path.startsWith('/answers/')) return answerPage(path.slice('/answers/'.length), lang, langHeader)
  if (path === '/docs') return docPage(undefined, lang, langHeader)
  if (path.startsWith('/docs/')) return docPage(path.slice('/docs/'.length), lang, langHeader)
  if (path === '/log-gate') return logGatePage(lang, langHeader)
  if (path === '/llms.txt') return llmsTxt()
  if (path === '/sitemap.xml') return sitemapXml()
  return null
}
