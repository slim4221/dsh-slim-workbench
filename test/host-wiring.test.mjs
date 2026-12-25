/**
 * Wiring tests for the Host half.
 *
 * `apply()` is the only place that can silently stop working: a route path typo, a tool
 * that never registers, or a gate that stops refusing. None of that throws at load time —
 * the panel just loses a button. This mounts the real plugin on a stub context and drives
 * the routes over fake requests, with `DSH_HOME` pointed at a scratch directory.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = mkdtempSync(path.join(os.tmpdir(), 'swb-home-'))
process.env.DSH_HOME = home
const { apply } = await import('../index.js')

const tools = new Map()
const routes = new Map()
const disposers = []

/** The stub the Host context hands to `ctx.inject(['webServer'], …)`. */
const host = {
  effect: (run) => {
    const disposer = run()
    if (typeof disposer === 'function') disposers.push(disposer)
  },
  webServer: {
    register: (spec) => {
      routes.set(spec.path, spec)
      return () => {}
    },
  },
}

apply({
  effect: host.effect,
  inject: (_names, callback) => { callback(host) },
  get: (name) => (name === 'workingDirectory' ? { defaultDirectory: home } : undefined),
  tools: {
    register: (tool) => {
      tools.set(tool.name, tool)
      return () => {}
    },
  },
}, {})

/**
 * Drive one registered route.
 * @param {string} route the exact path.
 * @param {{ method?: string, query?: string, headers?: Record<string, string>, body?: string }} [options] request details.
 * @returns {Promise<{ status: number, payload: any }>} what the browser would receive.
 */
async function call(route, options = {}) {
  const spec = routes.get(route)
  assert.ok(spec !== undefined, `route ${route} is registered`)
  const chunks = options.body === undefined ? [] : [Buffer.from(options.body, 'utf8')]
  const request = {
    method: options.method ?? 'GET',
    url: `${route}${options.query ?? ''}`,
    headers: { host: '127.0.0.1:52939', ...options.headers },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
    resume() {},
  }
  const response = {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name] = value },
    end(payload) { if (payload !== undefined) this.body += payload },
  }
  await spec.handler(request, response)
  let payload = response.body
  try { payload = JSON.parse(response.body) } catch { /* a plain body stays text */ }
  return { status: response.statusCode, payload }
}

test.after(() => rmSync(home, { recursive: true, force: true }))

test('both tools register', () => {
  assert.deepEqual([...tools.keys()].sort(), ['node_version', 'workbench_status'])
  assert.equal(tools.get('node_version').name, 'node_version')
})

test('every route the browser calls is registered', () => {
  const expected = [
    'state', 'releases', 'use', 'install', 'uninstall',
    'launch/state', 'launch/save', 'launch/remove', 'launch/start', 'launch/stop',
    'launch/inspect', 'launch/refresh-all', 'launch/batch-enabled', 'launch/reorder', 'launch/log',
  ].map((suffix) => `/slim-workbench/${suffix}`)
  assert.deepEqual([...routes.keys()].sort(), expected.sort())
})

test('the gate refuses a request that did not come from this host', async () => {
  const refused = await call('/slim-workbench/launch/state', { headers: { host: 'evil.example' } })
  assert.equal(refused.status, 403)
  const crossed = await call('/slim-workbench/launch/state', { headers: { origin: 'http://evil.example' } })
  assert.equal(crossed.status, 403)
  const allowed = await call('/slim-workbench/launch/state')
  assert.equal(allowed.status, 200)
})

test('a fresh profile lists no entries', async () => {
  const state = await call('/slim-workbench/launch/state')
  assert.deepEqual(state.payload.entries, [])
  assert.equal(state.payload.dataFile, path.join(home, 'slim-workbench', 'launchers.json'))
  // The log route answers "nothing ran" instead of failing.
  assert.equal((await call('/slim-workbench/launch/log')).payload.code, 'invalid-id')
  assert.equal((await call('/slim-workbench/launch/log', { query: '?id=nope' })).payload.code, 'no-run')
})

test('a body that is not JSON, or too large, never reaches the handler', async () => {
  const wrongType = await call('/slim-workbench/launch/save', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' })
  assert.equal(wrongType.status, 415)
  const tooLarge = await call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x'.repeat(9000) }),
  })
  assert.equal(tooLarge.status, 413)
  const wrongMethod = await call('/slim-workbench/launch/save')
  assert.equal(wrongMethod.status, 405)
})

test('the Node state says when it was read', async () => {
  const before = Date.now()
  const state = await call('/slim-workbench/state')
  assert.equal(state.status, 200)
  assert.equal(typeof state.payload.readAt, 'number', 'the payload carries the read time')
  assert.ok(state.payload.readAt >= before, 'and it is this read, not an older one')
  assert.ok(state.payload.readAt <= Date.now() + 5)
})

