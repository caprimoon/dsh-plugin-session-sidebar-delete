// session-sidebar-delete: delete one session from its sidebar row menu (Host half).
//
//   POST /__dsh/session-sidebar-delete  - HTTP endpoint for the client dialog
//
// This plugin is a deliberately THIN slice of
// @liuyu-f/dsh-plugin-session-cascade-delete (MIT): it keeps the deletion
// engine and the sidebar menu row, and drops the two entry points that made the
// original feel oversized — the conversation-header danger button and the
// `session_delete` agent tool. A Host half with no tool registration means no
// model-facing surface: the endpoint below is the only caller.
//
// Deleting a session is out-of-band maintenance in the current Harness: the
// session-persistence seam ships NO deletion API ("Nothing deletes session
// files"), so this plugin performs the whole chain and keeps the LIVE storage
// services in step with the filesystem. The order is the load-bearing part:
//
//   1. stop a live agent that still owns the session (cancel + bounded wait);
//   2. flush the live session, then detach its live entry from the session
//      store and its agent entry from the agent registry. Detaching emits
//      `session/disposed`, which drains and closes the persistence write
//      handle and makes the projection cache publish its final row; removing
//      the registry entry keeps the session out of every live list;
//   3. resolve the artifact through sessionPersistence.locate() and remove the
//      session directory, every id spelling, and the project directory once it
//      is empty;
//   4. sweep until the detached write path has released the directory, and
//      refuse to continue while anything survives;
//   5. only once the log is confirmed gone, drop the projection-cache row —
//      live domain row AND its on-disk document — and the workspace accounting
//      (`sessionIds`, plus archive/pin membership through the registry's own
//      methods when it exposes them);
//   6. announce `api-session/removed` for both id spellings. The detached
//      session already makes the controller announce the canonical one; this
//      covers the other spelling and a composition that missed the detach.
//
// A session may OWN subagent sessions (`ctx.subagents.listDescendants`). They
// are deleted FIRST, deepest-first, because a removed parent leaves them on
// disk with a `parentSession` that no longer resolves: still listed, unreachable
// through their lineage, and impossible to reach as a group again. Fork
// branches (`isSeeded: true`) are NOT descendants and are never touched.
//
// ESM module format (cordis bundle rule): named exports apply/name.
//
// The package deliberately imports NOTHING: a profile-installed bundle links
// into the profile directory, whose node_modules holds only profile-installed
// packages, so a Harness package import would fail to resolve.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const name = 'session-sidebar-delete'

const SESSION_ID_RE = /^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const ROUTE_PATH = '/__dsh/session-sidebar-delete'

class DeleteError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'DeleteError'
    this.status = status
  }
}

// --- configuration ----------------------------------------------------------

// No `Config` export, deliberately: the Cordis loader validates a row's raw
// `config` through a schema, and the Harness Config surface only projects a
// *native* schemastery schema, which requires importing a schema package that a
// profile-installed bundle cannot resolve. The one tunable value is therefore
// read defensively from the row's raw `config`, which reaches `apply()`
// unvalidated. Without it the profile's session root is used.

// `sessionPersistence.locate()` is the primary path source; this root is only
// the fallback sweep for a backend that cannot name its own artifacts.
function configuredRoot(config) {
  const configured = typeof config?.sessionsRoot === 'string' ? config.sessionsRoot.trim() : ''
  if (configured) return configured
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'sessions')
}

// --- id and path helpers ----------------------------------------------------

// A session id names one store slot but appears in more than one spelling:
// the header id is `session-<uuid>` on the current backend, while older
// workspace records and caches stored the raw uuid. Clean every spelling.
function sessionIdVariants(sessionId) {
  const variants = new Set([sessionId])
  const tail = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : sessionId
  if (!sessionId.startsWith('session-') && SESSION_ID_RE.test(sessionId)) variants.add(`session-${sessionId}`)
  if (tail && SESSION_ID_RE.test(tail)) {
    variants.add(tail)
    variants.add(`session-${tail}`)
  }
  return [...variants]
}

function projectDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name))
  } catch {
    return []
  }
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

