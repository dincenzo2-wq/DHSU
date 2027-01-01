import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import * as Jsonl from '../src/index.ts'
import { projectDir, sessionDir } from '../src/format.ts'

const contexts: Context[] = []
const roots: string[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function directory(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  roots.push(path)
  return path
}

function registerWorkspace(ctx: Context, path: string): void {
  const environment = { id: 'env-1' }
  ctx.provide('workspaceRegistry' as never, {
    list: () => [{ defaultEnvironmentId: environment.id }],
    environments: { mainDirectory: (id: string) => id === environment.id ? path : '' },
  } as never)
}

async function backend(root: string, workspaceLocal: boolean, workspace?: string): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  if (workspace !== undefined) registerWorkspace(ctx, workspace)
  await ctx.plugin(Jsonl, { root, compression: 'none', workspaceLocal }).await()
  return ctx
}

async function create(ctx: Context, id: string, cwd: string): Promise<SessionId> {
  const sessionId = SessionId(id)
  const writer = await ctx.sessionPersistence.create({ id: sessionId, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, cwd })
  await writer.flush()
  await writer.close()
  return sessionId
}

it('stores a workspace session inside the workspace and reads it from an empty global root', async () => {
  const root = await directory('dshu-ws-root-')
  const workspace = await directory('dshu-ws-folder-')
  const first = await backend(root, true, workspace)
  const id = await create(first, 'session-portable', workspace)
  const expected = join(workspace, '.dshu', 'sessions', 'session-portable')
  expect(existsSync(join(expected, 'session.v4.jsonl'))).toBe(true)
  expect((await stat(expected)).isDirectory()).toBe(true)
  expect((await first.sessionPersistence.list()).map(item => item.header.id)).toEqual([id])

  // Another machine: a brand-new global root with the copied workspace still finds the history.
  const otherRoot = await directory('dshu-ws-other-')
  const second = await backend(otherRoot, true, workspace)
  const listed = await second.sessionPersistence.list()
  expect(listed.map(item => item.header.id)).toEqual([id])
  const reader = await second.sessionPersistence.open(id, 'read')
  await reader.close()
  expect(await second.sessionPersistence.stat(id)).toBeDefined()
})

it('remembers local-session workspaces across restarts before the registry exists', async () => {
  const root = await directory('dshu-ws-index-')
  const workspace = await directory('dshu-ws-index-folder-')
  const first = await backend(root, true)
  const id = await create(first, 'session-remembered', workspace)
  await first.fiber.dispose()

  // A fresh backend without any workspace registry still lists the workspace-local session.
  const second = await backend(root, true)
  expect((await second.sessionPersistence.list()).map(item => item.header.id)).toEqual([id])
  const reader = await second.sessionPersistence.open(id, 'read')
  await reader.close()
})

it('still reads legacy sessions when workspace-local storage is enabled but the workspace is not registered', async () => {
  const root = await directory('dshu-ws-unregistered-')
  const workspace = await directory('dshu-ws-unregistered-folder-')
  const legacy = await backend(root, false)
  const id = await create(legacy, 'session-orphan', workspace)
  await legacy.fiber.dispose()

  // No workspace registry entry: the legacy session must remain readable instead of failing the listing.
  const current = await backend(root, true)
  expect((await current.sessionPersistence.list()).map(item => item.header.id)).toEqual([id])
  const reader = await current.sessionPersistence.open(id, 'read')
  await reader.close()
  expect(existsSync(sessionDir(root, workspace, id))).toBe(true)
  expect(existsSync(join(workspace, '.dshu'))).toBe(false)
})

it('migrates legacy root sessions into the workspace once it is registered', async () => {
  const root = await directory('dshu-ws-legacy-')
  const workspace = await directory('dshu-ws-legacy-folder-')
  const legacy = await backend(root, false)
  const id = await create(legacy, 'session-legacy', workspace)
  const legacyDir = sessionDir(root, workspace, id)
  expect(existsSync(legacyDir)).toBe(true)
  await legacy.fiber.dispose()

  const migrated = await backend(root, true, workspace)
  expect((await migrated.sessionPersistence.list()).map(item => item.header.id)).toEqual([id])
  const moved = join(workspace, '.dshu', 'sessions', 'session-legacy')
  expect(existsSync(moved)).toBe(true)
  expect(existsSync(legacyDir)).toBe(false)
  expect(existsSync(projectDir(root, workspace))).toBe(false)
})

it('deletes a workspace-local session in place and keeps the retirement record', async () => {
  const root = await directory('dshu-ws-del-')
  const workspace = await directory('dshu-ws-del-folder-')
  const ctx = await backend(root, true, workspace)
  const id = await create(ctx, 'session-delete', workspace)
  const directoryPath = join(workspace, '.dshu', 'sessions', 'session-delete')
  expect(existsSync(directoryPath)).toBe(true)
  expect(await ctx.sessionPersistence.deleteSessions([id])).toEqual([id])
  expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
  await expect(readdir(directoryPath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(workspace)).not.toContain('keep.txt')
  await expect(ctx.sessionPersistence.create({
    id, version: SESSION_FORMAT_VERSION, createdAt: 2, isSeeded: false, cwd: workspace,
  })).rejects.toThrow()
})
