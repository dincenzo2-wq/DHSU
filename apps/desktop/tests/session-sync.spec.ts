import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionSyncEngine } from '../src/session-sync.ts'

interface TreeEntry { path: string; type: 'blob'; sha: string; mode: '100644' }
interface Commit { sha: string; tree: { sha: string }; parents: string[] }

class FakeGitHub {
  readonly fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return this.request(url, init)
  })
  readonly blobs = new Map<string, Buffer>()
  readonly trees = new Map<string, TreeEntry[]>()
  readonly commits = new Map<string, Commit>()
  head: string | undefined
  tokenValid = true
  refReads = 0
  private sequence = 0
  private blockRef: { entered: () => void; release: Promise<void> } | undefined

  blockNextRef(): { entered: Promise<void>; release: () => void } {
    let entered!: () => void
    let release!: () => void
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve })
    const releasePromise = new Promise<void>((resolve) => { release = resolve })
    this.blockRef = { entered, release: releasePromise }
    return { entered: enteredPromise, release }
  }

  files(): Map<string, Buffer> {
    if (this.head === undefined) return new Map()
    const commit = this.commits.get(this.head)!
    return new Map(this.trees.get(commit.tree.sha)!.map(entry => [entry.path, this.blobs.get(entry.sha)!]))
  }

  setRemote(path: string, content: string): void {
    const blobSha = this.next('blob')
    this.blobs.set(blobSha, Buffer.from(content))
    const entries = this.head === undefined
      ? []
      : [...this.trees.get(this.commits.get(this.head)!.tree.sha)!]
    const treeSha = this.next('tree')
    this.trees.set(treeSha, [...entries.filter(entry => entry.path !== path), this.entry(path, blobSha)])
    this.addCommit(treeSha)
  }

  deleteRemote(path: string): void {
    if (this.head === undefined) return
    const entries = this.trees.get(this.commits.get(this.head)!.tree.sha)!.filter(entry => entry.path !== path)
    const treeSha = this.next('tree')
    this.trees.set(treeSha, entries)
    this.addCommit(treeSha)
  }

  private next(kind: string): string { return `${kind}-${++this.sequence}` }

  private entry(path: string, sha: string): TreeEntry {
    return { path, sha, type: 'blob', mode: '100644' }
  }

  private addCommit(treeSha: string): void {
    const sha = this.next('commit')
    this.commits.set(sha, { sha, tree: { sha: treeSha }, parents: this.head === undefined ? [] : [this.head] })
    this.head = sha
  }

  private json(value: unknown, status = 200): Response {
    return Response.json(value, { status })
  }

  private async request(url: string, init?: RequestInit): Promise<Response> {
    const path = new URL(url).pathname + new URL(url).search
    const method = init?.method ?? 'GET'
    const bodyText = typeof init?.body === 'string' ? init.body : '{}'
    const body = JSON.parse(bodyText) as Record<string, unknown>
    if (!this.tokenValid) return this.json({ message: 'Bad credentials' }, 401)
    if (method === 'GET' && path === '/user') return this.json({ login: 'sync-user' })
    if (method === 'GET' && path.endsWith('/git/ref/heads/main')) {
      this.refReads++
      if (this.blockRef !== undefined) {
        const block = this.blockRef
        this.blockRef = undefined
        block.entered()
        await block.release
      }
      return this.head === undefined ? this.json({ message: 'Not Found' }, 404) : this.json({ object: { sha: this.head } })
    }
    const commitMatch = path.match(/\/git\/commits\/([^/?]+)$/)
    if (method === 'GET' && commitMatch !== null) return this.json(this.commits.get(commitMatch[1]!)!)
    const treeMatch = path.match(/\/git\/trees\/([^/?]+)/)
    if (method === 'GET' && treeMatch !== null) {
      const sha = treeMatch[1]!
      const tree = this.trees.get(sha)
      return tree === undefined ? this.json({ message: 'Not Found' }, 404) : this.json({ sha, tree, truncated: false })
    }
    const blobMatch = path.match(/\/git\/blobs\/([^/?]+)$/)
    if (method === 'GET' && blobMatch !== null) {
      const bytes = this.blobs.get(blobMatch[1]!)!
      return this.json({ content: bytes.toString('base64'), encoding: 'base64' })
    }
    if (method === 'POST' && path.endsWith('/git/blobs')) {
      const sha = this.next('blob')
      this.blobs.set(sha, Buffer.from(String(body.content), body.encoding === 'base64' ? 'base64' : 'utf8'))
      return this.json({ sha }, 201)
    }
    if (method === 'POST' && path.endsWith('/git/trees')) {
      const base = typeof body.base_tree === 'string' ? this.trees.get(body.base_tree) ?? [] : []
      const entries = new Map(base.map(entry => [entry.path, entry]))
      for (const item of body.tree as { path: string; sha: string | null }[]) {
        if (item.sha === null) entries.delete(item.path)
        else entries.set(item.path, this.entry(item.path, item.sha))
      }
      const sha = this.next('tree')
      this.trees.set(sha, [...entries.values()])
      return this.json({ sha }, 201)
    }
    if (method === 'POST' && path.endsWith('/git/commits')) {
      const sha = this.next('commit')
      const commit = { sha, tree: { sha: String(body.tree) }, parents: (body.parents ?? []) as string[] }
      this.commits.set(sha, commit)
      return this.json(commit, 201)
    }
    if (method === 'POST' && path.endsWith('/git/refs')) {
      this.head = String(body.sha)
      return this.json({ object: { sha: this.head } }, 201)
    }
    if (method === 'PATCH' && path.endsWith('/git/refs/heads/main')) {
      const next = this.commits.get(String(body.sha))!
      if (this.head === undefined || next.parents[0] !== this.head) return this.json({ message: 'Update is not a fast forward' }, 422)
      this.head = next.sha
      return this.json({ object: { sha: this.head } })
    }
    return this.json({ message: `Unhandled ${method} ${path}` }, 500)
  }
}

