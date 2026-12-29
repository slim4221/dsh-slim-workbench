/**
 * The launcher: project entries the Workbench starts, watches, and stops.
 *
 * Entries live in this plugin's own JSON file under `$DSH_HOME/slim-workbench/`,
 * so the profile's patch file stays the user's. Runs live in this process: a
 * child is spawned with the shell (a command is user-authored text, so shell
 * interpretation is intended), its output is kept in a bounded ring buffer, and
 * stopping kills the whole tree, because `npm run dev` leaves grandchildren.
 *
 * Read-only on the project: this module reads `package.json`, lockfiles,
 * `.nvmrc`, and `git status`, and never writes inside a project directory,
 * never installs dependencies, and never runs a git command that mutates.
 *
 * Only `node:` builtins are imported: a bundle installed from a local directory
 * resolves bare imports from its own directory, where no Harness package exists.
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { JobKeeper } from './jail.js'

/** The session's job keeper: one PowerShell process, one job per run. */
const keeper = new JobKeeper()

/**
 * On-disk file version, so a later layout change can migrate instead of guess.
 * 3 added the `nodeCache` section beside `entries`; 4 added `runs`, the records that let a
 * restarted host recognise the processes it started before it died.
 */
const FILE_VERSION = 4

/** Output kept per run, in bytes. */
const LOG_LIMIT = 64 * 1024

/** The one output line returned inline with the state, for a run's row. */
const TAIL_LINES = 1

/** How many output lines the log view returns, and the ceiling a request may ask for. */
const LOG_VIEW_LINES = 200
const LOG_VIEW_LINES_MAX = 1000

/** Entry field limits. */
const NAME_LIMIT = 60
const CUSTOM_LIMIT = 500
const SCRIPT_LIMIT = 64
const PROFILE_LIMIT = 64

/** The package managers an entry may pick, and how a script is appended to each. */
const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun']
/** Build tools a backend entry can start through. */
const BUILDERS = ['maven', 'gradle']

/** The stacks the workbench manages: one shared engine, two panes. */
const STACKS = ['frontend', 'backend']

/** The start goal each builder runs, by default. */
const BUILDER_GOALS = { maven: 'spring-boot:run', gradle: 'bootRun' }

/** Priority range: smaller starts earlier; `0` is the most urgent level. */
const PRIORITY_MIN = 0
const PRIORITY_MAX = 99
/** What a new entry gets, and what a missing value means: one step below the top. */
const PRIORITY_DEFAULT = 1

/** Port range accepted for readiness probes. */
const PORT_MIN = 1
const PORT_MAX = 65535

/** How often a starting run's port is probed, and how long that is worth doing. */
const READY_POLL_MS = 1000
const READY_TIMEOUT_MS = 3 * 60 * 1000
/** A backend entry builds before it listens, so it gets a longer budget. */
const READY_TIMEOUT_BACKEND_MS = 5 * 60 * 1000

/** Connect timeout for one port probe: a listening socket answers instantly. */
const PROBE_TIMEOUT_MS = 400

/**
 * How much output is kept while looking for a dev server's port.
 *
 * One announcement is short, but it can arrive split across two pipe chunks, so the scan
 * reads a small window of the raw text instead of the chunk on its own.
 */
const SCAN_TAIL = 512

/** Project facts are re-read at most this often per directory. */
const PROJECT_CACHE_MS = 5000

/** Lockfiles, most specific first, with the package manager each implies. */
const LOCKFILES = [
  { name: 'pnpm-lock.yaml', pm: 'pnpm' },
  { name: 'yarn.lock', pm: 'yarn' },
  { name: 'bun.lockb', pm: 'bun' },
  { name: 'package-lock.json', pm: 'npm' },
]

/** Live runs by entry id. */
const runs = new Map()

/** Cached project reads by directory: `{ at, value }`. */
const projectCache = new Map()

/**
 * Report the first non-empty string.
 * @param {...unknown} values candidate values.
 * @returns {string | undefined} the first non-empty string.
 */
function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/**
 * Run one command and settle with its outcome instead of rejecting.
 *
 * Asynchronous on purpose: `git status` on a large or network-backed checkout takes
 * seconds, and a synchronous call would stall this Host — and every request and tool
 * call sharing it — for that whole time.
 * @param {string} executable command name or absolute path.
 * @param {readonly string[]} args arguments, never shell-interpolated.
 * @param {{ cwd?: string, timeout?: number }} options working directory and deadline.
 * @returns {Promise<{ ok: boolean, output: string }>} outcome and combined text.
 */
function run(executable, args, options = {}) {
  return new Promise((resolve) => {
    execFile(
      executable,
      [...args],
      { cwd: options.cwd, timeout: options.timeout ?? 10_000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = [String(stdout ?? ''), String(stderr ?? '')]
          .map((part) => part.trim())
          .filter((part) => part !== '')
          .join('\n')
        resolve({ ok: error === null || error === undefined, output: text })
      },
    )
  })
}

/**
 * Read a file as text without throwing.
 *
 * A leading byte-order mark is stripped: editors and PowerShell's `Set-Content`
 * write one, and `JSON.parse` rejects it.
 * @param {string} target file path.
 * @returns {string | null} the text, or null when unreadable.
 */
function readText(target) {
  try {
    return readFileSync(target, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}

/**
 * Read the `scripts` object of one `package.json`, tolerating every failure.
 * @param {string} directory project directory.
 * @returns {{ exists: boolean, parsed: boolean, name: string | null, packageManager: string | null, scripts: Array<{ name: string, value: string }>, enginesNode: string | null }} the facts.
 */
function readPackageFacts(directory) {
  const text = readText(path.join(directory, 'package.json'))
  if (text === null) {
    return { exists: false, parsed: false, name: null, packageManager: null, scripts: [], enginesNode: null }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { exists: true, parsed: false, name: null, packageManager: null, scripts: [], enginesNode: null }
  }
  const scripts = []
  const source = parsed !== null && typeof parsed === 'object' ? parsed.scripts : undefined
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string') scripts.push({ name: key, value })
    }
  }
  const engines = parsed !== null && typeof parsed === 'object' ? parsed.engines : undefined
  return {
    exists: true,
    parsed: true,
    name: firstText(parsed?.name) ?? null,
    packageManager: firstText(parsed?.packageManager) ?? null,
    scripts,
    enginesNode: firstText(engines?.node) ?? null,
  }
}

/**
 * Report the lockfile present in one directory.
 * @param {string} directory project directory.
 * @returns {{ name: string, pm: string } | null} the lockfile, if any.
 */
function detectLockfile(directory) {
  for (const candidate of LOCKFILES) {
    if (existsSync(path.join(directory, candidate.name))) return { name: candidate.name, pm: candidate.pm }
  }
  return null
}

/**
 * Read one project's git facts, read-only.
 *
 * `--no-optional-locks` is a top-level git option and it is here for a real reason:
 * without it `git status` refreshes its stat cache and **rewrites `.git/index`** whenever
 * the cached stat data is stale — a write inside the project directory. With it, git
 * still answers and writes nothing.
 * @param {string} directory project directory.
 * @returns {Promise<{ branch: string | null, changes: number | null, error: string | null }>} the facts.
 */
async function readGit(directory) {
  const options = { cwd: directory, timeout: 5000 }
  const head = await run('git', ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], options)
  if (!head.ok) return { branch: null, changes: null, error: head.output === '' ? 'git rev-parse failed' : head.output }
  const status = await run('git', ['--no-optional-locks', 'status', '--porcelain'], options)
  const branch = head.output.split(/\r?\n/)[0].trim()
  return {
    branch: branch === '' ? null : branch,
    changes: status.ok ? status.output.split(/\r?\n/).filter((line) => line.trim() !== '').length : null,
    error: null,
  }
}

/**
 * Report whether a directory exists.
 * @param {string} target absolute path.
 * @returns {boolean} true when it is a directory.
 */
function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * The directory this plugin owns its data in.
 * @returns {string} `<DSH_HOME>/slim-workbench`.
 */
function dataDirectory() {
  const home = firstText(process.env.DSH_HOME) ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'slim-workbench')
}

/**
 * The launcher file path.
 * @returns {string} absolute path.
 */
function dataFile() {
  return path.join(dataDirectory(), 'launchers.json')
}

/**
 * Normalize a version string to `MAJOR.MINOR.PATCH`, or null.
 * @param {unknown} value candidate.
 * @returns {string | null} the version without a leading `v`.
 */
function normalizeVersion(value) {
  const text = firstText(value)
  if (text === undefined) return null
  const bare = text.replace(/^v/i, '')
  return /^\d+\.\d+\.\d+$/.test(bare) ? bare : null
}

/**
 * Normalize a port to an integer in range, or null.
 * @param {unknown} value candidate.
 * @returns {number | null} the port.
 */
function normalizePort(value) {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isInteger(number) || number < PORT_MIN || number > PORT_MAX) return null
  return number
}

/**
 * Normalize a priority into `0…99`.
 *
 * A missing value becomes {@link PRIORITY_DEFAULT}; `0` is accepted as the most
 * urgent level but is never applied on its own, so an entry only sorts ahead of
 * the rest when its priority was set by hand.
 * @param {unknown} value candidate.
 * @returns {number} the priority.
 */
function normalizePriority(value) {
  if (value === null || value === undefined || value === '') return PRIORITY_DEFAULT
  const number = typeof value === 'number' ? value : Number.parseInt(String(value), 10)
  if (!Number.isFinite(number)) return PRIORITY_DEFAULT
  return Math.min(PRIORITY_MAX, Math.max(PRIORITY_MIN, Math.round(number)))
}

/**
 * Normalize one stored record, migrating the version-1 `command` shape.
 * @param {unknown} raw stored record.
 * @param {number} index position in the stored array, used for a stable order.
 * @returns {object | null} the entry, or null when it cannot be represented.
 */
