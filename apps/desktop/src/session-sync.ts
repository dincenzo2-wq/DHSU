/**
 * Session sync engine: mirrors the local chat history (sessions, attachments,
 * AGENTS.md) to a private GitHub repository through the Git Data API.
 *
 * - One commit per sync round; only changed/removed paths are sent.
 * - Pull runs first (remote wins for files we do not have, local wins for
 *   files we changed), then local additions are pushed. Files existing on both
 *   sides with different content are kept as a conflict copy instead of being
 *   overwritten.
 * - The stored token is sealed with Electron safeStorage whenever the OS
 *   keychain is available.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { SessionSyncView } from './session-sync-ipc.ts'

/** Electron safeStorage resolved lazily so the engine also loads in plain Node tests. */
interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(sealed: Buffer): string
}
const requireElectron = createRequire(import.meta.url)
function electronSafeStorage(): SafeStorageLike | undefined {
  try {
    const electron = requireElectron('electron') as { safeStorage?: SafeStorageLike }
    const storage = electron.safeStorage
    return storage !== undefined && typeof storage.encryptString === 'function' ? storage : undefined
  } catch {
    return undefined
  }
}

/** Target repository that receives the chat history. */
export const SYNC_REPO = 'dincenzo2-wq/DHSU-sync'
/** Branch the sync engine maintains in the target repository. */
export const SYNC_BRANCH = 'main'

/** Paths (relative to the DSH home) that are mirrored. */
const MIRROR_ROOTS = ['sessions', 'attachments'] as const
const MIRROR_FILES = ['AGENTS.md'] as const
/** Largest single file accepted for upload. */
const MAX_FILE_BYTES = 64 * 1024 * 1024

type FileMode = '100644'

interface GitTreeEntry {
  readonly path: string
  readonly type: 'blob'
  readonly sha: string
  readonly mode: FileMode
}

interface GitTreeResponse {
  readonly sha: string
  readonly tree: readonly { readonly path: string; readonly type: string; readonly sha: string; readonly mode: string }[]
  readonly truncated?: boolean
}

interface GitRefResponse {
  readonly object?: { readonly sha?: string }
}

interface GitCommitResponse {
  readonly sha: string
  readonly tree?: { readonly sha?: string }
}

/** Persisted sync state, stored in the Electron userData directory. */
interface SyncState {
  token?: string | undefined
  /** Whether `token` is base64 safeStorage ciphertext. */
  encrypted?: boolean | undefined
  account?: string | undefined
  lastSyncAt?: string | undefined
  lastResult?: string | undefined
  error?: string | undefined
  /** Relative path -> blob sha of the last successful sync. */
  remote: Record<string, string>
  /** Relative path -> local content sha of the last successful sync. */
  local: Record<string, string>
}

/** Options for constructing the engine. */
export interface SessionSyncOptions {
  /** DSH home directory that holds sessions/, attachments/ and AGENTS.md. */
  readonly home: string
  /** Electron userData directory for the state file. */
  readonly userData: string
  /** Poll interval for automatic sync, in milliseconds. */
  readonly intervalMs?: number
  /** Optional fetch override (tests). */
  readonly fetch?: typeof fetch
  /** Optional seal/open override (tests). */
  readonly seal?: (plain: string) => string
  /** Optional open override (tests). */
  readonly open?: (sealed: string) => string
}

/** GitHub API client bound to one token. */
class GitHubClient {
  constructor(private readonly token: string, private readonly doFetch: typeof fetch) {}

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const init: RequestInit = {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'DHSU-Session-Sync',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(60_000),
    }
    if (body !== undefined) init.body = JSON.stringify(body)
    const response = await this.doFetch(`https://api.github.com${path}`, init)
    const text = await response.text()
    if (!response.ok) {
      let message = `GitHub ${method} ${path} -> ${response.status}`
      try {
        const parsed = JSON.parse(text) as { message?: string }
        if (parsed.message) message += `: ${parsed.message}`
      } catch { /* non-JSON error body */ }
      const error = new Error(message) as Error & { status?: number }
      error.status = response.status
      throw error
    }
    return (text ? JSON.parse(text) : {}) as T
  }

  async user(): Promise<{ login: string }> {
    return this.request('GET', '/user')
  }
}