const roots: string[] = []
const encryption = {
  seal: (plain: string) => `sealed:${Buffer.from(plain).toString('base64')}`,
  open: (sealed: string) => Buffer.from(sealed.slice('sealed:'.length), 'base64').toString(),
}

function machine(api: FakeGitHub): { home: string; state: string; engine: SessionSyncEngine } {
  const root = mkdtempSync(join(tmpdir(), 'dshu-sync-'))
  roots.push(root)
  const home = join(root, 'home')
  const state = join(root, 'state')
  mkdirSync(home, { recursive: true })
  mkdirSync(state, { recursive: true })
  return { home, state, engine: new SessionSyncEngine({ home, userData: state, fetch: api.fetch, ...encryption }) }
}

function put(home: string, path: string, content: string): void {
  const absolute = join(home, ...path.split('/'))
  mkdirSync(dirname(absolute), { recursive: true })
  writeFileSync(absolute, content)
}

function get(home: string, path: string): string {
  return readFileSync(join(home, ...path.split('/')), 'utf8')
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('SessionSyncEngine', () => {
  it('uploads the first machine, restores a second machine, and persists an encrypted token', async () => {
    const api = new FakeGitHub()
    const first = machine(api)
    put(first.home, 'sessions/work/session-a/session.v4.jsonl.zstd', 'session-a')
    put(first.home, 'attachments/image.png', 'image')
    put(first.home, 'AGENTS.md', '# agents')

    await first.engine.connect('github_pat_secret')

    expect(first.engine.view()).toMatchObject({ connected: true, account: 'sync-user', encrypted: true, lastResult: 'Kéo 0 · Đẩy 3' })
    expect([...api.files().keys()].sort()).toEqual([
      'AGENTS.md', 'attachments/image.png', 'sessions/work/session-a/session.v4.jsonl.zstd',
    ])
    const persisted = readFileSync(join(first.state, 'session-sync.json'), 'utf8')
    expect(persisted).toContain('sealed:')
    expect(persisted).not.toContain('github_pat_secret')

    const second = machine(api)
    await second.engine.connect('github_pat_secret')
    expect(second.engine.view().lastResult).toBe('Kéo 3 · Đẩy 0')
    expect(get(second.home, 'AGENTS.md')).toBe('# agents')
    expect(get(second.home, 'attachments/image.png')).toBe('image')

    const restarted = new SessionSyncEngine({ home: first.home, userData: first.state, fetch: api.fetch, ...encryption })
    expect(restarted.view()).toMatchObject({ connected: true, account: 'sync-user', encrypted: true })
  })

  it('propagates updates and deletions in both directions', async () => {
    const api = new FakeGitHub()
    const first = machine(api)
    put(first.home, 'sessions/work/session-a/data', 'one')
    await first.engine.connect('token')
    const second = machine(api)
    await second.engine.connect('token')

    put(second.home, 'sessions/work/session-a/data', 'two')
    await second.engine.sync()
    await first.engine.sync()
    expect(get(first.home, 'sessions/work/session-a/data')).toBe('two')

    rmSync(join(first.home, 'sessions/work/session-a/data'))
    await first.engine.sync()
    expect(api.files().has('sessions/work/session-a/data')).toBe(false)
    await second.engine.sync()
    expect(existsSync(join(second.home, 'sessions/work/session-a/data'))).toBe(false)

    put(first.home, 'AGENTS.md', 'local file')
    await first.engine.sync()
    api.deleteRemote('AGENTS.md')
    await first.engine.sync()
    expect(existsSync(join(first.home, 'AGENTS.md'))).toBe(false)
  })

  it('preserves simultaneous edits as a conflict copy and keeps the local version remotely', async () => {
    const api = new FakeGitHub()
    const target = machine(api)
    put(target.home, 'sessions/work/session-a/data', 'base')
    await target.engine.connect('token')

    put(target.home, 'sessions/work/session-a/data', 'local edit')
    api.setRemote('sessions/work/session-a/data', 'remote edit')
    await target.engine.sync()

    expect(get(target.home, 'sessions/work/session-a/data')).toBe('local edit')
    const conflict = readdirSync(join(target.home, 'sessions/work/session-a')).find(name => name.includes('.conflict-'))
    expect(conflict).toBeDefined()
    expect(get(target.home, `sessions/work/session-a/${conflict!}`)).toBe('remote edit')
    expect(api.files().get('sessions/work/session-a/data')?.toString()).toBe('local edit')
    expect(target.engine.view().lastResult).toContain('Xung đột 1')
  })

  it('reports invalid credentials without storing the token', async () => {
    const api = new FakeGitHub()
    api.tokenValid = false
    const target = machine(api)
    await expect(target.engine.connect('wrong')).rejects.toThrow('Bad credentials')
    expect(target.engine.view().connected).toBe(false)
  })

  it('coalesces concurrent sync requests into one follow-up round', async () => {
    const api = new FakeGitHub()
    const target = machine(api)
    await target.engine.connect('token')
    put(target.home, 'AGENTS.md', 'queued')
    const block = api.blockNextRef()
    const first = target.engine.sync()
    await block.entered
    await target.engine.sync()
    block.release()
    await first
    await vi.waitFor(() => { expect(api.refReads).toBeGreaterThanOrEqual(3) })
    expect(api.files().get('AGENTS.md')?.toString()).toBe('queued')
  })
})
