// E2E: tree operations (getTree, searchTree) on the Files folder tree, the one self-related entity every engine has.
// The access-rule block makes its own reader: a user with the File User role and one shared folder. Run: node --test test/e2e/tree.live.test.js
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { eq, like, in_, newXid } from '../../src/index.js'
import { skip, connect, closeAll, tag, seedSession } from '../support/live.js'

const T = tag('tree')
const sel = { name: null, path: null, parent: { xid: null } }

const names = (node) => [node.name, ...(node._children ?? []).flatMap(names)]
const find = (nodes, name) => {
  for (const n of nodes) {
    if (n.name === name) return n
    const hit = find(n._children ?? [], name)
    if (hit) return hit
  }
  return null
}

describe('tree operations', { skip }, () => {
  let c
  let top
  let id // 'a/' -> xid, '' -> the top folder

  before(async () => {
    c = connect()
    top = `/${T}/`
    for (const p of ['a/b/', 'a/c/', 'd/']) await c.files.folder(top + p)
    const rows = await c.search('folder', { path: like(`${top}%`) }, ['path'])
    id = Object.fromEntries(rows.map((r) => [r.path.slice(top.length), r.xid]))
  })

  after(async () => {
    for (const p of ['a/b/', 'a/c/', 'd/', 'a/', '']) await c.files.delete(top + p).catch(() => {})
    closeAll()
  })

  it('getTree returns the root and everything below it, nested', async () => {
    const tree = await c.getTree('folder', id[''], 'parent', sel)
    assert.equal(tree.name, T)
    assert.deepEqual(names(tree).sort(), [T, 'a', 'b', 'c', 'd'].sort())
    assert.deepEqual(tree._children.map((n) => n.name).sort(), ['a', 'd'])
    assert.deepEqual(find([tree], 'a')._children.map((n) => n.name).sort(), ['b', 'c'])
    assert.deepEqual(find([tree], 'b')._children, [], 'a leaf has an empty list, not a missing key')
    assert.deepEqual(find([tree], 'd')._children, [])
  })

  it('getTree below a middle node returns just that subtree', async () => {
    const sub = await c.getTree('folder', id['a/'], 'parent', sel)
    assert.equal(sub.name, 'a')
    assert.deepEqual(sub._children.map((n) => n.name).sort(), ['b', 'c'])
  })

  it('raw gives the flat rows, each pointing at its parent, and childrenKey renames the nesting key', async () => {
    const flat = await c.getTree('folder', id[''], 'parent', sel, { raw: true })
    assert.equal(flat.length, 5)
    const known = new Set(flat.map((r) => r.xid))
    assert.ok(flat.filter((r) => known.has(r.parent?.xid)).length === 4, 'four of five have their parent in the list; the root points above')
    const nested = await c.getTree('folder', id[''], 'parent', sel, { childrenKey: 'kids' })
    assert.deepEqual(nested.kids.map((n) => n.name).sort(), ['a', 'd'])
    assert.equal(nested._children, undefined)
  })

  it('getTree on a record that is not there is null', async () => {
    assert.equal(await c.getTree('folder', 'no-such-folder', 'parent', sel), null)
  })

  it('searchTree returns the matches with every ancestor, up to the top', async () => {
    const forest = await c.searchTree('folder', 'parent', { path: eq(`${top}a/b/`) }, sel)
    assert.equal(forest.length, 1, 'one root')
    assert.deepEqual(names(forest[0]), ['ROOT', T, 'a', 'b'])
    assert.deepEqual(find(forest, 'b')._children, [])
  })

  it('searchTree takes childrenKey and raw like getTree does', async () => {
    const [root] = await c.searchTree('folder', 'parent', { path: eq(`${top}a/b/`) }, sel, { childrenKey: 'kids' })
    assert.equal(root.name, 'ROOT')
    assert.deepEqual(root.kids.map((n) => n.name), [T])
    assert.equal(root._children, undefined)
    const flat = await c.searchTree('folder', 'parent', { path: eq(`${top}a/b/`) }, sel, { raw: true })
    assert.deepEqual(flat.map((r) => r.name).sort(), ['ROOT', T, 'a', 'b'].sort())
    assert.ok(flat.every((r) => r._children === undefined))
  })

  it('several matches share their ancestors', async () => {
    const forest = await c.searchTree('folder', 'parent', { path: in_(`${top}a/b/`, `${top}d/`) }, sel)
    assert.equal(forest.length, 1)
    const mine = find(forest, T)
    assert.deepEqual(mine._children.map((n) => n.name).sort(), ['a', 'd'])
    assert.deepEqual(find(forest, 'a')._children.map((n) => n.name), ['b'], 'only the ancestors of a match, not its siblings')
  })

  it('searchTree with no match is an empty forest', async () => {
    assert.deepEqual(await c.searchTree('folder', 'parent', { path: eq(`${top}nothing/`) }, sel), [])
  })

  it('_limit counts the matches, not the ancestors that come with them', async () => {
    const flat = await c.searchTree('folder', 'parent', { path: like(`${top}%`), _order_by: [['path', 'asc']], _limit: 2 }, sel, { raw: true })
    assert.deepEqual(flat.map((r) => r.name).sort(), ['ROOT', 'a', T].sort())
  })

  it('a relation that is not a tree is refused by name', async () => {
    await assert.rejects(c.getTree('folder', id[''], 'created_by', sel), { code: 'UNKNOWN_TREE_RELATION' })
    await assert.rejects(c.searchTree('folder', 'created_by', {}, sel), { code: 'UNKNOWN_TREE_RELATION' })
    await assert.rejects(c.getTree('movie', 'x', 'genres', ['title']), { code: 'UNKNOWN_TREE_RELATION' })
  })

  it('a malformed relation name is a shape error, not an internal one', async () => {
    const [r] = await c.exec([{ op: 'search-tree', entity: 'folder', on: {}, args: {}, selections: { xid: null } }])
    assert.equal(r.ok, false)
    assert.notEqual(r.error.code, 'INTERNAL_ERROR')
  })
})

