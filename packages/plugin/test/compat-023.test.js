import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { pinsBelow023 } from '../../core/src/doctor-compat.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const retired = /registerToolExecutor|ToolExecutor|toolExecutors|@deepseek-ai\/dsh-client-ui-slots|querySelector\([^)]*slot|\[data-slot/

test('dsh-undohaven does not use the pre-0.2.3 tool executor or slot DOM selectors', async () => {
  const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal(pinsBelow023(pkg.engines.dsh), false)
  assert.equal(pkg.engines.dsh, '>=0.2.1-rc.5 <0.3.0')
  const names = await readdir(root)
  const hits = []
  for (const name of names) {
    if (!name.endsWith('.js')) continue
    const text = await readFile(join(root, name), 'utf8')
    if (retired.test(text)) hits.push(name)
  }
  assert.deepEqual(hits, [])
  assert.equal(pinsBelow023('0.2.2-rc.5'), true)
  assert.equal(pinsBelow023('0.2.2-alpha.2'), true)
})
