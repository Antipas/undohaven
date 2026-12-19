import test from 'node:test'
import assert from 'node:assert/strict'
import {
  homePage,
  answerPage,
  docPage,
  logGatePage,
  llmsTxt,
  sitemapXml,
  renderPath,
} from '../src/render.js'

const LOCKED = {
  '/': {
    title: 'UndoHaven — encrypted snapshots and rollback for dsh',
    description: 'Unofficial encrypted snapshots, rollback, and machine move for dsh. The default snapshot stays on this machine. A third-party tool, compatible with dsh.',
    h1: 'Your agent just deleted something. Undo it.',
  },
  '/answers/workspace-controller-unavailable': {
    title: 'workspaceController unavailable after rc.2 — UndoHaven',
    description: 'After 0.2.2-rc.2, discussion #13083 records workspace create failed because workspaceController is unavailable. Copy the home first. An empty sidebar does not prove the session files are gone.',
    h1: 'New session fails: workspaceController is unavailable',
  },
  '/answers/snapshot-before-dsh-upgrade': {
    title: 'Snapshot before you upgrade dsh — UndoHaven',
    description: 'Two reports from 2026-11-17: an in-place update from 0.2.2-rc.2 to 0.2.2-rc.3 removed plugins and sessions, and an old workspace would not open. Take a snapshot and a plugin-state snapshot first. Unofficial third-party, compatible with dsh.',
    h1: 'Snapshot before you upgrade dsh',
  },
}

function titleOf(html) {
  return html.match(/<title>(.*?)<\/title>/)[1]
}
function descriptionOf(html) {
  return html.match(/<meta name="description" content="(.*?)">/)[1]
}
function h1Of(html) {
  return html.match(/<h1>(.*?)<\/h1>/)[1]
}

test('locked pages keep title, meta description, and H1', () => {
  for (const [path, locked] of Object.entries(LOCKED)) {
    const html = renderPath(path)
    assert.equal(titleOf(html), locked.title)
    assert.equal(descriptionOf(html), locked.description)
    assert.equal(h1Of(html), locked.h1)
  }
})

test('nav links Answers and homepage lists common issues', () => {
  const home = homePage('en')
  assert.match(home, /href="\/answers">Answers</)
  assert.match(home, /Common issues/)
  assert.match(home, /href="\/docs\/rescue"/)
  assert.match(home, /dsh plugin --profile web add dsh-undohaven/)
  assert.match(home, /npx undohaven init/)
  assert.match(home, /off-machine encrypted copy \(Pro\)/)
  assert.doesNotMatch(home, /FAQPage/)
  const zh = homePage('zh')
  assert.match(zh, /href="\/zh\/answers">问答</)
  assert.match(zh, /常见故障/)
  assert.match(zh, /¥15 \/ 月/)
  assert.match(zh, /¥128 \/ 年/)
  assert.doesNotMatch(zh, /Your agent just deleted something\. Undo it\./)
  assert.doesNotMatch(zh, /FAQPage/)
})

test('0.3.0 answer coverage stays factual', () => {
  const upgrade = answerPage('snapshot-before-dsh-upgrade', 'en')
  assert.match(upgrade, /Discussion #15923/)
  assert.match(upgrade, /0\.3\.0-rc\.3/)
  assert.match(upgrade, /does not promise recovery/)
  const plugins = answerPage('upgrade-dsh-safely', 'en')
  assert.match(plugins, /Discussion #15901/)
  assert.match(plugins, /622/)
  assert.match(plugins, /undohaven doctor/)
  assert.match(plugins, /&gt;=0\.2\.1-rc\.5 &lt;0\.4\.0/)
  const wiped = answerPage('agent-deleted-home-directory', 'zh')
  assert.match(wiped, /讨论 #15649/)
  assert.match(wiped, /机外加密副本/)
})

test('rescue, install, log-gate, llms, and sitemap', () => {
  const rescue = docPage('rescue', 'en')
  assert.equal(titleOf(rescue), "dsh won't start? Rescue the profile — UndoHaven")
  assert.equal(h1Of(rescue), "dsh won't start: rescue the profile from a snapshot")
  const zhRescue = docPage('rescue', 'zh')
  assert.match(zhRescue, /dsh 起不来/)
  const docs = docPage(undefined, 'en')
  assert.match(docs, /href="\/docs\/rescue"/)
  const install = docPage('install', 'en')
  assert.match(install, /dsh-undohaven 0\.1\.20/)
  const gate = logGatePage('en')
  assert.match(gate, /dsh plugin --profile web add dsh-log-gate/)
  assert.doesNotMatch(gate, /npx undohaven init/)
  const llms = llmsTxt()
  assert.match(llms, /dsh-undohaven 0\.1\.20/)
  assert.match(llms, /https:\/\/undohaven.com\/docs\/rescue/)
  const sitemap = sitemapXml()
  assert.match(sitemap, /<loc>https:\/\/undohaven.com\/docs\/rescue<\/loc><lastmod>2026-12-19<\/lastmod>/)
  assert.match(sitemap, /<loc>https:\/\/undohaven.com\/pricing<\/loc><lastmod>2026-12-03<\/lastmod>/)
})

test('public copy avoids prohibited payment words and free cloud backup', () => {
  const pages = [
    homePage('en'), homePage('zh'), logGatePage('en'), logGatePage('zh'),
    docPage('rescue', 'en'), docPage('rescue', 'zh'), llmsTxt(),
    answerPage('snapshot-before-dsh-upgrade', 'zh'),
  ].join('\n')
  for (const word of ['支付宝', '微信支付', 'Alipay', 'WeChat Pay', '微信', 'free cloud backup']) {
    assert.equal(pages.includes(word), false, word)
  }
})
