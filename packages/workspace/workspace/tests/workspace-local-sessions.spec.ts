import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import * as Jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import WorkspaceRegistry from '../src/index.ts'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

const bases: string[] = []
afterEach(async () => {
  for (const base of bases.splice(0)) await rm(base, { recursive: true, force: true })
})

async function tempBase(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), 'dshu-wslocal-'))
  bases.push(base)
  return base
}

async function writeLocalSession(root: string, workspace: string, id: string): Promise<SessionId> {
  const sessionId = brandString<SessionId>(id)
  const ctx = new Context()
  await ctx.plugin(Jsonl, { root, compression: 'none', workspaceLocal: true }).await()
  const handle = await ctx.sessionPersistence.create({
    id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, cwd: workspace,
  })
  await handle.flush()
  await handle.close()
  await ctx.fiber.dispose()
  return sessionId
}

async function registryContext(root: string, workspace: string, withWorkspace: boolean): Promise<Context> {
  const now = '2027-01-01T00:00:00.000Z'
  const pool = new MemoryMediaPool()
  pool.versions.set('workspace', 3)
  pool.media.set('workspace', {
    tables: new Map<string, Map<string, unknown>>([
      ['workspaces', new Map<string, unknown>(withWorkspace ? [['w1', {
        title: 'ws', defaultEnvironmentId: 'e1', sessionIds: ['session-local-1'], createdAt: now, updatedAt: now,
      }]] : [])],
      ['environments', new Map<string, unknown>(withWorkspace ? [['e1', {
        resources: [{ kind: 'dir', path: workspace }], createdAt: now, updatedAt: now,
      }]] : [])],
    ]),
    global: {
      initialized: true, ...(withWorkspace ? { defaultWorkspaceId: 'w1' } : {}),
      workspaceIds: withWorkspace ? ['w1'] : [], archivedSessionIds: [], pinnedSessionIds: [],
    },
  })
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  await ctx.plugin(Jsonl, { root, compression: 'none', workspaceLocal: true }).await()
  return ctx
}

it('indexes workspace-local sessions when the registry starts over an existing domain', async () => {
  const base = await tempBase()
  const root = join(base, 'root')
  const workspace = join(base, 'workspace')
  await mkdir(root, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const id = await writeLocalSession(root, workspace, 'session-local-1')

  const ctx = await registryContext(root, workspace, true)
  await ctx.plugin(WorkspaceRegistry).await()
  expect(ctx.workspaceRegistry.list()[0]!.sessionIds).toContain(id)
  await ctx.fiber.dispose()
})

it('attaches copied workspace-local history when its workspace is added later', async () => {
  const base = await tempBase()
  const root = join(base, 'root')
  const workspace = join(base, 'workspace')
  await mkdir(root, { recursive: true })
  await mkdir(workspace, { recursive: true })
  const id = await writeLocalSession(root, workspace, 'session-local-1')

  const ctx = await registryContext(root, workspace, false)
  await ctx.plugin(WorkspaceRegistry).await()
  const workspaceRecord = await ctx.workspaceRegistry.create(workspace)
  expect(workspaceRecord.sessionIds).toContain(id)
  expect(ctx.workspaceRegistry.list()[0]!.sessionIds).toContain(id)
  await ctx.fiber.dispose()
})