// Every on-disk session directory for `sessionId` under `root`, for both id
// spellings. The backend encodes the id to one safe path segment; scanning the
// project directories keeps this independent of that encoding without ever
// re-deriving a workspace slug.
function findSessionDirs(root, sessionId) {
  const variants = sessionIdVariants(sessionId)
  const found = []
  for (const project of projectDirs(root)) {
    for (const variant of variants) {
      const candidate = path.join(project, variant)
      if (isDirectory(candidate) && !found.includes(candidate)) found.push(candidate)
    }
  }
  return found
}

function removeSessionDirs(root, sessionId) {
  const dirs = findSessionDirs(root, sessionId)
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* the verification sweep below reports what survived */
    }
  }
  // A project directory is named after the workspace and exists for as long as
  // the workspace has sessions; once the last session is gone it is an empty
  // husk that only shows up in a listing. Prune it, never the root itself.
  // Sweeping the project directories themselves — not just the parents of the
  // session directories found above — is what makes this fire on the LAST
  // session of a workspace, the only case where the project actually empties.
  for (const project of projectDirs(root)) {
    try {
      if (fs.readdirSync(project).length === 0) fs.rmSync(project, { recursive: true, force: true })
    } catch {
      /* already gone */
    }
  }
  return dirs.length > 0
}

// The exact artifact directory: the log's own parent.
//
// `stat(id)` is the PUBLIC way to name a session's artifact — the snapshot
// carries an optional `location` (artifact kind plus the absolute path of the
// stored log), and that path's parent is the per-session directory. It is
// asynchronous and reports nothing for a session that never materialized, so
// two fallbacks follow:
//
//   * `locate(header)` — the JSONL backend's path helper, kept ONLY as a
//     compatibility fallback. It used to be a public refusal-diagnostics hook;
//     current releases demote it to a method-internal helper (TS `private`,
//     still a prototype method at runtime). Depending on it alone would tie
//     deletion to an unsupported detail.
//   * `findSessionDirs()` — the root sweep, for a backend that names no
//     artifacts at all.
//
// None of these touches a live session's files beyond naming its directory.
async function dirsFromPersistence(persistence, meta) {
  if (!persistence || !meta || meta.id === undefined) return []
  if (typeof persistence.stat === 'function') {
    try {
      const snapshot = await persistence.stat(meta.id)
      const location = snapshot && snapshot.location
      if (location && typeof location.path === 'string' && location.path) return [path.dirname(location.path)]
    } catch {
      /* a session that was never materialized has no location */
    }
  }
  if (typeof persistence.locate === 'function') {
    try {
      const location = persistence.locate(meta)
      if (location && typeof location.path === 'string' && location.path) return [path.dirname(location.path)]
    } catch {
      /* unsupported backend: the root sweep still applies */
    }
  }
  return []
}

// --- live session helpers ---------------------------------------------------

// Whether two ids name the same session, across both spellings.
function idsReferToSameSession(left, right) {
  const leftVariants = new Set(sessionIdVariants(left))
  return sessionIdVariants(right).some((variant) => leftVariants.has(variant))
}

// Resolve the stored header for a session: a live session first, then the cold
// query corpus. The header is what `locate` needs and what identifies the
// lifecycle (and hence the artifact) to remove.
//
// ⚠️ Match ACROSS BOTH ID SPELLINGS, never with raw string equality. The two
// spellings are in live use for the same session: `process.env.DSH_SESSION_ID`
// is the RAW uuid while the persisted header id is the `session-<uuid>` form —
// and individual backends have been seen on either side. An exact comparison
// therefore finds nothing, which silently disables everything downstream of it.
async function resolveHeader(ctx, sessionId, signal) {
  const sessions = ctx.get('sessions')
  const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  if (live !== undefined) return live.header
  const query = ctx.get('sessionQuery')
  if (query && typeof query.listSessions === 'function') {
    try {
      const records = await query.listSessions(signal)
      const match = records.find((record) => typeof record?.header?.id === 'string' && idsReferToSameSession(record.header.id, sessionId))
      if (match !== undefined) return match.header
      // A live session can also be found by trying the other spelling.
      const alt = sessionIdVariants(sessionId).find((variant) => variant !== sessionId)
      if (alt !== undefined && sessions && typeof sessions.get === 'function') {
        const other = sessions.get(alt)
        if (other !== undefined) return other.header
      }
    } catch {
      /* a failed cold read is not fatal: the root sweep still applies */
    }
  }
  return undefined
}