function normalizeEntry(raw, index) {
  if (raw === null || typeof raw !== 'object') return null
  const name = firstText(raw.name)
  if (name === undefined) return null
  // projectPath is the project directory; a legacy cwd key is still honored.
  const projectPath = firstText(raw.projectPath) ?? firstText(raw.cwd) ?? os.homedir()
  const legacy = firstText(raw.command)
  const stack = STACKS.includes(raw.stack) ? raw.stack : 'frontend'
  const builder = BUILDERS.includes(raw.builder) ? raw.builder : null
  const goal = firstText(raw.goal) ?? null
  const profile = firstText(raw.profile) ?? null
  const pm = PACKAGE_MANAGERS.includes(raw.pm) ? raw.pm : null
  const script = firstText(raw.script) ?? null
  const custom = firstText(raw.customCommand) ?? null
  let kind = raw.kind === 'script' ? 'script' : 'custom'
  if (kind === 'script' && stack === 'frontend' && (pm === null || script === null)) kind = 'custom'
  // `??` yields undefined when both are nullish, which would slip past the guard below
  // and store an entry whose command is the empty string.
  const customCommand = kind === 'custom' ? custom ?? legacy ?? null : custom
  if (kind === 'custom' && customCommand === null) return null
  return {
    id: firstText(raw.id) ?? randomUUID(),
    name: name.slice(0, NAME_LIMIT),
    projectPath,
    stack,
    kind,
    builder: stack === 'backend' ? builder : null,
    goal: stack === 'backend' && kind === 'script' ? goal ?? (builder === null ? null : BUILDER_GOALS[builder]) : null,
    profile: stack === 'backend' ? profile : null,
    pm,
    script: kind === 'script' ? script : null,
    customCommand: kind === 'custom' ? customCommand : null,
    nodeVersion: normalizeVersion(raw.nodeVersion),
    port: normalizePort(raw.port),
    priority: normalizePriority(raw.priority),
    // Whether this entry takes part in a batch start. Entries written before this
    // field existed participate by default, and a legacy atch key is still honored.
    batchEnabled: (raw.batchEnabled ?? raw.batch) !== false,
    facts: normalizeFacts(raw.facts),
    createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : Date.now() + index,
  }
}

/**
 * The document store: one file, more than one section.
 */

/**
 * Read the whole data file: the entries, and the other sections it remembers.
 *
 * The file is one document with more than one section now, so everything that writes it
 * has to carry the sections it is not touching. Parsing is tolerant: a corrupt file reads
 * as empty rather than throwing at the caller.
 * @returns {{ version: number, entries: Array<unknown>, nodeCache: object | null }} the document.
 */
function readDocument() {
  const empty = { version: FILE_VERSION, entries: [], nodeCache: null, runs: [] }
  const text = readText(dataFile())
  if (text === null) return empty
  let stored
  try {
    stored = JSON.parse(text)
  } catch {
    return empty
  }
  const source = stored !== null && typeof stored === 'object' ? stored : {}
  return {
    version: FILE_VERSION,
    entries: Array.isArray(source.entries) ? source.entries : [],
    nodeCache: source.nodeCache !== null && typeof source.nodeCache === 'object' ? source.nodeCache : null,
    runs: Array.isArray(source.runs) ? source.runs.filter((record) => record !== null && typeof record === 'object') : [],
  }
}

/**
 * The stored launcher entries, normalized.
 * @returns {Array<object>} the entries.
 */
function readEntries() {
  return readDocument().entries.flatMap((entry, index) => {
    const normalized = normalizeEntry(entry, index)
    return normalized === null ? [] : [normalized]
  })
}

/**
 * Write the whole data file, atomically.
 * @param {{ entries: Array<object>, nodeCache?: object | null }} document the sections to store.
 * @returns {void}
 */
function writeDocument(document) {
  mkdirSync(dataDirectory(), { recursive: true })
  const body = {
    version: FILE_VERSION,
    entries: document.entries,
    nodeCache: document.nodeCache ?? null,
    runs: document.runs ?? [],
  }
  const text = `${JSON.stringify(body, null, 2)}\n`
  const temporary = `${dataFile()}.tmp`
  writeFileSync(temporary, text, 'utf8')
  renameSync(temporary, dataFile())
}

/**
 * Replace the entries, keeping every other section the file already holds.
 *
 * This is the whole reason writes go through {@link readDocument}: a mutation that knows
 * only about entries must not drop the Node cache next to them.
 * @param {Array<object>} entries the complete list.
 * @returns {void}
 */
function writeEntries(entries) {
  writeDocument({ ...readDocument(), entries })
}

/**
 * Whether a run still has live processes.
 *
 * A run started by this host has a child handle. A run adopted after a host restart has
 * only a pid: the pipes are gone, but the processes are not, and the panel must still
 * call it running and still offer Stop.
 * @param {object | undefined} run the run record.
 * @returns {boolean} true when something is still alive for it.
 */
function isRunLive(run) {
  if (run === undefined || run === null) return false
  return run.child !== null || (run.orphan === true && typeof run.pid === 'number')
}


/** How many projects are inspected at once by a refresh. */
const INSPECT_CONCURRENCY = 4

/** Tail of the mutation queue: writes are serialized so two callers cannot interleave. */
let mutations = Promise.resolve()

/**
 * Run one read-modify-write of the data file without interleaving another.
 *
 * Every mutation reads the whole file, decides, and writes it back; two of them at
 * once (two browser tabs, say) would otherwise lose one update. This serializes them
 * inside this process, which is where the panel's requests all arrive.
 * @template T
 * @param {() => Promise<T>} task the mutation.
 * @returns {Promise<T>} the task's own result.
 */
function serialize(task) {
  const next = mutations.then(task, task)
  // A failed mutation must not poison the queue for the next one.
  mutations = next.then(() => undefined, () => undefined)
  return next
}

/**
 * The command an entry runs, composed from the remembered choice.
 * @param {object} entry the entry.
 * @returns {string} the shell command.
 */
function commandOf(entry) {
  if (entry.kind === 'script') {
    if (entry.stack === 'backend') {
      if (entry.builder === null) return entry.customCommand ?? ''
      const goal = entry.goal ?? BUILDER_GOALS[entry.builder] ?? ''
      return `${buildProgramOf(entry)} ${goal}`
    }
    if (entry.pm !== null && entry.script !== null) {
      return `${entry.pm} ${needsRun(entry.pm, entry.script) ? 'run ' : ''}${entry.script}`
    }
  }
  return entry.customCommand ?? ''
}

/**
 * Commands a package manager answers to itself, so a script of that name needs `run`.
 *
 * `pnpm dev` is shorthand for `pnpm run dev`, but `pnpm install` installs dependencies
 * instead — a project with a script called `install` would run the wrong thing entirely.
 */
const PM_BUILTINS = new Set([
  'add', 'audit', 'bin', 'config', 'create', 'dedupe', 'deploy', 'dlx', 'doctor', 'env', 'exec',
  'fetch', 'help', 'import', 'init', 'install', 'i', 'licenses', 'link', 'list', 'ln', 'ls',
  'outdated', 'pack', 'patch', 'prune', 'publish', 'rb', 'rebuild', 'recursive', 'remove', 'rm',
  'root', 'run', 'run-script', 'server', 'setup', 'store', 'un', 'undeprecate', 'uninstall',
  'unlink', 'up', 'update', 'upgrade', 'view', 'why', 'whoami',
])

/**
 * Whether a script has to be run through an explicit `run`.
 *
 * npm has no shorthand (`npm dev` is an error) and `bun run` is what its own docs use; pnpm
 * and yarn take the script name directly, which is also what people type by hand — unless the
 * name is one of the manager's own commands, where the shorthand would run that instead.
 * @param {string} pm the package manager.
 * @param {string} script the script name.
 * @returns {boolean} true when `run ` belongs in the command.
 */
function needsRun(pm, script) {
  if (pm === 'npm' || pm === 'bun') return true
  return PM_BUILTINS.has(script)
}

/**
 * Find a program the way the shell would, without asking the shell.
 *
 * Windows resolves an extension-less name through PATHEXT, so `npm` is `npm.cmd`: looking
 * for the bare name would report a working tool as missing.
 * @param {string} name the program name, without an extension.
 * @param {string} searchPath the PATH value to search.
 * @param {object} env the environment that names PATHEXT.
 * @returns {string | null} the resolved path, or null.
 */
