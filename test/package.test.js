import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

test('loads localized resources and both tools from the actual npm tarball', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'session reader 打包-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const npm = process.env.npm_execpath || (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js') : undefined)
  const options = { encoding: 'utf8', timeout: 30000 }
  const args = ['pack', '--json', '--ignore-scripts', '--pack-destination', dir]
  const [pack] = JSON.parse(execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, options))
  execFileSync('tar', ['-xzf', join(dir, pack.filename), '-C', dir], options)
  const root = join(dir, 'package')
  const manifest = join(root, 'package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  assert.equal(pkg.name, '@kaczev/dsh-session-reader')
  const resolve = createRequire(manifest).resolve
  const icon = readFileSync(resolve(`${pkg.name}/icon`))
  assert.equal(icon.toString('ascii', 8, 12), 'WEBP')
  assert.ok(icon.length <= 256 * 1024)
  assert.deepEqual(icon, readFileSync(new URL('../icon.webp', import.meta.url)))
  for (const [lang, title] of [['zh', '会话阅读器'], ['en', 'Session reader']]) {
    const { meta } = JSON.parse(readFileSync(resolve(`${pkg.name}/locale/${lang}.json`), 'utf8'))
    assert.equal(meta.title, title)
    assert.ok(meta.description.trim())
  }
  assert.ok(readFileSync(join(root, pkg.dsh.bundle.patch), 'utf8').includes(pkg.name))
  const { apply } = await import(pathToFileURL(resolve(pkg.name)))
  const tools = {}
  const exec = { signal: new AbortController().signal, agent: { id: 'here' } }
  apply({
    effect(start) { start() }, systemPrompt: { section() {} },
    tools: { register(tool) { tools[tool.name] = tool } },
    sessionQuery: {
      async listSessions() { return ['here', 'there'].map(id => ({ header: { id, createdAt: 100, cwd: `/${id}` } })) },
      async searchSessions() { return { items: [] } },
      async readTitleSnapshots() { return [{ status: 'rejected' }] },
      async observeSession(id) {
        const data = { source: { kind: 'user' }, content: [{ type: 'text', text: `${id}：原文` + '字'.repeat(5000) }] }
        return { events: [{ seq: 0, time: 10, type: 'user/message', surfaceOp: 'append', data }], [Symbol.dispose]() {} }
      },
    },
  })
  async function run(name, args) {
    const tool = tools[name]
    const value = await tool.execute(args, exec)
    return tool.output.render(args, value)[0].text
  }
  assert.match(await run('read_session', {}), /here · overview[\s\S]*pass seq\./)
  assert.match(await run('find_sessions', { query: '原文' }), /there · .*\/there\n#0 user: there：原文/)
  assert.match(await run('read_session', { session_id: 'there', seq: 0 }), /there · inspect/)
})