// Stop a live agent before its session disappears. `cancel` is synchronous and
// the wait is time-boxed, so a wedged driver never blocks the deletion.
//
// ⚠️ Look the agent up by ENUMERATING live agents, not with `agents.get(id)`:
// that is an exact-key lookup keyed by the canonical spelling, so a caller
// holding the other spelling gets a silent miss — and skipping the stop is
// exactly what lets a live session's in-flight writes land on the log AFTER the
// removal and re-create it.
function liveAgentFor(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (!agents || typeof agents.list !== 'function') return undefined
  let all
  try {
    all = agents.list()
  } catch {
    return undefined
  }
  for (const agent of Array.isArray(all) ? all : []) {
    if (!agent || typeof agent !== 'object') continue
    const candidates = [agent.id, agent.session && agent.session.id]
    if (candidates.some((candidate) => typeof candidate === 'string' && idsReferToSameSession(candidate, sessionId))) return agent
  }
  return undefined
}

async function stopAgentIfRunning(ctx, sessionId) {
  const agent = liveAgentFor(ctx, sessionId)
  if (agent === undefined) return false
  try {
    if (typeof agent.cancel === 'function') agent.cancel({ kind: 'user' })
  } catch {
    /* already settling */
  }
  if (typeof agent.whenIdle !== 'function') return true
  let timer
  try {
    return await Promise.race([
      Promise.resolve(agent.whenIdle()).then(() => true, () => false),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), 15000)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// Ask the store for a durability checkpoint on a session that is still live.
//
// The boolean is "did at least one `session/flush` durability listener
// participate" (`dsh-session`'s `flush(session)`), so `false` is NOT a failure:
// it means this composition registered no listener. A throw is caught here
// because the deletion proceeds either way — the removal is what matters.
async function flushLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.get !== 'function' || typeof sessions.flush !== 'function') return false
  const session = liveSessionFor(ctx, sessionId)
  if (session === undefined) return false
  try {
    await sessions.flush(session)
    return true
  } catch {
    /* deletion proceeds and removes the log anyway */
  }
  return false
}

// A live session and a live agent are entries in their owning service's `store`
// map, and each entry carries the teardown the owning lifecycle would run:
// `SessionStore.enter()` installs `entry.detach()`, `AgentRegistry.enter()`
// installs the registry removal (`detachEntered`). Removing both entries is
// what stops them from outliving their deleted log: `session/disposed` drains
// and closes the persistence write handle, the projection cache commits its
// final row (which this plugin then deletes), and the session controller tells
// the UI to drop the row.
//
// Stopping the turn alone is not enough: a cancelled but still-registered
// agent keeps the session in `sessions.list()` and can publish one more cache
// row after the filesystem sweep.
function storeEntry(service, sessionId) {
  const store = service && service.store
  if (!(store instanceof Map)) return undefined
  for (const [key, entry] of store) {
    const id = entry && typeof entry.id === 'string' ? entry.id : key
    if (typeof id === 'string' && idsReferToSameSession(id, sessionId)) return entry
  }
  return undefined
}

function detachSessionEntry(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const entry = storeEntry(sessions, sessionId)
  if (entry === undefined) return false
  try {
    if (typeof entry.detach === 'function') {
      entry.detach()
      return true
    }
    if (typeof sessions.detachEntered === 'function') {
      sessions.detachEntered(entry)
      return true
    }
  } catch {
    /* the report states whether the entry left the live store */
  }
  return false
}

function detachAgentEntry(ctx, sessionId) {
  const agents = ctx.get('agents')
  const entry = storeEntry(agents, sessionId)
  if (entry === undefined) return false
  try {
    if (typeof agents.detachEntered === 'function') {
      agents.detachEntered(entry)
      return true
    }
    if (typeof entry.detach === 'function') {
      entry.detach()
      return true
    }
  } catch {
    /* best effort: the session detach already removed it from every list */
  }
  return false
}