/** Session sync engine; one instance per DSH home. */
export class SessionSyncEngine {
  private state: SyncState
  private readonly listeners = new Set<(view: SessionSyncView) => void>()
  private readonly seal: (plain: string) => string
  private readonly open: (sealed: string) => string
  private timer: ReturnType<typeof setInterval> | undefined
  private busy = false
  private fireQueued = false

  constructor(private readonly options: SessionSyncOptions) {
    this.seal = options.seal ?? ((plain) => {
      const storage = electronSafeStorage()
      if (storage === undefined) throw new Error('OS keychain unavailable')
      return storage.encryptString(plain).toString('base64')
    })
    this.open = options.open ?? ((sealed) => {
      const storage = electronSafeStorage()
      if (storage === undefined) throw new Error('OS keychain unavailable')
      return storage.decryptString(Buffer.from(sealed, 'base64'))
    })
    this.state = this.load()
  }

  // ---------- persistence ----------

  private get statePath(): string {
    return join(this.options.userData, 'session-sync.json')
  }

  private load(): SyncState {
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<SyncState>
      return {
        token: raw.token, encrypted: raw.encrypted, account: raw.account,
        lastSyncAt: raw.lastSyncAt, lastResult: raw.lastResult, error: raw.error,
        remote: raw.remote ?? {}, local: raw.local ?? {},
      }
    } catch {
      return { remote: {}, local: {} }
    }
  }

  private save(): void {
    try {
      writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), 'utf8')
    } catch { /* best effort */ }
  }

  private readToken(): string | undefined {
    if (this.state.token === undefined) return undefined
    try {
      return this.state.encrypted ? this.open(this.state.token) : this.state.token
    } catch {
      return undefined
    }
  }

  private clientFor(): GitHubClient {
    const token = this.readToken()
    return new GitHubClient(token ?? '', this.options.fetch ?? fetch)
  }

  // ---------- view / events ----------

  view(): SessionSyncView {
    return {
      busy: this.busy,
      connected: this.readToken() !== undefined,
      account: this.state.account,
      lastSyncAt: this.state.lastSyncAt,
      lastResult: this.state.lastResult,
      error: this.state.error,
      repo: SYNC_REPO,
      encrypted: this.state.encrypted === true,
    }
  }

  subscribe(listener: (view: SessionSyncView) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    const view = this.view()
    for (const listener of this.listeners) {
      try { listener(view) } catch { /* listener failure must not stop sync */ }
    }
  }

  // ---------- actions ----------

  async connect(token: string): Promise<void> {
    const trimmed = token.trim()
    if (trimmed === '') throw new Error('Nhập token GitHub trước.')
    const probe = new GitHubClient(trimmed, this.options.fetch ?? fetch)
    let login: string
    try {
      login = (await probe.user()).login
    } catch (error) {
      throw new Error(`Không xác thực được token: ${error instanceof Error ? error.message : String(error)}`)
    }
    const canEncrypt = (this.options.seal !== undefined && this.options.open !== undefined)
      || electronSafeStorage()?.isEncryptionAvailable() === true
    this.state.account = login
    if (canEncrypt) {
      this.state.token = this.seal(trimmed)
      this.state.encrypted = true
    } else {
      this.state.token = trimmed
      this.state.encrypted = false
    }
    this.state.error = undefined
    this.save()
    this.emit()
    await this.sync()
  }

  disconnect(): void {
    this.state.token = undefined
    this.state.encrypted = undefined
    this.state.account = undefined
    this.state.error = undefined
    this.state.lastResult = undefined
    this.save()
    this.emit()
  }

  /** Start automatic polling when a token is present. */
  startAutoSync(): void {
    if (this.timer !== undefined) return
    const interval = this.options.intervalMs ?? 30_000
    this.timer = setInterval(() => {
      if (this.readToken() === undefined || this.busy) return
      void this.sync().catch(() => { /* error recorded in state */ })
    }, interval)
    this.timer.unref()
    if (this.readToken() !== undefined) void this.sync().catch(() => { /* recorded */ })
  }

  stopAutoSync(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  /** Run one pull+push round; concurrent calls coalesce into one follow-up run. */
  async sync(): Promise<void> {
    if (this.busy) { this.fireQueued = true; return }
    if (this.readToken() === undefined) return
    this.busy = true
    this.emit()
    try {
      const summary = await this.round()
      this.state.error = undefined
      this.state.lastSyncAt = new Date().toISOString()
      this.state.lastResult = summary
    } catch (error) {
      this.state.error = error instanceof Error ? error.message : String(error)
    } finally {
      this.busy = false
      this.save()
      this.emit()
    }
    if (this.fireQueued) {
      this.fireQueued = false
      void this.sync().catch(() => { /* recorded */ })
    }
  }

  // ---------- local files ----------

  /** Local mirror files: relative posix path -> absolute path. */
  private async listLocal(): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const root of MIRROR_ROOTS) {
      const base = join(this.options.home, root)
      if (!existsSync(base)) continue
      await this.walk(base, root, out)
    }
    for (const file of MIRROR_FILES) {
      const abs = join(this.options.home, file)
      if (existsSync(abs)) out.set(file, abs)
    }
    return out
  }

  private async walk(dir: string, prefix: string, out: Map<string, string>): Promise<void> {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      const rel = `${prefix}/${entry.name}`
      if (entry.isDirectory()) await this.walk(abs, rel, out)
      else if (entry.isFile() && !entry.name.includes('.conflict-')) out.set(rel, abs)
    }
  }

  private async readLocal(abs: string): Promise<Buffer | undefined> {
    try {
      const info = await stat(abs)
      if (info.size > MAX_FILE_BYTES) return undefined
      return await readFile(abs)
    } catch {
      return undefined
    }
  }

  // ---------- remote ----------

  private async remoteTree(client: GitHubClient): Promise<{
    tree: GitTreeEntry[]
    treeSha?: string | undefined
    headSha?: string | undefined
  }> {
    const ref = await client.request<GitRefResponse>('GET', `/repos/${SYNC_REPO}/git/ref/heads/${SYNC_BRANCH}`)
      .catch((error: unknown) => {
        const status = (error as { status?: number }).status
        if (status === 404 || status === 409) return undefined
        throw error
      })
    const commitSha = ref?.object?.sha
    if (commitSha === undefined) return { tree: [] }
    const commit = await client.request<GitCommitResponse>('GET', `/repos/${SYNC_REPO}/git/commits/${commitSha}`)
    const treeSha = commit.tree?.sha
    if (treeSha === undefined) return { tree: [], headSha: commitSha }
    let tree: GitTreeResponse
    try {
      tree = await client.request<GitTreeResponse>('GET', `/repos/${SYNC_REPO}/git/trees/${treeSha}?recursive=1`)
    } catch (error) {
      // The empty tree of a repository whose history holds no files is not stored as an object.
      if ((error as { status?: number }).status === 404) return { tree: [], headSha: commitSha }
      throw error
    }
    if (tree.truncated) throw new Error('Cây git quá lớn (truncated) — không hỗ trợ.')
    const mirrored = (path: string): boolean => {
      const parts = path.split('/')
      if (parts.some(part => part === '' || part === '.' || part === '..' || part.includes('\\'))) return false
      return MIRROR_FILES.includes(path as (typeof MIRROR_FILES)[number])
        || MIRROR_ROOTS.some(root => path.startsWith(`${root}/`))
    }
    return {
      tree: tree.tree
        .filter((e): e is { path: string; type: 'blob'; sha: string; mode: string } => e.type === 'blob' && mirrored(e.path))
        .map(e => ({ path: e.path, type: 'blob' as const, sha: e.sha, mode: '100644' as const })),
      treeSha: tree.sha,
      headSha: commitSha,
    }
  }

  private async readRemoteBlob(client: GitHubClient, sha: string): Promise<Buffer> {
    const blob = await client.request<{ content: string; encoding: string }>('GET', `/repos/${SYNC_REPO}/git/blobs/${sha}`)
    return Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8')
  }

  /** Local content sha used to detect local edits. */
  private static contentSha(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex')
  }

  // ---------- one round ----------

  private async round(): Promise<string> {
    const token = this.readToken()
    if (token === undefined) return ''
    const client = this.clientFor()
    const remote = await this.remoteTree(client)
    const remoteByPath = new Map(remote.tree.map(e => [e.path, e.sha]))

    let pulled = 0
    let pushed = 0
    let conflicts = 0

    // Apply remote deletions when the corresponding local file is unchanged.
    // A local edit made at the same time wins and is pushed below.
    for (const path of Object.keys(this.state.remote)) {
      if (remoteByPath.has(path)) continue
      const abs = join(this.options.home, ...path.split('/'))
      const bytes = await this.readLocal(abs)
      if (bytes === undefined) {
        Reflect.deleteProperty(this.state.remote, path)
        Reflect.deleteProperty(this.state.local, path)
        continue
      }
      if (this.state.local[path] === SessionSyncEngine.contentSha(bytes)) {
        await rm(abs, { force: true })
        Reflect.deleteProperty(this.state.remote, path)
        Reflect.deleteProperty(this.state.local, path)
        pulled++
      }
    }

    // 1. Pull: paths present remotely.
    for (const entry of remote.tree) {
      const abs = join(this.options.home, ...entry.path.split('/'))
      const localBytes = await this.readLocal(abs)
      const knownLocal = this.state.local[entry.path]
      const knownRemote = this.state.remote[entry.path]
      const remoteChanged = knownRemote !== entry.sha
      if (localBytes === undefined) {
        // A previously synced, unchanged remote file missing locally is a local deletion.
        if (knownLocal !== undefined && !remoteChanged) continue
        // Not present locally -> fetch.
        const bytes = await this.readRemoteBlob(client, entry.sha)
        await mkdir(dirname(abs), { recursive: true })
        await writeFile(abs, bytes)
        this.state.remote[entry.path] = entry.sha
        this.state.local[entry.path] = SessionSyncEngine.contentSha(bytes)
        pulled++
        continue
      }
      const localSha = SessionSyncEngine.contentSha(localBytes)
      const localChanged = knownLocal !== localSha
      if (!remoteChanged && !localChanged) continue
      if (localChanged && !remoteChanged) continue // will push in step 2
      // Remote changed.
      const bytes = await this.readRemoteBlob(client, entry.sha)
      const remoteLocalSha = SessionSyncEngine.contentSha(bytes)
      if (remoteLocalSha === localSha) {
        this.state.remote[entry.path] = entry.sha
        this.state.local[entry.path] = localSha
        continue
      }
      // Remote changed and local differs.
      if (!localChanged && knownLocal === localSha) {
        // local untouched since last sync: take remote
        await mkdir(dirname(abs), { recursive: true })
        await writeFile(abs, bytes)
        this.state.remote[entry.path] = entry.sha
        this.state.local[entry.path] = remoteLocalSha
        pulled++
      } else {
        // both changed: keep a conflict copy instead of overwriting either side
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const conflictAbs = `${abs}.conflict-${stamp}`
        await mkdir(dirname(conflictAbs), { recursive: true })
        await writeFile(conflictAbs, bytes)
        conflicts++
      }
    }

    // 2. Push: local paths that differ from the last synced remote state.
    // Re-list local files AFTER pull so freshly pulled files are not mistaken for deletions.
    const localAfterPull = await this.listLocal()
    const upserts: GitTreeEntry[] = []
    const pending: { path: string; blobSha: string; localSha: string }[] = []
    const deletions: string[] = []
    for (const [path, abs] of localAfterPull) {
      const bytes = await this.readLocal(abs)
      if (bytes === undefined) continue
      const localSha = SessionSyncEngine.contentSha(bytes)
      const knownLocal = this.state.local[path]
      const knownRemote = this.state.remote[path]
      if (knownLocal === localSha && knownRemote !== undefined && remoteByPath.get(path) === knownRemote) continue
      const blob = await client.request<{ sha: string }>('POST', `/repos/${SYNC_REPO}/git/blobs`, {
        content: bytes.toString('base64'), encoding: 'base64',
      })
      upserts.push({ path, type: 'blob', sha: blob.sha, mode: '100644' })
      pending.push({ path, blobSha: blob.sha, localSha })
      pushed++
    }
    for (const path of Object.keys(this.state.remote)) {
      if (!localAfterPull.has(path) && remoteByPath.has(path)) deletions.push(path)
    }
    if (upserts.length > 0 || deletions.length > 0) {
      await this.commit(client, remote.treeSha, remote.headSha, upserts, deletions)
      for (const item of pending) {
        this.state.remote[item.path] = item.blobSha
        this.state.local[item.path] = item.localSha
      }
      for (const path of deletions) {
        Reflect.deleteProperty(this.state.remote, path)
        Reflect.deleteProperty(this.state.local, path)
      }
    }
    return `Kéo ${pulled} · Đẩy ${pushed}${conflicts > 0 ? ` · Xung đột ${conflicts}` : ''}`
  }

  private async commit(
    client: GitHubClient, baseTreeSha: string | undefined, expectedHeadSha: string | undefined,
    upserts: GitTreeEntry[], deletions: string[],
  ): Promise<void> {
    const entries: { path: string; mode: FileMode; type: 'blob'; sha: string | null }[] = [
      ...upserts.map(e => ({ path: e.path, mode: '100644' as const, type: 'blob' as const, sha: e.sha as string | null })),
      ...deletions.map(path => ({ path, mode: '100644' as const, type: 'blob' as const, sha: null })),
    ]
    const createdTree = await client.request<{ sha: string }>('POST', `/repos/${SYNC_REPO}/git/trees`, {
      ...(baseTreeSha === undefined ? {} : { base_tree: baseTreeSha }),
      tree: entries,
    })
    const parent = expectedHeadSha === undefined ? undefined : [expectedHeadSha]
    const message = `sync: ${new Date().toISOString()} — ${upserts.length} tệp, xoá ${deletions.length}`
    const commit = await client.request<GitCommitResponse>('POST', `/repos/${SYNC_REPO}/git/commits`, {
      message, tree: createdTree.sha, ...(parent === undefined ? {} : { parents: parent }),
    })
    if (parent === undefined) {
      await client.request('POST', `/repos/${SYNC_REPO}/git/refs`, { ref: `refs/heads/${SYNC_BRANCH}`, sha: commit.sha })
    } else {
      await client.request('PATCH', `/repos/${SYNC_REPO}/git/refs/heads/${SYNC_BRANCH}`, { sha: commit.sha, force: false })
    }
  }
}

/** Remove leftover conflict copies created by a previous run. */
export async function removeConflictCopies(home: string): Promise<void> {
  for (const root of [...MIRROR_ROOTS]) {
    const base = join(home, root)
    if (!existsSync(base)) continue
    await (async function walk(dir: string) {
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        const abs = join(dir, entry.name)
        if (entry.isDirectory()) { await walk(abs); continue }
        if (entry.isFile() && entry.name.includes('.conflict-')) await rm(abs, { force: true })
      }
    })(base)
  }
}
