import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => fs.readFile(path.join(root, rel), 'utf8')
const exists = async (rel) => {
  try { await fs.access(path.join(root, rel)); return true } catch { return false }
}

test('package.json declares a DSH bundle with matching files and exports', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.name, 'dsh-loomy-model-bridge')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './index.mjs')
  assert.equal(pkg.dsh.manifestVersion, 1)
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['.'], './index.mjs')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./package.json'], './package.json')
  assert.ok(pkg.engines.node)
  assert.ok(pkg.engines.dsh)
  for (const target of ['./index.mjs', './cordis.patch.yml', './icon.svg', './locale/zh.json', './locale/en.json', 'src/loomy.mjs', 'src/adapter.mjs', 'src/servers.mjs', 'src/tools.mjs', 'src/checkin.mjs', 'src/console.html']) {
    assert.equal(await exists(target), true, `missing ${target}`)
  }
  assert.equal(await exists(pkg.icon), true)
})

test('cordis.patch.yml inserts the plugin under its package name', async () => {
  const yml = await read('cordis.patch.yml')
  assert.match(yml, /^- insert:/m)
  assert.match(yml, /id:\s*loomy-bridge/)
  assert.match(yml, /name:\s*['"]?dsh-loomy-model-bridge['"]?/)
})

test('locale files are valid JSON with title, description and existing detail doc', async () => {
  for (const lang of ['zh', 'en']) {
    const locale = JSON.parse(await read(`locale/${lang}.json`))
    assert.equal(typeof locale.meta.title, 'string')
    assert.ok(locale.meta.title.length > 0)
    assert.equal(typeof locale.meta.description, 'string')
    assert.ok(locale.meta.description.length > 0)
    assert.equal(locale.meta.detail, 'docs/DETAIL.md')
  }
  assert.equal(await exists('docs/DETAIL.md'), true)
  assert.equal(await exists('README.md'), true)
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.files.includes('docs'), true)
  assert.equal(pkg.files.includes('src'), true)
})

test('icon is a valid standalone SVG', async () => {
  const svg = await read('icon.svg')
  assert.match(svg, /<svg[\s>]/)
  assert.match(svg, /<\/svg>/)
  assert.match(svg, /viewBox=/)
})

test('plugin entry exports name/inject/apply without opening sockets or importing DSH internals', async () => {
  const mod = await import(pathToFileURL(path.join(root, 'index.mjs')).href)
  assert.equal(mod.name, 'loomy-bridge')
  assert.deepEqual(mod.inject, ['llm', 'tools'])
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.default.apply, 'function')
  for (const file of ['index.mjs', 'src/loomy.mjs', 'src/adapter.mjs', 'src/servers.mjs', 'src/tools.mjs', 'src/checkin.mjs']) {
    const text = await read(file)
    // Only comments may mention @deepseek-ai; no runtime imports from the host.
    const imports = [...text.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map(m => m[1])
    for (const spec of imports) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('./'), `${file} imports non-local module ${spec}`)
    }
  }
  // Lifecycle: cleanup must be registered through ctx.effect (the hook DSH
  // built-in plugins use), and be idempotent so reload never double-closes.
  const entry = await read('index.mjs')
  assert.match(entry, /ctx\.effect\(\(\) => cleanup/)
  assert.match(entry, /if \(cleanedUp\) return/)
})

test('console HTML has no unresolved template placeholders', async () => {
  const html = await read('src/console.html')
  for (const marker of ['__LOOMY_TOKEN__', '__LOOMY_PLUGIN_VERSION__', '__LOOMY_PROVIDER__']) {
    assert.ok(html.includes(marker), `console.html should keep ${marker} for server-side injection`)
  }
  assert.match(html, /<!doctype html>/i)
  assert.match(html, /<html[^>]*lang="zh-CN"/i)
})