function warn(ctx, message) {
  try {
    if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`session-sidebar-delete: ${message}`)
  } catch {
    /* diagnostics must never break the operation */
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// --- derived-state cleanup --------------------------------------------------

// The projection cache keeps one document per session on disk; clearing only
// the live domain would leave that document behind, and a later cache read
// could serve a deleted session's rows.
function projectionDirectory() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'storages', 'session_projcache', 'sessions')
}

function projectionFileNames(sessionId) {
  let names = []
  try {
    names = fs.readdirSync(projectionDirectory())
  } catch {
    return []
  }
  const variants = sessionIdVariants(sessionId)
  return names.filter((entry) => variants.some((variant) => entry === `${variant}.json` || entry.startsWith(`${variant}.json.bak.`)))
}

function removeProjectionFiles(sessionId) {
  const dir = projectionDirectory()
  let removed = 0
  for (const entry of projectionFileNames(sessionId)) {
    try {
      fs.rmSync(path.join(dir, entry), { force: true })
      removed++
    } catch {
      /* held open or already gone */
    }
  }
  return removed
}

function projectionFilesPresent(sessionId) {
  return projectionFileNames(sessionId).length > 0
}

function safeGlobalRead(registry) {
  try {
    const state = registry.global.get()
    return state && typeof state === 'object' ? state : undefined
  } catch {
    return undefined
  }
}

// Drop the session's derived rows through the opened domain facilities (the
// authoritative in-memory state), so a later flush cannot republish a stale
// row. Every id spelling is cleaned because cache and workspace records may
// use either spelling.
//
// Archive and pin membership go through `workspaceRegistry`'s public methods
// when it exposes them, so the registry's own cache and the durable global
// state stay in step; the direct global write is the fallback for a profile
// without that service. Workspace membership has no public removal API at all,
// so that one write goes to the live table and is reported as degraded when it
// throws instead of failing silently.
async function stripStorageDomains(ctx, sessionId) {
  const result = { projection: false, workspace: false, archive: false, pin: false, degraded: [] }
  const domains = ctx.get('storageDomain')
  if (!domains || typeof domains.get !== 'function') return result
  const variants = sessionIdVariants(sessionId)
  const held = (list) => Array.isArray(list) && variants.some((variant) => list.includes(variant))

  const cache = domains.get('session_projcache')
  if (cache && typeof cache.table === 'function') {
    try {
      const sessions = cache.table('sessions')
      for (const variant of variants) {
        if (sessions.get(variant) !== undefined) {
          await sessions.delete(variant)
          result.projection = true
        }
      }
    } catch (error) {
      result.degraded.push({ step: 'projection-row', detail: String(error?.message ?? error) })
    }
  }

  const registry = domains.get('workspace')
  if (!registry || typeof registry.table !== 'function') {
    return result
  }

  const global = registry.global && typeof registry.global.get === 'function' ? safeGlobalRead(registry) : undefined
  const wasArchived = global !== undefined && held(global.archivedSessionIds)
  const wasPinned = global !== undefined && held(global.pinnedSessionIds)

  try {
    const workspaces = registry.table('workspaces')
    for (const [workspaceId, record] of workspaces.entries()) {
      if (!record || !held(record.sessionIds)) continue
      const kept = record.sessionIds.filter((id) => !variants.includes(id))
      if (kept.length === record.sessionIds.length) continue
      await workspaces.put(workspaceId, { ...record, sessionIds: kept })
      result.workspace = true
    }
  } catch (error) {
    const detail = String(error?.message ?? error)
    warn(ctx, `could not remove workspace membership: ${detail}`)
    result.degraded.push({ step: 'workspace-membership', detail })
  }

  const workspaceRegistry = ctx.get('workspaceRegistry')
  const canUnarchive = workspaceRegistry !== undefined && typeof workspaceRegistry.unarchiveSession === 'function'
  const canUnpin = workspaceRegistry !== undefined && typeof workspaceRegistry.unpinSession === 'function'

  for (const variant of variants) {
    if (wasArchived && canUnarchive) {
      try {
        await workspaceRegistry.unarchiveSession(variant)
        result.archive = true
      } catch (error) {
        result.degraded.push({ step: 'archive-membership', detail: String(error?.message ?? error) })
      }
    }
    if (wasPinned && canUnpin) {
      try {
        await workspaceRegistry.unpinSession(variant)
        result.pin = true
      } catch (error) {
        result.degraded.push({ step: 'pin-membership', detail: String(error?.message ?? error) })
      }
    }
  }

  // Direct global writes only for what the registry could not own, so a stale
  // id can never survive as an archived or pinned ghost.
  const needsArchive = wasArchived && !result.archive
  const needsPin = wasPinned && !result.pin
  if ((needsArchive || needsPin) && registry.global && typeof registry.global.set === 'function' && global !== undefined) {
    try {
      const next = { ...global }
      if (needsArchive) {
        next.archivedSessionIds = global.archivedSessionIds.filter((id) => !variants.includes(id))
        result.archive = true
      }
      if (needsPin) {
        next.pinnedSessionIds = global.pinnedSessionIds.filter((id) => !variants.includes(id))
        result.pin = true
      }
      await registry.global.set(next)
    } catch (error) {
      const detail = String(error?.message ?? error)
      warn(ctx, `could not clean archive/pin sets: ${detail}`)
      if (needsArchive) result.degraded.push({ step: 'archive-membership', detail })
      if (needsPin) result.degraded.push({ step: 'pin-membership', detail })
    }
  }

  return result
}