function findProgram(name, searchPath, env) {
  const extensions = process.platform === 'win32'
    ? String(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((one) => one !== '')
    : ['']
  for (const directory of String(searchPath ?? '').split(path.delimiter)) {
    if (directory === '') continue
    for (const extension of extensions) {
      const candidate = path.join(directory, `${name}${extension}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/**
 * The Maven/Gradle program one backend entry runs.
 *
 * A project's own wrapper wins only when it is complete: a half-copied `mvnw` fails
 * before it ever reaches Maven, and the global executable is what such a machine has.
 * @param {{ builder: 'maven' | 'gradle', projectPath: string }} entry the backend entry.
 * @returns {string} the program to run, as the shell resolves it.
 */
function buildProgramOf(entry) {
  const windows = process.platform === 'win32'
  const present = (relative) => existsSync(path.join(entry.projectPath, relative))
  if (entry.builder === 'gradle') {
    const wrapper = windows ? 'gradlew.bat' : 'gradlew'
    return present(wrapper) ? (windows ? wrapper : './gradlew') : 'gradle'
  }
  const wrapper = windows ? 'mvnw.cmd' : 'mvnw'
  const complete = present(wrapper) && present(path.join('.mvn', 'wrapper', 'maven-wrapper.properties'))
  return complete ? (windows ? wrapper : './mvnw') : 'mvn'
}

/**
 * A fresh bounded output buffer.
 * @returns {{ chunks: string[], size: number }} the buffer.
 */
function createLog() {
  return { chunks: [], size: 0 }
}

/**
 * Append output, keeping the buffer under {@link LOG_LIMIT}.
 * @param {{ chunks: string[], size: number }} log the buffer.
 * @param {string} chunk new text.
 * @returns {void}
 */
function appendLog(log, chunk) {
  if (chunk === '') return
  log.chunks.push(chunk)
  log.size += chunk.length
  while (log.size > LOG_LIMIT && log.chunks.length > 1) {
    const dropped = log.chunks.shift()
    log.size -= dropped === undefined ? 0 : dropped.length
  }
}
/**
 * Drop terminal colour/control sequences from captured output.
 *
 * Dev servers colour their logs (`\u001b[32m…\u001b[39m`); rendered as text those
 * escapes are noise, so a row's tail is stripped before it leaves the Host.
 * @param {string} text raw output.
 * @returns {string} the same text without ANSI sequences.
 */
function stripAnsi(text) {
  // CSI colour/style sequences, OSC hyperlinks/titles, and lone carriage returns.
  return text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, '')
    .replace(/\r(?!\n)/g, '')
}

/**
 * The last lines of one buffer, colour codes stripped.
 * @param {{ chunks: string[] } | undefined} log the buffer.
 * @param {number} count how many lines to keep.
 * @param {boolean} [trim] whether to drop blank lines and indentation, as a row's tail does.
 * @returns {string} the lines.
 */
function logLines(log, count, trim = true) {
  const text = log === undefined ? '' : log.chunks.join('')
  // A trailing newline would otherwise occupy one of the requested lines.
  const stripped = stripAnsi(text).replace(/\r\n/g, '\n').replace(/\n+$/, '')
  const lines = trimmedLines(stripped, trim)
  return lines.slice(Math.max(0, lines.length - count)).join('\n').trim()
}

/**
 * Split output into lines, optionally dropping blank ones and indentation.
 * @param {string} text the output.
 * @param {boolean} trim whether to trim each line and drop the empty ones.
 * @returns {string[]} the lines.
 */
function trimmedLines(text, trim) {
  const lines = text.split('\n')
  return trim ? lines.map((line) => line.trim()).filter((line) => line !== '') : lines
}

/**
 * The last {@link TAIL_LINES} lines of one buffer.
 * @param {{ chunks: string[] } | undefined} log the buffer.
 * @returns {string} the tail.
 */
function logTail(log) {
  return logLines(log, TAIL_LINES)
}

/**
 * The first non-internal IPv4 address of this machine.
 * @returns {string | null} the address, if any.
 */
function lanAddress() {
  const interfaces = os.networkInterfaces()
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (/loopback|vethernet|virtual|vmware|hyper-v/i.test(name)) continue
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address
    }
  }
  return null
}

/**
 * Find the port a dev server announced in its own output.
 *
 * The text is read the way a terminal prints it: dev servers colour these lines, and vite
 * bolds the port itself (`http://localhost:\u001b[1m5173\u001b[22m/`). Windows turns colour
 * on for every process, piped or not, so a raw read finds `localhost:` and its digits with
 * escapes in between and matches nothing — the row then sits at "starting" with no link.
 *
 * The latest announcement wins: a server whose port is taken prints the one it moved to
 * after the first, and probing the stale port would report ready for somebody else.
 * @param {string} text output so far.
 * @returns {number | null} the port, if one is recognizable.
 */
function detectPort(text) {
  const plain = stripAnsi(text)
  const latest = (pattern) => {
    const found = [...plain.matchAll(pattern)].at(-1)
    return found === undefined ? null : normalizePort(found[1])
  }
  return latest(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})/gi)
    ?? latest(/\blocalhost:(\d{2,5})\b/gi)
}

/**
 * Probe one loopback port: connect only, never listen.
 *
 * Both loopback families are tried: a dev server configured as `::1` (or one that
 * resolved `localhost` to IPv6) accepts on `::1` only, and an IPv4-only probe would
 * leave the row "starting" until its budget ran out.
 * @param {number} port TCP port.
 * @returns {Promise<boolean>} true when something accepts connections.
 */
export function probePort(port) {
  return probeHost(port, '127.0.0.1').then((inUse) => inUse || probeHost(port, '::1'))
}

/**
 * Probe one loopback address.
 * @param {number} port TCP port.
 * @param {string} host loopback address.
 * @returns {Promise<boolean>} true when it accepts a connection.
 */
function probeHost(port, host) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const finish = (inUse) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(inUse)
    }
    // A destroyed socket can still emit its own error; that is not worth a crash.
    socket.on('error', () => { finish(false) })
    socket.setTimeout(PROBE_TIMEOUT_MS, () => { finish(false) })
    socket.once('connect', () => { finish(true) })
    socket.connect(port, host)
  })
}

/**
 * Mark a run ready once its port answers, and publish the two links.
 * @param {object} run the run to update.
 * @param {number | null} port configured or detected port.
 * @returns {void}
 */
function startReadinessWatch(run, port) {
  if (run.readyTimer !== null) clearInterval(run.readyTimer)
  if (port === null) {
    run.readyTimer = null
    return
  }
  const target = normalizePort(port)
  if (target === null) {
    run.readyTimer = null
    return
  }
  const startedAt = Date.now()
  run.port = target
  run.readyTimer = setInterval(() => {
    if (run.child === null) {
      clearInterval(run.readyTimer)
      run.readyTimer = null
      return
    }
    if (Date.now() - startedAt > (run.readyBudget ?? READY_TIMEOUT_MS)) {
      clearInterval(run.readyTimer)
      run.readyTimer = null
      return
    }
    void probePort(target).then((inUse) => {
      if (!inUse || run.readyAt !== null) return
      run.readyAt = Date.now()
      const lan = lanAddress()
      run.url = `http://localhost:${target}`
      run.lanUrl = lan === null ? null : `http://${lan}:${target}`
      if (run.readyTimer !== null) {
        clearInterval(run.readyTimer)
        run.readyTimer = null
      }
    })
  }, READY_POLL_MS)
}

/**
 * Stop one run's whole process tree.
 *
 * Both platforms need the grandchildren, not just the shell: `pnpm run dev` walks through
 * several `cmd` shims before it reaches the server. A job object only covers what existed
 * when it was assigned — job membership is inherited at creation — so a shell that spawned
 * its tree during the keeper's cold start is not fully inside it. That is why the kill is
 * followed by a check against a snapshot instead of being trusted.
 * @param {object} run the run to terminate.
 * @returns {Promise<{ clean: boolean, survivors: Array<number> }>} whether anything lived.
 */
async function terminate(run) {
  const child = run.child
  const pid = run.pid
  if (run.readyTimer !== null) {
    clearInterval(run.readyTimer)
    run.readyTimer = null
  }
  run.stopped = true
  run.child = null
  run.endedAt = Date.now()
  appendLog(run.log, '\n[launcher] stopped\n')
  if (typeof pid !== 'number') {
    try {
      child?.kill()
    } catch {
      // Already gone.
    }
    return { clean: true, survivors: [] }
  }
  // An adopted run has only a pid, and a pid can be reused. Before touching it, ask whether
  // the process answering to it is still the one recorded; if it is not, our run is already
  // gone and killing would hit a stranger.
  if (run.orphan === true && typeof run.command === 'string' && run.command !== '') {
    const current = await processCommandLine(pid)
    const token = run.command.trim().split(/\s+/)[0]
    if (current === null || !current.includes(token)) {
      appendLog(run.log, `\n[launcher] pid ${pid} is no longer "${token}": nothing of ours to stop\n`)
      return { clean: true, survivors: [] }
    }
  }
  // Read the tree before killing: once the shell dies its children are re-parented and
  // nothing can find them by parent again.
  const family = await processTree(pid)
  const jailed = await keeper.release(pid)
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => { resolve() })
    })
  } else {
    signalTree(pid, child, 'SIGTERM')
    await new Promise((resolve) => { setTimeout(resolve, 400) })
    signalTree(pid, child, 'SIGKILL')
  }
  let survivors = survivorsOf(family)
  if (survivors.length > 0) {
    for (const one of survivors) await killPid(one)
    await new Promise((resolve) => { setTimeout(resolve, 250) })
    survivors = survivorsOf(family)
  }
  if (survivors.length > 0) {
    appendLog(run.log, `\n[launcher] still running after kill: ${survivors.join(', ')}\n`)
  } else if (jailed) {
    run.orphan = false
  }
  return { clean: survivors.length === 0, survivors }
}

/**
 * Every process under one pid, that pid included.
 * @param {number} root the pid to start from.
 * @returns {Promise<Array<number>>} the tree, root first; just the root when unreadable.
 */
async function processTree(root) {
  if (!Number.isInteger(root) || root <= 0) return []
  const table = await processTable()
  if (table === null) return [root]
  const children = new Map()
  for (const [pid, parent] of table) {
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(pid)
  }
  const out = [root]
  for (let index = 0; index < out.length; index += 1) {
    for (const child of children.get(out[index]) ?? []) out.push(child)
  }
  return out
}

/**
 * Put an adopted run's existing tree into the keeper's job.
 *
 * A fresh run never comes here: its gate is jailed alone before anything exists (see
 * startEntry). An adopted tree already has children, so they are named explicitly —
 * deepest first, the root last: Windows refuses to add a process to a job once one of
 * its ancestors is in it, and a child that existed before its parent joined is not
 * inherited into the job.
 * @param {number} pid the root of the adopted tree.
 * @returns {Promise<boolean>} whether the run is jailed.
 */
async function jailTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const family = await processTree(pid)
  return keeper.jail(pid, family.slice(1).reverse())
}

/**
 * Pid and parent for every process on the machine.
 * @returns {Promise<Array<[number, number]> | null>} the pairs, or null when unreadable.
 */
function processTable() {
  const command = process.platform === 'win32'
    ? {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress'],
      parse: (stdout) => {
        const parsed = JSON.parse(stdout)
        return (Array.isArray(parsed) ? parsed : [parsed])
          .map((row) => [Number(row.ProcessId), Number(row.ParentProcessId)])
      },
    }
    : {
      file: 'ps',
      args: ['-A', '-o', 'pid=,ppid='],
      parse: (stdout) => String(stdout).trim().split('\n')
        .map((line) => line.trim().split(/\s+/).map(Number))
        .filter((pair) => pair.length === 2 && Number.isFinite(pair[0]) && Number.isFinite(pair[1])),
    }
  return new Promise((resolve) => {
    execFile(command.file, command.args, { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolve(null)
          return
        }
        try {
          resolve(command.parse(String(stdout)))
        } catch {
          resolve(null)
        }
      })
  })
}

/**
 * Which of these pids are still running.
 * @param {Array<number>} family the pids to check.
 * @returns {Array<number>} the survivors, in the order given.
 */
function survivorsOf(family) {
  return family.filter((pid) => pid !== process.pid && isPidAlive(pid))
}

/**
 * Kill one pid without a tree walk, for the descendants a tree kill did not reach.
 * @param {number} pid the process id.
 * @returns {Promise<void>} settles when the attempt was made.
 */
function killPid(pid) {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/F'], { windowsHide: true }, () => { resolve() })
    })
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
  return Promise.resolve()
}

