/**
 * Closing the host must close the run, not just the shell it started.
 *
 * Where this broke in the field: the job object is created after the shell is spawned, and
 * by then the shell has already started the package manager and the server. Those children
 * are older than the job, so they never join it by inheritance; the keeper must name them
 * explicitly — deepest first, because Windows refuses to add a process to a job once one
 * of its ancestors is already in it. Done the other way round, closing DSH kills the job's
 * members (the shell) and the dev servers and Spring Boot JVMs keep holding their ports.
 * No explicit stop is called here, because a closed window does not call one either.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const windows = process.platform === 'win32'
const home = mkdtempSync(join(tmpdir(), 'swb-exit-'))
process.env.DSH_HOME = home
mkdirSync(join(home, 'slim-workbench'), { recursive: true })

const { disposeKeeper, saveEntry, startEntry } = await import('../launcher.js')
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

test('the whole tree dies with the keeper, without a stop', { skip: !windows, timeout: 90000 }, async () => {
  let family = []
  try {
    const project = join(home, 'chain')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'package.json'), JSON.stringify({
      name: 'chain',
      scripts: { dev: 'node spawner.mjs' },
    }), 'utf8')
    // The spawner forks one more process of its own, the way a dev server forks a worker.
    writeFileSync(join(project, 'spawner.mjs'), [
      "import { spawn } from 'node:child_process'",
      "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })",
      'setInterval(() => {}, 1000)',
    ].join('\n'), 'utf8')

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
    family = treeOf(recorded.pid)
    assert.ok(family.length >= 3, `the tree has shims and a server (found ${family.length})`)

    // What a closed DSH leaves behind: no stop, no terminate; the keeper's stdin simply ends.
    await disposeKeeper()
    const deadline = Date.now() + 8000
    let survivors = family.filter(alive)
    while (survivors.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 150) })
      survivors = family.filter(alive)
    }
    assert.deepEqual(survivors, [], 'every process in the tree dies with the keeper')
  } finally {
    // A failed assertion must not leave the tree behind, or hold the test file open
    // through the pipes of the processes it spawned.
    await disposeKeeper()
    for (const pid of family) {
      if (!alive(pid)) continue
      try {
        execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch {
        // Already gone.
      }
    }
    await new Promise((resolve) => { setTimeout(resolve, 300) })
  }
})