// Tell every connected Client that this session is gone.
//
// The Host does exactly this from `session/disposed`; deleting files never
// disposes a session, so a plugin that removes state itself must emit it.
// Without the event a running UI keeps the row: the client list only re-reads
// on a rebuilt connection and preserves unchanged rows across a re-read, so the
// removed row has to be learned explicitly.
function publishRemoved(ctx, sessionId) {
  if (typeof ctx.emit !== 'function') return
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      ctx.emit.call(ctx, 'api-session/removed', variant)
    } catch (error) {
      warn(ctx, `could not announce the removal of ${variant}: ${String(error?.message ?? error)}`)
    }
  }
}

// --- subagent tree ----------------------------------------------------------

// The sessions a session owns through the subagent catalog, deepest-first.
//
// `subagents.listDescendants(root)` walks ONLY that root's reachable parent
// catalogs, in pre-order, without loading or resuming an Agent; each row
// carries its catalog `parentId` and `depth`. It is therefore scoped to ONE
// session's subagent tree — never the profile's whole session list.
//
// Diagnostic rows (a corrupt, unsupported or unavailable child catalog) are not
// sessions — they are returned separately so the delete can report what could
// not be discovered.
//
// Ancestors are deliberately NOT returned: a child may never be deleted through
// its parent's tree.
async function collectDescendants(ctx, rootSessionId, signal) {
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function') {
    return { ok: false, reason: 'ctx.subagents.listDescendants is unavailable in this composition', list: [], diagnostics: [] }
  }
  let rows
  try {
    rows = await subagents.listDescendants(rootSessionId, signal)
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), list: [], diagnostics: [] }
  }
  const list = []
  const diagnostics = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'diagnostic') {
      diagnostics.push({ id: String(row.id ?? ''), reason: String(row.reason ?? 'unknown') })
      continue
    }
    if (row.kind !== 'child' || typeof row.id !== 'string' || row.id.length === 0) continue
    list.push({ sessionId: row.id, depth: Number.isFinite(row.depth) ? row.depth : 0, parentId: typeof row.parentId === 'string' ? row.parentId : null })
  }
  list.sort((a, b) => b.depth - a.depth)
  return { ok: true, reason: null, list, diagnostics }
}

