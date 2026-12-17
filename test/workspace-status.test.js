import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInThisContext } from 'node:vm'

// The client is a classic loader script. Exercise its pure projection without
// booting the loader or rendering a second copy of the UI.
const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const projection = source.match(/function deriveFolders\([\s\S]*?\n    \}/)
assert.ok(projection)
const deriveFolders = runInThisContext(`(${projection[0]})`)

function snapshot(data, projectionsBySession = {}) {
  const byId = Object.fromEntries(Object.entries(data).map(([id, row]) => [id, { id, updatedAt: 0, ...row }]))
  return { byId, ids: Object.keys(data), projectionsBySession }
}
const workspaces = {
  items: [
    { workspaceId: 'one', title: 'web', sessionIds: ['a', 'b', 'missing'] },
    { workspaceId: 'two', title: 'web', sessionIds: ['c'] },
  ],
  archivedSessionIds: ['archived'],
}

test('every state reaches the folder that owns the session', () => {
  const list = snapshot({ a: {}, b: { running: true }, c: {}, loose: { running: true } })
  const statuses = new Map([
    ['a', { completionUnread: true }],
    ['c', { completionUnread: true, completionFailed: true }],
    ['loose', { pendingInteraction: { kind: 'approval' } }],
  ])
  const folders = deriveFolders(list, workspaces, statuses)
  assert.deepEqual(folders.get('one'), new Set(['running', 'done']))
  assert.deepEqual(folders.get('two'), new Set(['failed']))
  assert.deepEqual(folders.get(''), new Set(['waiting']))
  assert.equal(folders.size, 3)
})

test('live status overrides a stale running flag and reading clears the folder', () => {
  const list = snapshot({ a: { running: true } })
  const statuses = new Map([['a', { running: false, completionUnread: true }]])
  assert.deepEqual(deriveFolders(list, workspaces, statuses).get('one'), new Set(['done']))
  statuses.set('a', { running: false, completionUnread: false })
  assert.equal(deriveFolders(list, workspaces, statuses).size, 0)
})

test('a running child counts once through its parent and hidden rows stay out', () => {
  const list = snapshot({
    a: {}, child: { origin: 'subagent', running: true }, side: { origin: 'side', running: true },
    blank: { blank: true, running: true }, archived: { running: true },
  }, { a: { values: { subagentCatalog: [{ id: 'child' }] } } })
  const statuses = new Map([['a', { completionUnread: true }]])
  const folders = deriveFolders(list, workspaces, statuses)
  assert.deepEqual([...folders.keys()], ['one'])
  assert.deepEqual(folders.get('one'), new Set(['running', 'done']))
  statuses.set('child', { running: false })
  assert.deepEqual(deriveFolders(list, workspaces, statuses).get('one'), new Set(['done']))
})