/**
 * Signal a run's processes.
 *
 * The group signal is used **only** for a child this host spawned itself: it is spawned
 * `detached`, so its group id is its pid and `-pid` reaches exactly its own tree. For an
 * adopted run there is no handle and no such guarantee — its group id may be another
 * session's — so the pid is signalled directly. Killing the wrong process tree is worse
 * than leaving a straggler behind, which the caller's survivor sweep then handles.
 * @param {number} pid the run's pid.
 * @param {import('node:child_process').ChildProcess | null} child the handle, when we have one.
 * @param {NodeJS.Signals} signal the signal to send.
 * @returns {void}
 */
function signalTree(pid, child, signal) {
  if (child !== null) {
    try {
      process.kill(-pid, signal)
      return
    } catch {
      // Not a group leader after all: fall through to the handle.
    }
    try {
      child.kill(signal)
      return
    } catch {
      // No usable handle.
    }
  }
  try {
    process.kill(pid, signal)
  } catch {
    // Already gone.
  }
}

/**
 * Read one backend project's start facts, read-only.
 *
 * A backend entry composes its command from a build tool instead of a package
 * manager, so it needs what the build declares: which tool exists, which Spring
 * profiles the project ships, and which port it will listen on.
 * @param {string} directory project directory.
 * @returns {object} the backend facts and the warnings they imply.
 */