// WHY THERE IS NO "header names a parent" SWEEP.
//
// Earlier revisions of the upstream plugin tried to catch a child the catalog
// had dropped by scanning every known session for one whose header
// `parentSession` pointed at the target. That heuristic is wrong, and it cost
// real data:
//
//   * THREE KINDS OF SESSION LOOK ALIKE IN A HEADER. A real **subagent**
//     (`origin: 'subagent'`, owned by the parent, unreachable once the parent is
//     gone); a **fork branch** (`isSeeded: true`, no `origin` — an INDEPENDENT
//     user-facing session created by "branch from here", whose header names the
//     source session); and a session that merely records a resume or re-parent.
//     Deleting one branch therefore deleted its siblings as well.
//   * THE SPELLINGS DO NOT EVEN LINE UP. A header id may be `session-<uuid>`
//     while the `parentSession` it is compared against is the bare uuid (or the
//     other way round), so a raw-string comparison never matches — the sweep
//     was both unreliable and, when spellings did line up, over-broad.
//
// The subagent catalog is the authority for what a session owns. Answering
// "what does this session own?" any other way means GUESSING about a
// destructive operation. A child the catalog cannot name is left on disk as an
// orphan row the operator can delete by id — strictly better than deleting a
// session that was never a child.

// Is this session still held by this process (and therefore the one the user
// may be looking at right now)?
//
// ⚠️ DO NOT LOOK IT UP WITH `sessions.get(id)`. The store is keyed by the
// canonical spelling, which is NOT the spelling the caller holds and not even
// consistently the spelling on disk: the header id of a root/branch session is
// `session-<uuid>` while a subagent's is a bare uuid, and a persisted directory
// can carry the other form. Enumerating `sessions.list()` and comparing across
// spellings is the only lookup that answers for every case; an exact-key `get`
// silently reports "not live" for a session that IS live, which would skip both
// the stop and the checkpoint.
function liveSessionFor(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (!sessions || typeof sessions.list !== 'function') return undefined
  let all
  try {
    all = sessions.list()
  } catch {
    return undefined
  }
  for (const session of Array.isArray(all) ? all : []) {
    if (!session || typeof session !== 'object') continue
    const candidates = [session.id, session.header && session.header.id]
    if (candidates.some((candidate) => typeof candidate === 'string' && idsReferToSameSession(candidate, sessionId))) return session
  }
  return undefined
}

// --- core delete ------------------------------------------------------------

// Delete ONE session's artifacts and accounting, leaving the grouping
// accounting last. Returns a report; throws only for a partial filesystem
// removal or a session that does not exist.
async function purgeOne(ctx, raw, { config, signal } = {}) {
  const root = configuredRoot(config)
  const persistence = ctx.get('sessionPersistence')

  // Resolve the artifact BEFORE stopping anything: a live session's header is
  // the only reliable source, and the cold corpus is cheapest while the log
  // still exists.
  const header = await resolveHeader(ctx, raw, signal)
  const exactDirs = new Set(await dirsFromPersistence(persistence, header))

  // Stop the turn, checkpoint it, then release both live entries. The release
  // is what closes the persistence write handle (through `session/disposed`)
  // and empties the live session list; deleting files while the entries stayed
  // registered is what let a stopped session keep publishing a cache row.
  const wasLive = liveSessionFor(ctx, raw) !== undefined || liveAgentFor(ctx, raw) !== undefined
  const stopped = await stopAgentIfRunning(ctx, raw)
  const flushed = await flushLiveSession(ctx, raw)
  const sessionDetached = detachSessionEntry(ctx, raw)
  const agentDetached = detachAgentEntry(ctx, raw)

  // `session/disposed` listeners are asynchronous: the persistence backend
  // drains and closes its writer, and the projection cache writes its final
  // row. Give both a turn before removing what they touch.
  if (sessionDetached) {
    for (let attempt = 0; attempt < 40 && liveSessionFor(ctx, raw) !== undefined; attempt++) await sleep(25)
    await sleep(150)
  }

  const removeAll = () => {
    let removed = false
    for (const dir of exactDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
        removed = true
      } catch {
        /* the verification below reports what survived */
      }
    }
    return removeSessionDirs(root, raw) || removed
  }

  // The detach path may still be draining, so retry until the directory is
  // gone; a write handle that has not closed yet keeps the file locked on
  // Windows for a few turns.
  let dirRemoved = false
  for (let attempt = 0; attempt < 20; attempt++) {
    dirRemoved = removeAll() || dirRemoved
    const survivors = [...exactDirs].filter(isDirectory)
    if (survivors.length === 0 && findSessionDirs(root, raw).length === 0) break
    await sleep(150)
  }

  const leftovers = [...new Set([...[...exactDirs].filter(isDirectory), ...findSessionDirs(root, raw)])]
  if (leftovers.length > 0) {
    throw new DeleteError(`session files could not be fully removed: ${leftovers.join(', ')}`, 500)
  }

  // The projection row is not the grouping authority; only now, with the log
  // confirmed gone, does the session leave its grouping accounting.
  const cleanup = await stripStorageDomains(ctx, raw)
  let cacheFilesRemoved = removeProjectionFiles(raw)
  const projectionRemoved = cleanup.projection || cacheFilesRemoved > 0

  // The detached session's final cache write is asynchronous; remove anything
  // that landed between the domain delete and that write.
  if (sessionDetached) {
    for (let attempt = 0; attempt < 10 && projectionFilesPresent(raw); attempt++) {
      await sleep(100)
      cacheFilesRemoved += removeProjectionFiles(raw)
    }
    if (projectionFilesPresent(raw)) {
      cleanup.degraded.push({ step: 'projection-file', detail: 'a projection cache document survived the removal attempts' })
    }
  }

  if (!dirRemoved && !projectionRemoved && !cleanup.workspace && !sessionDetached && !agentDetached) {
    throw new DeleteError(`session not found: ${raw}`, 404)
  }

  return {
    sessionId: raw,
    wasLive,
    stopped,
    flushed,
    sessionDetached,
    agentDetached,
    dirRemoved,
    projectionRemoved,
    cacheFilesRemoved,
    workspaceRemoved: cleanup.workspace,
    archiveRemoved: cleanup.archive,
    pinRemoved: cleanup.pin,
    located: exactDirs.size > 0,
    degraded: cleanup.degraded,
  }
}