test('a successful read is remembered in the data file', async () => {
  const state = await call('/slim-workbench/state')
  assert.equal(state.status, 200)
  // The cache write is fire-and-forget so it cannot delay the reply: give it a tick.
  await new Promise((resolve) => setTimeout(resolve, 60))
  const file = path.join(home, 'slim-workbench', 'launchers.json')
  assert.ok(existsSync(file), 'one file holds the entries and the remembered read')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(typeof stored.nodeCache?.readAt, 'number')
  assert.ok(Array.isArray(stored.nodeCache?.versions))
  assert.deepEqual(stored.entries, [], 'the cache does not invent entries')

  // Opening the panel again must not rewrite the file: the read time is not a reason to
  // touch the user's data, so an unchanged list leaves the stored stamp alone.
  const before = stored.nodeCache.readAt
  await call('/slim-workbench/state')
  await new Promise((resolve) => setTimeout(resolve, 60))
  const again = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(again.nodeCache.readAt, before, 'an identical read is not rewritten')
})

test('a saved entry comes back with its command and snapshot', async () => {
  const project = path.join(home, 'demo')
  mkdirSync(project, { recursive: true })
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'demo', scripts: { dev: 'vite' } }), 'utf8')

  const saved = await call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'demo-web',
      projectPath: project,
      stack: 'frontend',
      kind: 'script',
      pm: 'pnpm',
      script: 'dev',
      port: 5173,
      priority: 2,
    }),
  })
  assert.equal(saved.payload.ok, true)
  const [entry] = saved.payload.state.entries
  assert.equal(entry.name, 'demo-web')
  assert.equal(entry.command, 'pnpm dev')
  assert.equal(entry.status, 'stopped')
  assert.equal(entry.port, 5173)
  assert.equal(entry.priority, 2)
  assert.ok(entry.inspectedAt !== null, 'saving stamps the project snapshot')

  // The entry write must carry the section it does not own.
  const stored = JSON.parse(readFileSync(path.join(home, 'slim-workbench', 'launchers.json'), 'utf8'))
  assert.equal(typeof stored.nodeCache?.readAt, 'number', 'saving an entry keeps the remembered read')

  // One Refresh above the list re-reads every project, in one request.
  const refreshed = await call('/slim-workbench/launch/refresh-all', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(refreshed.payload.ok, true)
  assert.equal(refreshed.payload.state.entries.length, 1)
  assert.ok(refreshed.payload.state.entries[0].inspectedAt !== null)
  assert.deepEqual(refreshed.payload.missing, [], 'nothing is missing yet')

  // The panel no longer sends a priority: editing must keep the stored one, not reset it.
  const edited = await call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: entry.id,
      name: 'demo-web-renamed',
      projectPath: project,
      stack: 'frontend',
      kind: 'script',
      pm: 'pnpm',
      script: 'dev',
      port: 5173,
    }),
  })
  assert.equal(edited.payload.ok, true)
  assert.equal(edited.payload.state.entries[0].name, 'demo-web-renamed')
  assert.equal(edited.payload.state.entries[0].priority, 2, 'an omitted priority keeps what the entry stores')

  // 0 is a real value, not a falsy one to be replaced by the default.
  const zeroed = await call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: entry.id,
      name: 'demo-web-renamed',
      projectPath: project,
      stack: 'frontend',
      kind: 'script',
      pm: 'pnpm',
      script: 'dev',
      port: 5173,
      priority: 0,
    }),
  })
  assert.equal(zeroed.payload.state.entries[0].priority, 0)

  // The refusals a user can actually hit.
  const noName = await call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectPath: project, kind: 'custom', customCommand: 'npm run dev' }),
  })
  assert.equal(noName.payload.code, 'invalid-name')

  // Starting an entry that does not exist is refused, not attempted.
  const unknown = await call('/slim-workbench/launch/start', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'no-such-entry' }),
  })
  assert.equal(unknown.payload.code, 'unknown-entry')

  // Batch participation is a flag write, and it sticks.
  const toggled = await call('/slim-workbench/launch/batch-enabled', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: entry.id, batchEnabled: false }),
  })
  assert.equal(toggled.payload.state.entries[0].batchEnabled, false)

  // A project that was moved or deleted is reported by name, before anything else.
  rmSync(project, { recursive: true, force: true })
  const afterDelete = await call('/slim-workbench/launch/refresh-all', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(afterDelete.payload.ok, true)
  assert.equal(afterDelete.payload.missing.length, 1)
  assert.equal(afterDelete.payload.missing[0].name, 'demo-web-renamed')
  assert.equal(afterDelete.payload.missing[0].projectPath, project)

  // Removing it leaves an empty list again.
  const removed = await call('/slim-workbench/launch/remove', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: entry.id }),
  })
  assert.deepEqual(removed.payload.state.entries, [])
})