function inspectBackend(directory) {
  const exists = (relative) => existsSync(path.join(directory, relative))
  const read = (relative) => readText(path.join(directory, relative))
  const warnings = []

  const pom = read('pom.xml')
  const gradle = read('build.gradle') ?? read('build.gradle.kts')
  const wrapperProperties = exists('.mvn/wrapper/maven-wrapper.properties')
  const wrapperScript = exists(process.platform === 'win32' ? 'mvnw.cmd' : 'mvnw')
  const gradlewScript = exists(process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')

  // The project's own artifactId: the parent block declares its own, which is not ours.
  const ownPom = pom === null ? null : pom.replace(/<parent>[\s\S]*?<\/parent>/, '')
  const artifactId = ownPom === null ? null : /<artifactId>([^<]+)<\/artifactId>/.exec(ownPom)?.[1] ?? null
  const property = (name) => ownPom === null ? null : new RegExp('<' + name + '>([^<]+)</' + name + '>').exec(ownPom)?.[1] ?? null
  const resolve = (value) => {
    if (value === null) return null
    const reference = /^\$\{([^}]+)\}$/.exec(value)
    return reference === null ? value : property(reference[1])
  }
  const javaVersion = resolve(
    property('java.version')
    ?? property('jdk.version')
    ?? property('maven.compiler.source')
    ?? property('maven.compiler.target')
    ?? /<release>([^<]+)<\/release>/.exec(ownPom ?? '')?.[1]
    ?? /<source>([^<]+)<\/source>/.exec(ownPom ?? '')?.[1]
    ?? null,
  )

  // Spring Boot reads application[-<profile>].{yaml,yml,properties} from the classpath.
  const resources = path.join(directory, 'src', 'main', 'resources')
  const profiles = []
  const profilePorts = {}
  let basePort = null
  let activeProfile = null
  /**
   * The port a Spring config file will listen on.
   *
   * port: appears many times in these files (redis, rabbitmq, mail, a second HTTP
   * connector). Only the shallowest one inside the top-level server block is the
   * application's own, so indentation decides, not the order of appearance.
   */
  const portOf = (content) => {
    if (content === null) return null
    const properties = /^server\.port\s*=\s*(\d{2,5})\s*$/m.exec(content)
    if (properties !== null) return Number.parseInt(properties[1], 10)
    const lines = content.split(/\r?\n/)
    let inside = false
    let best = null
    for (const line of lines) {
      if (/^server:\s*(?:#.*)?$/.test(line)) {
        inside = true
        continue
      }
      if (!inside) continue
      if (/^\S/.test(line) && !/^\s*#/.test(line)) break
      const match = /^(\s+)port:\s*(\d{2,5})\s*(?:#.*)?$/.exec(line)
      if (match === null) continue
      const indent = match[1].length
      if (best === null || indent < best.indent) best = { indent, port: Number.parseInt(match[2], 10) }
    }
    return best === null ? null : best.port
  }
  const readSettings = (file) => {
    const content = readText(path.join(resources, file))
    if (content === null) return null
    const active = /^[ \t]*active:\s*([A-Za-z0-9_,.-]+)\s*(?:#.*)?$/m.exec(content)?.[1]
      ?? /^spring\.profiles\.active\s*=\s*([A-Za-z0-9_,.-]+)\s*$/m.exec(content)?.[1]
    return { port: portOf(content), active: active ?? null }
  }
  const baseSettings = readSettings('application.yaml') ?? readSettings('application.yml') ?? readSettings('application.properties')
  if (baseSettings !== null) {
    basePort = baseSettings.port
    activeProfile = baseSettings.active
  }
  let names = []
  try {
    names = readdirSync(resources)
  } catch {
    names = []
  }
  for (const fileName of names) {
    const match = /^application-([A-Za-z0-9_.-]+)\.(?:ya?ml|properties)$/.exec(fileName)
    if (match === null) continue
    profiles.push(match[1])
    const settings = readSettings(fileName)
    if (settings?.port !== null && settings?.port !== undefined) profilePorts[match[1]] = settings.port
  }
  profiles.sort()

  if (pom === null && gradle === null) {
    warnings.push({ code: 'no-backend-build', level: 'notice', text: '没找到 pom.xml 或 build.gradle：请改用自定义命令' })
  }
  if (pom !== null && wrapperScript && !wrapperProperties) {
    warnings.push({ code: 'wrapper-incomplete', level: 'notice', text: 'mvnw 缺少 .mvn/wrapper 配置，启动会用全局 mvn' })
  }
  if (basePort === null) {
    warnings.push({ code: 'no-server-port', level: 'notice', text: '配置里没读到 server.port：端口请自己填' })
  }
  if (profiles.length === 0 && pom !== null) {
    warnings.push({ code: 'no-profiles', level: 'info', text: '没有 application-<profile> 配置文件：只用默认配置启动' })
  }

  return {
    maven: { present: pom !== null, wrapper: wrapperProperties, artifactId, javaVersion },
    gradle: { present: gradle !== null, wrapper: gradlewScript },
    profiles,
    profilePorts,
    activeProfile,
    serverPort: basePort,
    warnings,
  }
}

/**
 * Normalize the stored inspection snapshot of one entry.
 *
 * Reading a project is done when the entry is saved or refreshed on demand, so
 * the list needs no disk or git access. This is what a stored snapshot looks
 * like after being read back.
 * @param {unknown} raw stored value.
 * @returns {{ at: number | null, branch: string | null, changes: number | null, warnings: Array<object> } | null} the snapshot.
 */
function normalizeFacts(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.flatMap((warning) => {
      if (warning === null || typeof warning !== 'object') return []
      const code = firstText(warning.code)
      if (code === undefined) return []
      const level = warning.level === 'block' || warning.level === 'notice' ? warning.level : 'info'
      return [{ code, level, text: firstText(warning.text) ?? code }]
    })
    : []
  return {
    at: Number.isFinite(raw.at) ? Number(raw.at) : null,
    branch: firstText(raw.branch) ?? null,
    changes: Number.isFinite(raw.changes) ? Number(raw.changes) : null,
    warnings,
  }
}

/**
 * Read one directory's facts, optionally ignoring the short-lived cache.
 * @param {string} directory project directory.
 * @param {boolean} [fresh] bypass the cache, for an explicit refresh.
 * @returns {Promise<object>} the facts.
 */
async function projectFacts(directory, fresh = false) {
  if (fresh) projectCache.delete(directory)
  const cached = projectCache.get(directory)
  if (cached !== undefined && Date.now() - cached.at < PROJECT_CACHE_MS) return cached.value
  const warnings = []
  const directoryExists = isDirectory(directory)
  const pkg = readPackageFacts(directory)
  const lockfile = detectLockfile(directory)
  const nvmrc = readText(path.join(directory, '.nvmrc'))
  const git = directoryExists ? await readGit(directory) : { branch: null, changes: null, error: null }
  const hasModules = existsSync(path.join(directory, 'node_modules'))
  if (!directoryExists) {
    warnings.push({ code: 'missing-directory', level: 'block', text: `目录不存在或无法访问：${directory}` })
  } else {
    if (!pkg.exists) warnings.push({ code: 'no-package-json', level: 'notice', text: '该目录没有 package.json：脚本下拉为空，可直接写自定义命令' })
    else if (!pkg.parsed) warnings.push({ code: 'package-json-unparsable', level: 'notice', text: 'package.json 解析失败：不读它的 scripts，请用自定义命令' })
    if (pkg.exists && !hasModules) warnings.push({ code: 'no-node-modules', level: 'notice', text: '依赖尚未安装（插件不会替你装）' })
    if (git.error !== null) warnings.push({ code: 'no-git', level: 'info', text: '这里不是 git 仓库（或 git 不可用），不显示分支' })
  }
  const value = {
    directory,
    exists: directoryExists,
    projectName: pkg.name,
    hasPackageJson: pkg.exists,
    parsed: pkg.parsed,
    scripts: pkg.scripts,
    packageManagerField: pkg.packageManager,
    enginesNode: pkg.enginesNode,
    nvmrc: firstText(nvmrc ?? undefined) ?? null,
    lockfile,
    git,
    hasNodeModules: hasModules,
    backend: directoryExists ? inspectBackend(directory) : null,
    warnings,
  }
  projectCache.set(directory, { at: Date.now(), value })
  return value
}

/** Facts about package.json and node_modules that mean nothing to a backend entry. */
const FRONTEND_ONLY_WARNINGS = new Set(['no-package-json', 'package-json-unparsable', 'no-node-modules'])

/**
 * Inspect one entry's project and return the snapshot stored with it.
 *
 * This runs when an entry is saved or refreshed by hand, never on every state
 * read: opening the panel must not walk every project's directory or spawn git.
 * @param {object} entry the entry.
 * @param {{ node?: object }} context host-supplied facts.
 * @param {boolean} [fresh] bypass the fact cache.
 * @returns {Promise<{ at: number, branch: string | null, changes: number | null, warnings: Array<object> }>} the snapshot.
 */
async function snapshotOf(entry, context, fresh = false) {
  const facts = await projectFacts(entry.projectPath, fresh)
  const backend = entry.stack === 'backend'
  const warnings = facts.warnings.filter((warning) => !backend || !FRONTEND_ONLY_WARNINGS.has(warning.code))
  // The build tool has its own facts: which Maven/Gradle exists, which profiles ship.
  if (backend) {
    for (const warning of facts.backend?.warnings ?? []) warnings.push(warning)
  }
  if (entry.kind === 'script' && facts.hasPackageJson && facts.parsed
    && entry.script !== null && !facts.scripts.some((candidate) => candidate.name === entry.script)) {
    warnings.push({ code: 'script-missing', level: 'block', text: `脚本 ${entry.script} 已不存在：请重新选择` })
  }
  if (entry.pm !== null && facts.lockfile !== null && facts.lockfile.pm !== entry.pm) {
    warnings.push({
      code: 'pm-mismatch',
      level: 'notice',
      text: `这条用 ${entry.pm}，但目录里是 ${facts.lockfile.name}`,
    })
  }
  if (entry.nodeVersion !== null && typeof context.node?.installed === 'function') {
    const installed = context.node.installed()
    const info = typeof context.node?.install === 'function' ? context.node.install() : null
    if (info !== null && info.available === false) {
      warnings.push({
        code: 'nvm-absent',
        level: 'notice',
        text: `这台机器没装 nvm：锁定的 v${entry.nodeVersion} 不生效，会用系统默认 Node`,
      })
    } else if (!installed.includes(entry.nodeVersion)) {
      warnings.push({
        code: 'node-missing',
        level: 'block',
        text: `锁定版本 v${entry.nodeVersion} 未安装：先到 Node.js 系统安装或改回跟随工作台`,
      })
    }
  }
  return {
    at: Date.now(),
    branch: facts.git.branch ?? null,
    changes: facts.git.changes ?? null,
    warnings,
  }
}

/**
 * Read one entry's runtime facts for the browser.
 * @param {object} entry the entry.
 * @returns {object} the run view.
 */
function runView(entry) {
  const run = runs.get(entry.id)
  const branch = entry.facts?.branch ?? null
  const changes = entry.facts?.changes ?? null
  if (run === undefined) {
    return {
      status: 'stopped',
      phase: 'idle',
      startedAt: null,
      endedAt: null,
      code: null,
      url: null,
      lanUrl: null,
      actualNode: null,
      tail: '',
      branch,
      changes,
    }
  }
  const status = isRunLive(run) ? 'running' : run.stopped ? 'stopped' : 'exited'
  const phase = run.readyAt !== null ? 'ready' : status === 'running' ? 'starting' : status
  return {
    status,
    phase,
    orphan: run.orphan === true,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    code: run.code,
    url: run.url,
    lanUrl: run.lanUrl,
    // The port this run actually uses: configured, or detected from its output.
    // `entry.port` stays the user's own configuration, so the editor prefills it.
    runPort: run.port ?? null,
    actualNode: run.actualNode,
    tail: logTail(run.log),
    branch,
    changes,
  }
}

/**
 * The complete launcher payload: entries, runtime facts, warnings, and the
 * installed Node.js versions the form offers.
 *
 * Every stored entry carries its own inspection snapshot, so this reads one JSON
 * file plus the installed-version list — nothing inside a project directory. An entry
 * saved before snapshots existed is inspected here without being written back: a GET
 * must not mutate the data file (see {@link migrateEntries} for the one-time stamp).
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} the state payload.
 */
export async function readLauncherState(context) {
  const stored = readEntries()
  const entries = await Promise.all(stored.map(async (entry) => (
    entry.facts !== null ? entry : { ...entry, facts: await snapshotOf(entry, context) }
  )))
  const installed = typeof context.node?.installed === 'function' ? context.node.installed() : []
  const nvm = typeof context.node?.install === 'function' ? context.node.install() : null
  return {
    defaultProjectPath: context.defaultProjectPath ?? context.defaultCwd ?? '',
    dataFile: dataFile(),
    lanAddress: lanAddress(),
    nvm,
    nodeVersions: installed,
    currentVersion: typeof context.node?.current === 'function' ? context.node.current() : null,
    entries: entries.map((entry) => {
      const warnings = [...(entry.facts?.warnings ?? [])]
      // Kept live: installing or removing a version changes this without touching the entry.
      if (entry.nodeVersion !== null && !warnings.some((warning) => warning.code === 'node-missing')) {
        if (nvm !== null && nvm.available === false) {
          // No manager at all: the pin cannot apply, and "version not installed" would
          // send the user looking for a version that could never be used here.
          warnings.push({
            code: 'nvm-absent',
            level: 'notice',
            text: `这台机器没装 nvm：锁定的 v${entry.nodeVersion} 不生效，会用系统默认 Node`,
          })
        } else if (installed.length > 0 && !installed.includes(entry.nodeVersion)) {
          warnings.push({
            code: 'node-missing',
            level: 'block',
            text: `锁定版本 v${entry.nodeVersion} 未安装：先到 Node.js 系统安装或改回跟随工作台`,
          })
        }
      }
      return {
        ...entry,
        command: commandOf(entry),
        ...runView(entry),
        warnings,
        inspectedAt: entry.facts?.at ?? null,
      }
    }),
  }
}

/**
 * Validate one submitted entry.
 * @param {unknown} input the request body.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<{ ok: true, value: object } | { ok: false, code: string, message: string }>} the entry or a refusal.
 */
async function validateEntry(input, context) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const name = firstText(source.name)
  const projectPath = firstText(source.projectPath) ?? firstText(source.cwd) ?? context.defaultProjectPath ?? context.defaultCwd
  if (name === undefined) return { ok: false, code: 'invalid-name', message: 'a name is required' }
  if (name.length > NAME_LIMIT) return { ok: false, code: 'invalid-name', message: `a name is limited to ${NAME_LIMIT} characters` }
  if (!path.isAbsolute(projectPath)) return { ok: false, code: 'invalid-directory', message: `the directory must be an absolute path: ${projectPath}` }
  if (!isDirectory(projectPath)) return { ok: false, code: 'missing-directory', message: `the directory does not exist: ${projectPath}` }

  const stack = STACKS.includes(source.stack) ? source.stack : 'frontend'
  const kind = source.kind === 'script' ? 'script' : 'custom'
  const builder = BUILDERS.includes(source.builder) ? source.builder : null
  const profile = firstText(source.profile) ?? null
  const pm = PACKAGE_MANAGERS.includes(source.pm) ? source.pm : null
  const script = firstText(source.script) ?? null
  const customCommand = firstText(source.customCommand) ?? null

  if (kind === 'script' && stack === 'backend') {
    if (builder === null) return { ok: false, code: 'invalid-builder', message: '请先选择构建工具（Maven / Gradle）' }
    const facts = inspectBackend(projectPath)
    if (builder === 'maven' && !facts.maven.present) {
      return { ok: false, code: 'no-pom', message: '该目录没有 pom.xml：Maven 项目才能这样启动' }
    }
    if (builder === 'gradle' && !facts.gradle.present) {
      return { ok: false, code: 'no-gradle', message: '该目录没有 build.gradle(.kts)：Gradle 项目才能这样启动' }
    }
    if (profile !== null && profile.length > PROFILE_LIMIT) {
      return { ok: false, code: 'invalid-profile', message: `a profile name is limited to ${PROFILE_LIMIT} characters` }
    }
  } else if (kind === 'script') {
    if (pm === null) return { ok: false, code: 'invalid-pm', message: '请先选择包管理器（npm / pnpm / yarn / bun）' }
    if (script === null) return { ok: false, code: 'invalid-script', message: '请先选择启动脚本' }
    if (script.length > SCRIPT_LIMIT) return { ok: false, code: 'invalid-script', message: `a script name is limited to ${SCRIPT_LIMIT} characters` }
    const facts = await projectFacts(projectPath)
    if (!facts.hasPackageJson) {
      return { ok: false, code: 'no-package-json', message: '该目录没有 package.json：请改用自定义命令' }
    }
    if (!facts.scripts.some((candidate) => candidate.name === script)) {
      return { ok: false, code: 'script-missing', message: `package.json 里没有脚本 ${script}` }
    }
  } else if (customCommand === null) {
    return { ok: false, code: 'invalid-command', message: '请填写要执行的命令' }
  } else if (customCommand.length > CUSTOM_LIMIT) {
    return { ok: false, code: 'invalid-command', message: `a command is limited to ${CUSTOM_LIMIT} characters` }
  }

  const nodeVersion = normalizeVersion(source.nodeVersion)
  if (nodeVersion !== null && typeof context.node?.installed === 'function'
    && !context.node.installed().includes(nodeVersion)) {
    return { ok: false, code: 'node-not-installed', message: `Node.js v${nodeVersion} 没有安装` }
  }

  const declaredId = firstText(source.id)
  return {
    ok: true,
    value: {
      ...declaredId === undefined ? {} : { id: declaredId },
      name,
      projectPath,
      kind,
      stack,
      builder: stack === 'backend' ? builder : null,
      goal: stack === 'backend' && kind === 'script' ? (builder === null ? null : BUILDER_GOALS[builder]) : null,
      profile: stack === 'backend' ? profile : null,
      pm: stack === 'backend' ? null : pm,
      script: kind === 'script' && stack !== 'backend' ? script : null,
      customCommand: kind === 'custom' ? customCommand : null,
      nodeVersion,
      port: normalizePort(source.port),
      // The panel sends this back on every save, so it round-trips; a request that omits it
      // (a hand-made POST, an older client) must still mean "keep what is stored", because
      // silently resetting a value the user set would be a data loss nobody asked for.
      priority: source.priority === undefined ? undefined : normalizePriority(source.priority),
      batchEnabled: source.batchEnabled !== false,
    },
  }
}

/**
 * The Node read remembered in the data file.
 * @returns {object | null} the payload as it was read, or null when nothing is remembered.
 */
export function readNodeCache() {
  return readDocument().nodeCache
}

/**
 * Remember one successful Node read.
 *
 * Serialized with the entry mutations: both write the same file, and a cache write must
 * never land on top of a save that is in the middle of its own read-modify-write.
 * @param {object} state the payload that was just read.
 * @returns {Promise<void>} settles when it is on disk.
 */
export function rememberNodeCache(state) {
  return serialize(async () => {
    const document = readDocument()
    const previous = document.nodeCache
    // Only the substance decides whether to write: the read time changes on every read, and
    // rewriting the user's file every time the panel opens is churn nobody asked for.
    const substance = (value) => (value === null || typeof value !== 'object'
      ? null
      : JSON.stringify({ ...value, readAt: undefined }))
    if (previous !== null && substance(previous) === substance(state)) return
    writeDocument({ ...document, nodeCache: state })
  })
}

/** Where the 0.5.7 build kept its Node cache, before the section moved into this file. */
function legacyNodeCacheFile() {
  return path.join(dataDirectory(), 'node-cache.json')
}

/**
 * A cache left behind by a build that kept it in its own file.
 * @returns {object | null} a usable payload, or null.
 */
function legacyNodeCache() {
  const text = readText(legacyNodeCacheFile())
  if (text === null) return null
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Remember that this entry's process tree is running, so a host restart can recognise it.
 *
 * The record is a claim about the machine, not about this process: it holds the pid and the
 * command line, which is what makes it possible to tell the process apart from an unrelated
 * one that later reused the pid.
 * @param {object} entry the entry.
 * @param {object} run the run record.
 * @returns {void}
 */
function rememberRunRecord(entry, run) {
  const record = {
    id: entry.id,
    name: entry.name,
    pid: typeof run.pid === 'number' ? run.pid : null,
    startedAt: run.startedAt,
    port: run.port ?? null,
    command: commandOf(entry),
  }
  serialize(async () => {
    const document = readDocument()
    const next = document.runs.filter((existing) => existing.id !== entry.id)
    next.push(record)
    writeDocument({ ...document, runs: next })
  }).catch(() => {
    // Losing the record only costs the adoption after a crash; the run itself is fine.
  })
}

/**
 * Forget one entry's run record.
 * @param {string} id entry id.
 * @returns {void}
 */
function forgetRunRecord(id) {
  serialize(async () => {
    const document = readDocument()
    const next = document.runs.filter((existing) => existing.id !== id)
    if (next.length === document.runs.length) return
    writeDocument({ ...document, runs: next })
  }).catch(() => {
    // Same: a stale record is corrected on the next start or reconcile.
  })
}

/**
 * Whether a pid is still there.
 *
 * A zombie answers signal 0, and a zombie is not a run: its processes are gone. On Linux
 * the state has to be read to tell them apart; no procfs means the platform has no zombies
 * to worry about, and signal 0 is the whole answer.
 * @param {number} pid the process id.
 * @returns {boolean} true when something is really running under it.
 */
function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    return error?.code === 'EPERM'
  }
  if (!existsSync('/proc/self')) return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const end = stat.lastIndexOf(')')
    return stat.slice(end + 2, end + 3) !== 'Z'
  } catch {
    return false
  }
}

/**
 * The command line of a running process, when the platform can tell us.
 *
 * This is what separates "the process I started" from "another process that now has the
 * same pid": without it, adopting a record could stop something the user never started.
 * @param {number} pid the process id.
 * @returns {Promise<string | null>} the command line, or null when it cannot be read.
 */
async function processCommandLine(pid) {
  if (process.platform === 'win32') {
    const script = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, timeout: 8000 }, (error, stdout) => {
          const text = error === null ? String(stdout).trim() : ''
          resolve(text === '' ? null : text)
        })
    })
  }
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() || null
  } catch {
    return null
  }
}