// Delete a session, and by default the subagent sessions it owns.
//
// Descendants go FIRST, deepest-first. A deleted parent would otherwise leave
// its children alive on disk with a `parentSession` header that no longer
// resolves — they stay listed, cannot be opened through their lineage, and can
// never be reached through the tree again.
//
// Cascading is the default because the tree is the only way back: once the
// parent is gone, nothing lists those children as a group. An operator who
// wants to keep them for inspection sets the row's `deleteSubagents: false`.
async function deleteSessionCore(ctx, sessionId, { config, signal, keepDescendants = false } = {}) {
  const raw = String(sessionId ?? '').trim()
  if (!SESSION_ID_RE.test(raw)) throw new DeleteError(`invalid session id: ${raw}`, 400)

  const degraded = []
  let descendants = []
  let descendantsDiscovered = keepDescendants

  if (!keepDescendants) {
    const found = await collectDescendants(ctx, raw, signal)
    if (!found.ok) {
      // The catalog could not be enumerated, so the cascade does not run.
      // Reported out loud rather than silently orphaning the tree.
      descendantsDiscovered = false
      degraded.push({ step: 'subagent-descendants', detail: found.reason })
    } else {
      descendantsDiscovered = true
      descendants = found.list
      for (const diagnostic of found.diagnostics) {
        degraded.push({ step: 'subagent-catalog', detail: `${diagnostic.id || '(unknown id)'}: ${diagnostic.reason}` })
      }
      descendants.sort((a, b) => b.depth - a.depth)
    }
  }

  const removedDescendants = []
  for (const entry of descendants) {
    try {
      const report = await purgeOne(ctx, entry.sessionId, { config, signal })
      removedDescendants.push({ sessionId: entry.sessionId, depth: entry.depth, stopped: report.stopped })
      // Announce each child the moment its log is gone. Waiting until the whole
      // cascade finished would keep a deleted child listed in a connected UI
      // forever if the parent's own purge then threw.
      publishRemoved(ctx, entry.sessionId)
    } catch (error) {
      degraded.push({ step: 'subagent-delete', detail: `${entry.sessionId}: ${String(error?.message ?? error)}` })
    }
  }

  let report
  try {
    report = await purgeOne(ctx, raw, { config, signal })
  } catch (error) {
    // Descendants are already gone and cannot come back. Carry that fact out of
    // the failure so the caller reports the real cost instead of "delete failed".
    if (removedDescendants.length > 0 && error !== null && typeof error === 'object') {
      error.deletedDescendants = removedDescendants.map((entry) => entry.sessionId)
    }
    throw error
  }

  // Announced only after a clean delete of the target, so a refused one never
  // makes the row vanish from a connected UI.
  publishRemoved(ctx, raw)

  return {
    ...report,
    descendants: removedDescendants.map((entry) => entry.sessionId),
    removedDescendants,
    descendantsDiscovered,
    degraded: [...report.degraded, ...degraded],
  }
}

