/**
 * Stop really stops: a package manager's shim chain must not survive its shell.
 *
 * This is the shape that broke in the field: `npm`/`pnpm run dev` reaches the server through
 * several `cmd` shims, and those exist long before a job object can be assigned, so a kill
 * that trusts the job leaves them running while reporting success.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const windows = process.platform === 'win32'
const home = mkdtempSync(join(tmpdir(), 'swb-stop-'))
process.env.DSH_HOME = home
mkdirSync(join(home, 'slim-workbench'), { recursive: true })

const {
  disposeKeeper, readLauncherState, saveEntry, startEntry, stopEntry,
} = await import('../launcher.js')
const context = { defaultProjectPath: home }

/**
 * Every pid under one root, by parent links.
 * @param {number} root the pid to start from.
 * @returns {Array<number>} the tree, root first.
 */
function treeOf(root) {
  const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress'],
  { encoding: 'utf8', windowsHide: true })
  const rows = JSON.parse(raw)
  const children = new Map()
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    const parent = Number(row.ParentProcessId)
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(Number(row.ProcessId))
  }
  const out = [root]
  for (let index = 0; index < out.length; index += 1) {
    for (const child of children.get(out[index]) ?? []) out.push(child)
  }
  return out
}

/**
 * Whether a pid answers.
 * @param {number} pid the id.
 * @returns {boolean} true when alive.
 */
function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

test.after(() => {
  void disposeKeeper()
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    // A locked temp folder is not a test failure.
  }
})

test('a package manager shim chain dies with its shell', { skip: !windows, timeout: 90000 }, async () => {
  const project = join(home, 'chain')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'package.json'), JSON.stringify({
    name: 'chain',
    scripts: { dev: 'node -e "setInterval(() => {}, 1000)"' },
  }), 'utf8')

  const saved = await saveEntry({
    name: 'chain',
    projectPath: project,
    stack: 'frontend',
    kind: 'script',
    pm: 'npm',
    script: 'dev',
    port: null,
  }, context)
  assert.equal(saved.ok, true)
  const id = saved.state.entries[0].id

  const started = await startEntry({ id }, context)
  assert.equal(started.ok, true)
  // Let the shims fan out: that is what makes them older than the job.
  await new Promise((resolve) => { setTimeout(resolve, 2500) })

  const recorded = JSON.parse(readFileSync(join(home, 'slim-workbench', 'launchers.json'), 'utf8')).runs[0]
  assert.equal(typeof recorded.pid, 'number', 'the run was recorded')
  const family = treeOf(recorded.pid)
  assert.ok(family.length >= 3, `the tree has shims (found ${family.length})`)

  const stopped = await stopEntry({ id }, context)
  assert.equal(stopped.ok, true, `stop reported a problem: ${stopped.message ?? ''}`)

  const deadline = Date.now() + 6000
  let survivors = family.filter(alive)
  while (survivors.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => { setTimeout(resolve, 150) })
    survivors = family.filter(alive)
  }
  assert.deepEqual(survivors, [], 'every process in the tree is gone')
  const after = await readLauncherState(context)
  assert.equal(after.entries[0].status, 'stopped')
})