/**
 * Recognise the runs this host started before it died.
 *
 * A crash leaves child processes with no pipes attached to anything. The panel used to
 * forget them: they kept holding their ports and could not be stopped from the UI. Each
 * stored record is checked twice — is the pid alive, and is the command line still the one
 * we recorded — before it is adopted, because a pid on its own proves nothing.
 * @returns {Promise<{ adopted: number, dropped: number }>} what the reconcile found.
 */
export async function adoptRuns() {
  const records = readDocument().runs
  if (records.length === 0) return { adopted: 0, dropped: 0 }
  const entries = readEntries()
  const kept = []
  let adopted = 0
  let dropped = 0
  for (const record of records) {
    const tracked = runs.get(record.id)
    if (isRunLive(tracked)) {
      // This process already runs it — with a child handle, its output pipes, and the port
      // it learned. Adopting would replace that with a handle-less run: the row would go
      // back to "starting" with no port and never recover, because the pipes are gone.
      continue
    }
    const entry = entries.find((candidate) => candidate.id === record.id)
    const pid = Number(record.pid)
    if (entry === undefined || !isPidAlive(pid)) {
      dropped += 1
      continue
    }
    const command = await processCommandLine(pid)
    const expected = typeof record.command === 'string' ? record.command : commandOf(entry)
    if (command === null || !command.includes(expected.split(/\s+/)[0])) {
      // Unreadable or a different program: do not claim a process we cannot prove is ours.
      dropped += 1
      continue
    }
    const port = typeof record.port === 'number' ? record.port : entry.port
    const ready = typeof port === 'number' ? await probePort(port) : false
    const lan = ready ? lanAddress() : null
    runs.set(entry.id, {
      child: null,
      pid,
      orphan: true,
      // Kept so a stop can ask "is this still our command?" before signalling a pid that
      // may have been reused since this record was written.
      command: typeof record.command === 'string' ? record.command : commandOf(entry),
      startedAt: typeof record.startedAt === 'number' ? record.startedAt : Date.now(),
      endedAt: null,
      code: null,
      stopped: false,
      log: createLog(),
      port: typeof port === 'number' ? port : null,
      readyAt: ready ? Date.now() : null,
      url: ready && typeof port === 'number' ? `http://localhost:${port}` : null,
      lanUrl: ready && typeof port === 'number' && lan !== null ? `http://${lan}:${port}` : null,
      actualNode: null,
      readyTimer: null,
      readyBudget: entry.stack === 'backend' ? READY_TIMEOUT_BACKEND_MS : READY_TIMEOUT_MS,
    })
    appendLog(runs.get(entry.id).log, `[launcher] adopted pid ${pid} from before this host started\n`)
    // Jailing it now makes it ours again: one stop, and it dies with the next host too.
    // An adopted tree already exists, so every process in it is assigned by hand — a job
    // assigned after the fact would hold the root and nothing else.
    void jailTree(pid)
    kept.push(record)
    adopted += 1
  }
  if (kept.length !== records.length) {
    await serialize(async () => {
      const document = readDocument()
      writeDocument({ ...document, runs: kept })
    })
  }
  return { adopted, dropped }
}

/**
 * Stamp the entries that predate inspection snapshots.
 *
 * The panel reads only the stored snapshot, so an entry written by an older version
 * has to be inspected once. That write belongs to plugin start, not to a GET: reading
 * the list must not mutate the data file, and doing it here keeps the cost to one run.
 *
 * The same pass folds a leftover `node-cache.json` from the version that kept the cache
 * in its own file, so nothing stale is left lying next to the data.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<number>} how many entries gained a snapshot.
 */
export function migrateEntries(context) {
  return serialize(async () => {
    const document = readDocument()
    const entries = readEntries()
    const missing = entries.filter((entry) => entry.facts === null)
    const legacy = document.nodeCache === null ? legacyNodeCache() : null
    if (missing.length === 0 && legacy === null) return 0
    let next = entries
    if (missing.length > 0) {
      const stamped = await Promise.all(missing.map(async (entry) => [entry.id, await snapshotOf(entry, context, true)]))
      const byId = new Map(stamped)
      next = entries.map((entry) => (byId.has(entry.id) ? { ...entry, facts: byId.get(entry.id) } : entry))
    }
    writeDocument({ entries: next, nodeCache: document.nodeCache ?? legacy })
    if (legacy !== null || existsSync(legacyNodeCacheFile())) {
      try {
        rmSync(legacyNodeCacheFile(), { force: true })
      } catch {
        // A file we cannot remove is only untidy; the section in the data file is what counts.
      }
    }
    return missing.length
  })
}

/**
 * Create or update one entry.
 * @param {unknown} input the request body.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, state }` or `{ ok: false, code, message }`.
 */
export function saveEntry(input, context) {
  return serialize(async () => {
    const checked = await validateEntry(input, context)
    if (!checked.ok) return checked
    const entries = readEntries()
    const existing = checked.value.id === undefined ? undefined : entries.find((entry) => entry.id === checked.value.id)
    if (checked.value.id !== undefined && existing === undefined) {
      return { ok: false, code: 'unknown-entry', message: `no launcher has the id ${checked.value.id}` }
    }
    const entry = {
      id: existing?.id ?? randomUUID(),
      name: checked.value.name,
      projectPath: checked.value.projectPath,
      stack: checked.value.stack,
      kind: checked.value.kind,
      builder: checked.value.builder,
      goal: checked.value.goal,
      profile: checked.value.profile,
      pm: checked.value.pm,
      script: checked.value.script,
      customCommand: checked.value.customCommand,
      nodeVersion: checked.value.nodeVersion,
      port: checked.value.port,
      priority: checked.value.priority ?? existing?.priority ?? PRIORITY_DEFAULT,
      batchEnabled: checked.value.batchEnabled,
      createdAt: existing?.createdAt ?? Date.now(),
    }
    const next = existing === undefined
      ? [...entries, entry]
      : entries.map((current) => (current.id === entry.id ? entry : current))
    projectCache.delete(entry.projectPath)
    // Stamp the project's facts now, so the list never has to read the directory.
    entry.facts = await snapshotOf(entry, context, true)
    writeEntries(next)
    return { ok: true, state: await readLauncherState(context) }
  })
}

/**
 * Inspect entries a few at a time.
 *
 * Each inspection shells out to git, and a list of thirty projects would start thirty of
 * them at once. Four at a time keeps the wall clock close to the parallel case without
 * turning the machine's disk into the bottleneck.
 * @param {Array<object>} entries the entries to inspect.
 * @param {(entry: object) => Promise<unknown>} inspect one inspection.
 * @returns {Promise<Array<unknown>>} the results, in the order given.
 */
async function inBatches(entries, inspect) {
  const results = []
  for (let start = 0; start < entries.length; start += INSPECT_CONCURRENCY) {
    const slice = entries.slice(start, start + INSPECT_CONCURRENCY)
    const done = await Promise.all(slice.map(async (entry) => inspect(entry)))
    results.push(...done)
  }
  return results
}

/**
 * Re-inspect every entry's project and store the fresh snapshots in one write.
 *
 * The panel has one Refresh action instead of one per row: the list is read as a whole,
 * so refreshing is one round trip and one file write rather than N of each.
 *
 * Whether the folder still exists is answered first and reported back by name: a project
 * that was moved or deleted is the one thing the user has to act on, and it should not
 * have to be read out of a warning line in the row that is now wrong.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, missing, state }`.
 */