describe('tree operations — access rules', { skip }, () => {
  let c
  let top
  let sid
  let id
  const reader = newXid()

  before(async () => {
    c = connect()
    const [fileUser] = await c.search('user_role', { name: eq('File User') }, ['xid'])
    await c.sync('user', { xid: reader, name: `${T}-reader`, type: 'PERSON', active: true, roles: [{ xid: fileUser.xid }] })
    sid = await seedSession(c, reader)
    top = `/${T}-rls/`
    await c.files.folder(`${top}a/`)
    await c.files.share(`${top}a/`, 'read', { users: [reader] })
    for (const p of ['a/b/', 'a/c/', 'd/']) await c.files.folder(top + p)
    const rows = await c.search('folder', { path: like(`${top}%`) }, ['path'])
    id = Object.fromEntries(rows.map((r) => [r.path.slice(top.length), r.xid]))
  })

  after(async () => {
    for (const p of ['a/b/', 'a/c/', 'd/', 'a/', '']) await c.files.delete(top + p).catch(() => {})
    await c.delete('user', { xid: reader }).catch(() => {})
    closeAll()
  })

  it('a row the user cannot read stops the walk: the shared folder is the top of its own tree', async () => {
    const as = { actingSession: sid }
    const forest = await c.searchTree('folder', 'parent', { path: like(`${top}%`) }, sel, as)
    const flat = await c.searchTree('folder', 'parent', { path: like(`${top}%`) }, sel, { ...as, raw: true })
    assert.deepEqual(flat.map((r) => r.name).sort(), ['a', 'b', 'c'], 'neither the top folder nor d, which are not shared')
    assert.equal(forest.length, 1)
    assert.equal(forest[0].name, 'a')
    assert.deepEqual(forest[0].parent, {}, 'its parent is hidden, so the relation reads empty')
    assert.deepEqual(forest[0]._children.map((n) => n.name).sort(), ['b', 'c'])
  })

  it('getTree from a hidden root is nothing; from a visible one it is the visible subtree', async () => {
    const as = { actingSession: sid }
    assert.equal(await c.getTree('folder', id[''], 'parent', sel, as), null)
    assert.equal(await c.getTree('folder', id['d/'], 'parent', sel, as), null)
    const sub = await c.getTree('folder', id['a/'], 'parent', sel, as)
    assert.deepEqual([sub.name, ...sub._children.map((n) => n.name).sort()], ['a', 'b', 'c'])
    assert.equal((await c.getTree('folder', id[''], 'parent', sel)).name, `${T}-rls`, 'the client itself sees it all')
  })
})
