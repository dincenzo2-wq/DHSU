import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceId } from '../src/types.ts'
import { WorkspaceCommands } from '../src/commands.ts'

const WS = 'ws-instructions' as WorkspaceId
const dirs: string[] = []
const savedHome = process.env.DSH_HOME

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-instructions-'))
  dirs.push(root)
  const home = join(root, 'dsh-home')
  const workspaceRoot = join(root, 'workspace')
  mkdirSync(home, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  process.env.DSH_HOME = home
  const workspace = {
    id: WS, defaultEnvironmentId: 'env-1', title: 'WS', sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const ctx = {
    workspaceRegistry: {
      get: (id: string) => id === WS ? workspace : undefined,
      environments: {
        mainDirectory: () => workspaceRoot,
        require: () => ({ updatedAt: '2026-01-01T00:00:00.000Z' }),
      },
    },
  } as unknown as Context
  return { commands: new WorkspaceCommands(ctx), home, workspaceRoot }
}

beforeEach(() => { /* env is set per fixture */ })
afterEach(() => {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('WorkspaceCommands instructions', () => {
  it('reads missing global and workspace files as absent, with the git-root fact', async () => {
    const { commands, home, workspaceRoot } = fixture()
    const before = await commands.readInstructions({ workspaceId: WS })
    expect(before.global).toMatchObject({ path: join(home, 'AGENTS.md'), exists: false, content: '', bytes: 0 })
    expect(before.workspace).toMatchObject({ path: join(workspaceRoot, 'AGENTS.md'), exists: false })
    expect(before.workspaceIsGitRoot).toBe(false)
    mkdirSync(join(workspaceRoot, '.git'))
    const after = await commands.readInstructions({ workspaceId: WS })
    expect(after.workspaceIsGitRoot).toBe(true)
  })

  it('writes the workspace file, then refuses a stale-stamp overwrite', async () => {
    const { commands, workspaceRoot } = fixture()
    const written = await commands.writeInstructions({ workspaceId: WS, content: '# Rules\n- one\n', expectedUpdatedAt: '' })
    expect(written.file.exists).toBe(true)
    expect(readFileSync(join(workspaceRoot, 'AGENTS.md'), 'utf8')).toBe('# Rules\n- one\n')

    await expect(commands.writeInstructions({
      workspaceId: WS, content: '# Rules\n- overwritten\n', expectedUpdatedAt: '',
    })).rejects.toThrow(/changed since it was read/u)
    expect(readFileSync(join(workspaceRoot, 'AGENTS.md'), 'utf8')).toBe('# Rules\n- one\n')

    const current = await commands.readInstructions({ workspaceId: WS })
    const updated = await commands.writeInstructions({
      workspaceId: WS, content: '# Rules\n- two\n', expectedUpdatedAt: current.workspace!.updatedAt ?? '',
    })
    expect(updated.file.content).toBe('# Rules\n- two\n')
  })

  it('removes the file when the saved content is blank', async () => {
    const { commands, workspaceRoot } = fixture()
    await commands.writeInstructions({ workspaceId: WS, content: '# Rules\n', expectedUpdatedAt: '' })
    expect(existsSync(join(workspaceRoot, 'AGENTS.md'))).toBe(true)
    const removed = await commands.writeInstructions({ workspaceId: WS, content: '  \n' })
    expect(removed.file.exists).toBe(false)
    expect(existsSync(join(workspaceRoot, 'AGENTS.md'))).toBe(false)
  })

  it('writes the global file under DSH_HOME when no workspace is named', async () => {
    const { commands, home } = fixture()
    const written = await commands.writeInstructions({ content: '# Global\n', expectedUpdatedAt: '' })
    expect(written.file.path).toBe(join(home, 'AGENTS.md'))
    expect(readFileSync(join(home, 'AGENTS.md'), 'utf8')).toBe('# Global\n')
    const read = await commands.readInstructions({})
    expect(read.global.content).toBe('# Global\n')
    expect(read.workspace).toBeUndefined()
  })
})