export function refreshAllEntries(context) {
  // The reads happen before the queue is taken: inspecting N projects takes as long as
  // git needs, and while this runs the queue must stay free for a save or a remove.
  const observed = readEntries()
  const missing = observed
    .filter((entry) => !isDirectory(entry.projectPath))
    .map((entry) => ({ id: entry.id, name: entry.name, projectPath: entry.projectPath }))
  const stamped = inBatches(observed, async (entry) => [entry.id, await snapshotOf(entry, context, true)])
  return stamped.then((pairs) => serialize(async () => {
    // Re-read inside the queue: an entry removed while git was running must not come back.
    const current = readEntries()
    const byId = new Map(pairs)
    if (current.length > 0) {
      writeEntries(current.map((entry) => (byId.has(entry.id) ? { ...entry, facts: byId.get(entry.id) } : entry)))
    }
    return { ok: true, missing, state: await readLauncherState(context) }
  }))
}

/**
 * Set whether one entry takes part in a batch start.
 *
 * Only the flag is written: toggling participation must not re-run the project
 * inspection or re-validate the command.
 * @param {unknown} input the request body: `{ id, batchEnabled }`.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, state }` or `{ ok: false, code, message }`.
 */
export function setBatchEnabled(input, context) {
  return serialize(async () => {
    const id = firstText(input?.id)
    if (id === undefined) return { ok: false, code: 'invalid-id', message: 'an id is required' }
    const entries = readEntries()
    if (!entries.some((entry) => entry.id === id)) {
      return { ok: false, code: 'unknown-entry', message: `no launcher has the id ${id}` }
    }
    const flag = input?.batchEnabled !== false
    writeEntries(entries.map((entry) => (entry.id === id ? { ...entry, batchEnabled: flag } : entry)))
    return { ok: true, state: await readLauncherState(context) }
  })
}

/**
 * Move entries into the order the user dragged them into.
 *
 * `ids` names the rows that moved, in their new order. They fill the slots those rows
 * already held, so an entry the request did not name keeps its place: a pane sends the
 * rows of one stack, and reordering the frontend rows must not shuffle the backend ones.
 * The stored list order is the row order the panel shows and the order a serial batch
 * start follows, so one write changes both.
 * @param {unknown} input the request body: `{ ids }`.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, state }` or `{ ok: false, code, message }`.
 */
export function reorderEntries(input, context) {
  return serialize(async () => {
    const raw = input?.ids
    if (!Array.isArray(raw) || raw.length === 0) {
      return { ok: false, code: 'invalid-ids', message: 'ids must be a non-empty list' }
    }
    const ids = raw.map((value) => firstText(value))
    if (ids.some((id) => id === undefined)) {
      return { ok: false, code: 'invalid-id', message: 'every id must be a non-empty string' }
    }
    if (new Set(ids).size !== ids.length) {
      return { ok: false, code: 'duplicate-id', message: 'ids must not repeat' }
    }
    const entries = readEntries()
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    for (const id of ids) {
      if (!byId.has(id)) return { ok: false, code: 'unknown-entry', message: `no launcher has the id ${String(id)}` }
    }
    const moving = new Set(ids)
    let cursor = 0
    const next = entries.map((entry) => {
      if (!moving.has(entry.id)) return entry
      const moved = byId.get(ids[cursor])
      cursor += 1
      return moved ?? entry
    })
    const changed = next.some((entry, index) => entry.id !== entries[index].id)
    if (changed) writeEntries(next)
    return { ok: true, state: await readLauncherState(context) }
  })
}

/**
 * Remove one entry, stopping it first when it is running.
 * @param {unknown} input the request body: `{ id }`.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, state }` or `{ ok: false, code, message }`.
 */
export function removeEntry(input, context) {
  return serialize(async () => {
    const id = firstText(input?.id)
    if (id === undefined) return { ok: false, code: 'invalid-id', message: 'an id is required' }
    const entries = readEntries()
    if (!entries.some((entry) => entry.id === id)) {
      return { ok: false, code: 'unknown-entry', message: `no launcher has the id ${id}` }
    }
    await stopEntry({ id })
    runs.delete(id)
    writeEntries(entries.filter((entry) => entry.id !== id))
    return { ok: true, state: await readLauncherState(context) }
  })
}

/**
 * Take one chunk of a run's output: buffer it, and learn its port if it announced one.
 * @param {object} run the run.
 * @param {string} text the chunk.
 * @returns {void}
 */
function onOutput(run, text) {
  appendLog(run.log, text)
  // A project that finds its port taken moves to the next one and says so in its own output;
  // the port it settles on is what readiness and the row use.
  if (run.readyAt !== null) return
  // Read from a small window instead of the chunk alone: a URL split across two pipe chunks
  // holds no port in either half.
  run.scanWindow = ((run.scanWindow ?? '') + text).slice(-SCAN_TAIL)
  const detected = detectPort(run.scanWindow)
  if (detected !== null && detected !== run.port) {
    run.port = detected
    startReadinessWatch(run, detected)
  }
}

/**
 * The gate: a tiny Node program a run starts as, waiting for the Host's go-ahead.
 *
 * It exists so that the job can be made before anything the command spawns exists. The
 * pid is jailed while the gate sits still, then the gate file is written and the gate
 * starts the real command; every process after that inherits the job at creation.
 * The command arrives as argv[1], so the record's pid+command check can still read it.
 */
const GATE_SOURCE = [
  "const { existsSync } = require('node:fs')",
  "const { spawn } = require('node:child_process')",
  'const gate = process.env.SLIM_WORKBENCH_GATE',
  'const command = process.argv[1]',
  'const start = () => {',
  '  if (!existsSync(gate)) { setTimeout(start, 10); return }',
  "  const child = spawn(command, { shell: true, stdio: 'inherit', windowsHide: true })",
  "  child.on('exit', (code, signal) => process.exit(code === null ? (signal ? 1 : 0) : code))",
  "  child.on('error', () => process.exit(1))",
  '}',
  'start()',
].join('\n')

/**
 * Start one entry's command.
 * @param {unknown} input the request body: `{ id }`.
 * @param {{ defaultProjectPath: string, node?: object }} context host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, state }` or `{ ok: false, code, message }`.
 */