// --- http helpers -----------------------------------------------------------

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > 1e6) req.destroy()
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('aborted')))
  })
}

// This route deletes sessions, so it must never answer a caller it cannot
// prove owns the profile. It does NOT implement that fence itself:
//
//   * the webserver admits every request through the Connection service's
//     trusted-host / Origin check and browser authentication BEFORE a handler
//     runs, and its per-route `auth` rule decides what admission means
//     (`anonymous`, `required`, or `deny`);
//   * `auth: 'required'` — stated explicitly instead of relied on as the
//     default — means an unadmitted request never reaches the handler at all,
//     so the handler's own check is about WHO was admitted, not whether anyone
//     was;
//   * the handler still FAILS CLOSED: it refuses unless the admitted peer is
//     the profile owner, so a future relaxation of the route policy cannot
//     quietly turn this into an unauthenticated delete endpoint.
//
// (The previous revision asked `connection.requestRejection()` for that fence.
// That method was removed from the Connection service, which made every request
// look unauthenticated; the migration is the admission-based contract above.)
function ownerPeer(peer) {
  if (peer === undefined || peer === null) return false
  const principal = peer.principal
  return principal !== undefined && principal !== null && principal.kind === 'owner'
}

// --- plugin -----------------------------------------------------------------

function apply(ctx, config) {
  // Row config (read defensively, since no Config schema is exported): setting
  // `deleteSubagents: false` makes the delete leave subagent sessions on disk.
  const cascadeByDefault = config?.deleteSubagents !== false

  // One registration path, not two. `ctx.inject` runs its callback immediately
  // when the service already exists and again if it is ever replaced, and it
  // hands back the child context that owns the service — so the route's
  // lifetime follows the web surface instead of outliving a replaced one.
  ctx.inject(['webServer'], (sub) => {
    const webServer = sub.webServer
    sub.effect(() => webServer.register({
      kind: 'exact',
      path: ROUTE_PATH,
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!ownerPeer(peer)) {
          warn(ctx, 'refused a delete request that was not admitted as the profile owner')
          sendJson(res, 403, { ok: false, error: 'owner access required' })
          return
        }
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method not allowed' })
          return
        }
        let args = {}
        try {
          const body = await readBody(req)
          if (body) args = JSON.parse(body)
        } catch {
          sendJson(res, 400, { ok: false, error: 'bad json body' })
          return
        }
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: 'sessionId required' })
          return
        }
        const keepDescendants = args?.keepSubagents === true ? true : !cascadeByDefault
        // The dialog deletes the session the user is looking at, so a
        // calling-session refusal must NOT apply here: the Host does the work
        // and the client repairs its own view.
        try {
          const report = await deleteSessionCore(ctx, sessionId, { config, keepDescendants })
          sendJson(res, 200, { ok: true, ...report })
        } catch (error) {
          const status = error instanceof DeleteError && error.status ? error.status : 500
          warn(ctx, `delete failed for ${sessionId}: ${String(error?.message ?? error)}`)
          // A failed parent purge after a successful cascade means real data is
          // already gone; the client cannot say so without this list.
          const deletedDescendants = Array.isArray(error?.deletedDescendants) ? error.deletedDescendants : []
          sendJson(res, status, {
            ok: false,
            error: String(error?.message ?? error),
            ...(deletedDescendants.length > 0 ? { deletedDescendants } : {}),
          })
        }
      },
    }), 'session-sidebar-delete: delete route')
  })
}

export { apply, name }