test('the status tool reports what the panel shows', async () => {
  const report = await tools.get('workbench_status').execute({})
  assert.match(report.summary, /Slim workbench/)
  assert.match(report.summary, /No launcher is configured yet/)
  await assert.rejects(
    () => tools.get('workbench_status').execute({ id: 'missing' }),
    /no launcher has the id missing/,
  )
})

test('the same folder may be added twice, for two scripts of one repo', async () => {
  const project = path.join(home, 'mono')
  mkdirSync(project, { recursive: true })
  writeFileSync(path.join(project, 'package.json'), JSON.stringify({
    name: 'mono',
    scripts: { web: 'vite --config web', admin: 'vite --config admin' },
  }), 'utf8')
  const save = async (name, script) => call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, projectPath: project, stack: 'frontend', kind: 'script', pm: 'pnpm', script }),
  })
  const web = await save('mono-web', 'web')
  const admin = await save('mono-admin', 'admin')
  assert.equal(web.payload.ok, true)
  assert.equal(admin.payload.ok, true)
  const names = admin.payload.state.entries.map((entry) => entry.name).sort()
  assert.deepEqual(names, ['mono-admin', 'mono-web'], 'one directory, two entries')
  const commands = admin.payload.state.entries.map((entry) => entry.command).sort()
  assert.deepEqual(commands, ['pnpm admin', 'pnpm web'], 'each entry keeps its own script')
})

test('reordering moves the named rows and keeps the rest in their slots', async () => {
  // The mono test above left two frontend rows; a backend row added after them shares the
  // same entries list, so a frontend drag must not carry it along.
  const api = path.join(home, 'api')
  mkdirSync(api, { recursive: true })
  const added = await call('/slim-workbench/launch/save', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'api',
      projectPath: api,
      stack: 'backend',
      kind: 'custom',
      customCommand: 'mvn spring-boot:run',
    }),
  })
  assert.equal(added.payload.ok, true)
  const post = (ids) => call('/slim-workbench/launch/reorder', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
  const names = (state) => state.entries.map((entry) => entry.name)
  assert.deepEqual(names(added.payload.state), ['mono-web', 'mono-admin', 'api'], 'rows are stored in the order they were added')

  // Dragging the second frontend row above the first: the ids are that pane's rows only.
  const frontend = added.payload.state.entries
    .filter((entry) => entry.stack === 'frontend')
    .map((entry) => entry.id)
  const moved = await post([frontend[1], frontend[0]])
  assert.equal(moved.payload.ok, true)
  assert.deepEqual(names(moved.payload.state), ['mono-admin', 'mono-web', 'api'], 'the dragged rows swap; the backend row keeps its slot')

  // The file itself holds the new order: a restart, or the next read, sees the same list.
  const stored = JSON.parse(readFileSync(path.join(home, 'slim-workbench', 'launchers.json'), 'utf8'))
  assert.deepEqual(stored.entries.map((entry) => entry.name), ['mono-admin', 'mono-web', 'api'])

  // Refusals: an unknown id, a repeat, an empty list, and a body that is not a list.
  assert.equal((await post(['nope'])).payload.code, 'unknown-entry')
  assert.equal((await post([frontend[0], frontend[0]])).payload.code, 'duplicate-id')
  assert.equal((await post([])).payload.code, 'invalid-ids')
  const notList = await call('/slim-workbench/launch/reorder', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: 'mono-web' }),
  })
  assert.equal(notList.payload.code, 'invalid-ids')

  // A refused reorder writes nothing: the stored list is the one the last good move left.
  const afterRefusals = JSON.parse(readFileSync(path.join(home, 'slim-workbench', 'launchers.json'), 'utf8'))
  assert.deepEqual(afterRefusals.entries.map((entry) => entry.name), ['mono-admin', 'mono-web', 'api'])
})

test('a corrupt data file is treated as empty, not as a crash', async () => {
  const file = path.join(home, 'slim-workbench', 'launchers.json')
  writeFileSync(file, '{ this is not json', 'utf8')
  const launch = await call('/slim-workbench/launch/state')
  assert.equal(launch.status, 200)
  assert.deepEqual(launch.payload.entries, [])
  const node = await call('/slim-workbench/state')
  assert.equal(node.status, 200)
  assert.equal(typeof node.payload.readAt, 'number', 'the live read still answers')
})

test('unmounting disposes every registration', () => {
  assert.ok(disposers.length > 0)
  for (const dispose of disposers) dispose()
})