export async function startEntry(input, context) {
  const id = firstText(input?.id)
  if (id === undefined) return { ok: false, code: 'invalid-id', message: 'an id is required' }
  const entry = readEntries().find((candidate) => candidate.id === id)
  if (entry === undefined) return { ok: false, code: 'unknown-entry', message: `no launcher has the id ${id}` }
  const current = runs.get(id)
  if (isRunLive(current)) {
    return { ok: false, code: 'already-running', message: `"${entry.name}" is already running` }
  }
  // A second window, or a host that has not adopted yet, would otherwise start a duplicate
  // server for the same entry — and duplicates are exactly what makes ports climb. The
  // record on disk is the only place both processes can see each other.
  const stored = (readDocument().runs ?? []).find((one) => one.id === id)
  if (stored !== undefined && typeof stored.pid === 'number' && isPidAlive(stored.pid)) {
    await adoptRuns()
    if (isRunLive(runs.get(id))) {
      return {
        ok: false,
        code: 'already-running',
        message: `"${entry.name}" 已经在跑（pid ${stored.pid}，可能是另一个窗口或上一次运行留下的）：先点「停止」，或刷新面板接管它`,
      }
    }
  }
  if (!isDirectory(entry.projectPath)) {
    return { ok: false, code: 'missing-directory', message: `the directory does not exist: ${entry.projectPath}` }
  }
  const command = commandOf(entry)
  if (command === '') {
    return { ok: false, code: 'invalid-command', message: 'this entry has no command to run' }
  }

  const facts = await projectFacts(entry.projectPath)
  if (entry.kind === 'script' && facts.hasPackageJson && facts.parsed
    && entry.script !== null && !facts.scripts.some((candidate) => candidate.name === entry.script)) {
    return { ok: false, code: 'script-missing', message: `package.json 里没有脚本 ${entry.script}，请重新选择` }
  }
  // A busy port is not a refusal: a dev server that can move takes the next one by itself,
  // and the port it settles on is learned from its output (see `onOutput`).

  const env = { ...process.env }
  // A Spring profile travels as an environment variable, so the same setting works
  // for spring-boot:run, bootRun, a fat jar, and a hand-written command.
  if (entry.stack === 'backend' && entry.profile !== null) env.SPRING_PROFILES_ACTIVE = entry.profile
  let nodeDirectory = null
  if (entry.nodeVersion !== null && typeof context.node?.directory === 'function') {
    const resolved = context.node.directory(entry.nodeVersion)
    if (resolved?.exists === true) {
      nodeDirectory = resolved.directory
      // Windows keeps `Path` in process.env, not `PATH`: writing a second key would
      // leave the original (unpinned) entry to win or lose by accident of ordering.
      const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
      env[pathKey] = `${nodeDirectory}${path.delimiter}${env[pathKey] ?? ''}`
    } else {
      // The panel disables Start for this case; refusing here too keeps the promise off
      // the browser. A machine with no version manager at all is different: there the pin
      // simply cannot apply, and the run proceeds on the system default with a notice.
      const manager = typeof context.node.install === 'function' ? context.node.install() : null
      if (manager !== null && manager.available === true) {
        return {
          ok: false,
          code: 'node-missing',
          message: `锁定版本 v${entry.nodeVersion} 没装在这台机器上：先安装它，或改回跟随工作台`,
        }
      }
    }
  }

  // A pinned version prepends its own directory to PATH, and a half-installed version holds
  // nothing but node.exe in it — which makes `npm` vanish from the whole command. That used
  // to reach the user as a bare "not recognized"; ask before spawning instead.
  if (entry.kind === 'script' && entry.stack === 'frontend' && entry.pm !== null) {
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    if (findProgram(entry.pm, env[pathKey], env) === null) {
      const where = nodeDirectory === null
        ? '这台机器的 PATH 里找不到它'
        : `锁定的 v${entry.nodeVersion} 目录里没有它（${nodeDirectory}），PATH 上也找不到`
      return {
        ok: false,
        code: 'tool-missing',
        message: nodeDirectory === null
          ? `${where} ${entry.pm}：先安装它，或把这一条改成别的包管理器`
          : `${where} ${entry.pm} —— 这个 Node 版本装得不完整（nvm 里可能只有 node.exe）：重装该版本，或把这一条改成跟随工作台`,
      }
    }
  }

  const run = {
    child: null,
    pid: null,
    // Recorded with the run so a stop can tell our command from a later owner of the pid.
    command,
    startedAt: Date.now(),
    endedAt: null,
    code: null,
    stopped: false,
    log: createLog(),
    port: entry.port,
    readyAt: null,
    url: null,
    lanUrl: null,
    actualNode: null,
    readyTimer: null,
    readyBudget: entry.stack === 'backend' ? READY_TIMEOUT_BACKEND_MS : READY_TIMEOUT_MS,
  }
  // A run starts as the gate (GATE_SOURCE), not as its command: the job has to exist before
  // anything the command spawns does. The gate is jailed alone, then let through.
  const gateDirectory = mkdtempSync(path.join(os.tmpdir(), 'slim-workbench-run-'))
  const gateFile = path.join(gateDirectory, 'go')
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
  const gateRuntime = findProgram('node', env[pathKey] ?? '', env) ?? 'node'
  let child
  try {
    child = spawn(gateRuntime, ['-e', GATE_SOURCE, command], {
      cwd: entry.projectPath,
      windowsHide: true,
      // POSIX: lead a process group so stopping reaches the whole tree (§ terminate).
      // Windows has taskkill /T instead, and ignores this option.
      detached: process.platform !== 'win32',
      env: { ...env, SLIM_WORKBENCH_GATE: gateFile },
    })
  } catch (error) {
    try {
      rmSync(gateDirectory, { recursive: true, force: true })
    } catch {
      // Temp files only.
    }
    return {
      ok: false,
      code: 'spawn-failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  run.child = child
  run.pid = child.pid ?? null
  runs.set(id, run)
  appendLog(run.log, `[launcher] ${command} in ${entry.projectPath}\n`)
  if (nodeDirectory !== null) appendLog(run.log, `[launcher] node from ${nodeDirectory}\n`)
  // Put the tree in a job before it has time to fan out, and write the pid down: the job
  // kills it if this host dies, the record lets the next host recognise it if the job did
  // not exist (macOS, Linux, or a keeper that could not start).
  rememberRunRecord(entry, run)
  const removeGate = () => {
    try {
      rmSync(gateDirectory, { recursive: true, force: true })
    } catch {
      // A temp folder that refuses to go is only untidy.
    }
  }
  // Open the gate only after the keeper answered: the run has no child until then, so the
  // job takes the gate alone and the command inherits it.
  const openGate = (jailed) => {
    run.jailed = jailed
    if (jailed) appendLog(run.log, `[launcher] job ${run.pid} holds the whole tree\n`)
    try {
      writeFileSync(gateFile, 'go')
    } catch {
      // A gate that cannot open leaves a run with no output; its exit is still reported.
    }
  }
  // The gate is the one process to name: it has no child of its own yet (a console host is
  // the system's, not ours, and must not be listed — a child that joins the job first
  // would make its parent impossible to add). Everything the gate starts later inherits.
  void keeper.jail(run.pid).then(openGate, () => { openGate(false) })

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => { onOutput(run, String(chunk)) })
  // Announcements reach stderr too (webpack, Gradle, anything using a progress line).
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk) => { onOutput(run, String(chunk)) })
  child.on('error', (error) => {
    appendLog(run.log, `\n[launcher] ${error.message}\n`)
    run.child = null
    run.endedAt = Date.now()
    run.code = -1
    forgetRunRecord(id)
    removeGate()
    if (run.readyTimer !== null) {
      clearInterval(run.readyTimer)
      run.readyTimer = null
    }
  })
  child.on('exit', (code, signal) => {
    appendLog(run.log, `\n[launcher] exited: ${code === null ? signal ?? 'unknown' : `code ${code}`}\n`)
    run.child = null
    run.endedAt = Date.now()
    run.code = code ?? -1
    forgetRunRecord(id)
    removeGate()
    if (run.readyTimer !== null) {
      clearInterval(run.readyTimer)
      run.readyTimer = null
    }
  })

  // The version actually in effect proves the loop back to the Node.js system.
  execFile('node', ['--version'], { cwd: entry.projectPath, env, windowsHide: true, timeout: 15000 }, (error, stdout) => {
    const reported = firstText(error === null ? stdout : '')
    if (reported !== undefined) run.actualNode = reported.replace(/^v/i, '')
  })

  if (entry.port !== null) startReadinessWatch(run, entry.port)
  return { ok: true, state: await readLauncherState(context) }
}

/**
 * Stop one entry's process tree.
 * @param {unknown} input the request body: `{ id }`.
 * @param {{ defaultProjectPath: string, node?: object }} [context] host-supplied facts.
 * @returns {Promise<object>} `{ ok: true, state? }` or `{ ok: false, code, message }`.
 */
export async function stopEntry(input, context) {
  const id = firstText(input?.id)
  if (id === undefined) return { ok: false, code: 'invalid-id', message: 'an id is required' }
  const run = runs.get(id)
  if (!isRunLive(run)) {
    return { ok: false, code: 'not-running', message: 'that launcher is not running' }
  }
  const port = run.port
  const outcome = await terminate(run)
  if (!outcome.clean) {
    // Something survived the kill. Saying "stopped" here would be the exact lie this bug
    // was made of, so the row stays — and stays stoppable — and the record stays on disk
    // so the next start can adopt whatever is left.
    run.orphan = true
    run.stopped = false
    run.endedAt = null
    run.pid = outcome.survivors[0] ?? run.pid
    const entry = readEntries().find((candidate) => candidate.id === id)
    if (entry !== undefined) rememberRunRecord(entry, run)
    return {
      ok: false,
      code: 'still-running',
      message: `还有 ${outcome.survivors.length} 个进程没退出（pid ${outcome.survivors.slice(0, 4).join(', ')}），端口 ${port ?? '—'} 可能仍被占用；这一条已保留，可以再点一次「停止」`,
      state: context === undefined ? undefined : await readLauncherState(context),
    }
  }
  // Forget the run entirely: a stopped entry reports no url, port, output, or Node
  // version — only what is stored on the entry itself.
  runs.delete(id)
  forgetRunRecord(id)
  return context === undefined
    ? { ok: true }
    : { ok: true, state: await readLauncherState(context) }
}

/**
 * Inspect one project directory, read-only, for the entry form.
 * @param {unknown} input `{ dir, fresh }` from the query string or a body.
 * @returns {Promise<object>} the facts, or `{ ok: false, code, message }`.
 */
export async function inspectProject(input) {
  const directory = firstText(input?.dir ?? input?.directory)
  if (directory === undefined) return { ok: false, code: 'invalid-directory', message: 'dir is required' }
  if (!path.isAbsolute(directory)) {
    return { ok: false, code: 'invalid-directory', message: `the directory must be an absolute path: ${directory}` }
  }
  // `fresh` is what the editor sends: the user asked to see this folder as it is now.
  const facts = await projectFacts(directory, input?.fresh === true)
  return { ok: true, ...facts }
}

/**
 * The last lines one run printed, for the panel's log view.
 *
 * The ring buffer keeps {@link LOG_LIMIT} bytes per run, but a row only shows its last
 * line; this is where the rest becomes reachable without a terminal.
 * @param {string} id entry id.
 * @param {number} [lines] how many lines to return, clamped to the ceiling.
 * @returns {{ running: boolean, status: string, text: string, truncated: boolean } | null} the tail, or null when this process never ran the entry.
 */
export function readRunLog(id, lines = LOG_VIEW_LINES) {
  const run = runs.get(id)
  if (run === undefined) return null
  const wanted = Number.isFinite(lines) ? Math.min(LOG_VIEW_LINES_MAX, Math.max(1, Math.trunc(lines))) : LOG_VIEW_LINES
  const total = stripAnsi(run.log.chunks.join('')).split('\n').length
  return {
    running: isRunLive(run),
    status: isRunLive(run) ? 'running' : run.stopped ? 'stopped' : 'exited',
    text: logLines(run.log, wanted, false),
    truncated: total > wanted,
  }
}

/**
 * Stop every run, for plugin disposal.
 *
 * The records are dropped afterwards, so a reloaded plugin starts from nothing
 * rather than from a half-remembered run.
 * @returns {void}
 */
export function stopAll() {
  for (const run of runs.values()) {
    if (!isRunLive(run)) continue
    void terminate(run)
  }
  runs.clear()
  forgetAllRunRecords()
}

/**
 * Forget every run record in one write.
 *
 * A normal unload stops everything too, so leaving the records behind would tell the next
 * start that pids are running when they are not.
 * @returns {void}
 */
function forgetAllRunRecords() {
  serialize(async () => {
    const document = readDocument()
    if (document.runs.length === 0) return
    writeDocument({ ...document, runs: [] })
  }).catch(() => {
    // A stale record is dropped by the next reconcile anyway.
  })
}

/**
 * Start the job keeper ahead of the first run.
 *
 * Its first start compiles a C# helper (~0.6 s on a warm machine, longer on a cold one).
 * A shell like `pnpm run dev` builds its whole shim chain faster than that, and job
 * membership is inherited at creation — so starting the keeper when the plugin mounts is
 * what keeps the first run's tree inside the job. The answer is not awaited by anyone.
 * @returns {void}
 */
export function warmKeeper() {
  void keeper.warm()
}

/**
 * Stop the job keeper for good, for plugin disposal.
 *
 * Closing its stdin closes every job it holds, which kills the trees a normal stop may have
 * missed — the same mechanism that cleans up when this host dies without warning.
 * @returns {Promise<void>} settles once it is gone.
 */
export function disposeKeeper() {
  return keeper.dispose()
}

/**
 * The pure helpers, for the test suite only.
 *
 * Nothing in the plugin reads this object: `index.js` imports the operations above,
 * and the browser talks to them over the routes. It exists so `test/` can exercise the
 * parsing and validation rules without a Host, a shell, or a project on disk.
 */
export const internals = {
  buildProgramOf,
  commandOf,
  detectPort,
  findProgram,
  inspectBackend,
  logLines,
  logTail,
  normalizeEntry,
  normalizePort,
  normalizePriority,
  normalizeVersion,
  readGit,
  stripAnsi,
  validateEntry,
}
