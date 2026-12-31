// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { InstructionsFileView, InstructionsReadValue, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { RulesEditor } from '../src/client/RulesEditor.tsx'
import { zh } from '../src/client/locales.ts'

const WS = 'ws-1' as WorkspaceId

function file(overrides: Partial<InstructionsFileView> = {}): InstructionsFileView {
  return { path: '/home/user/AGENTS.md', exists: false, content: '', bytes: 0, ...overrides }
}

function readValue(overrides: Partial<InstructionsReadValue> = {}): InstructionsReadValue {
  return {
    global: file({ path: '/home/user/.dsh/AGENTS.md' }),
    workspace: file({ path: '/work/app/AGENTS.md' }),
    workspacePath: '/work/app',
    workspaceIsGitRoot: true,
    ...overrides,
  }
}

afterEach(() => { cleanup() })

function translate(key: string, params?: Record<string, unknown>): string {
  const template = (zh as Record<string, string>)[key] ?? key
  return params === undefined ? template : template.replace(/\{(\w+)\}/gu, (_m, name: string) => {
    const value = params[name]
    return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
  })
}

function setup(options: {
  read?: InstructionsReadValue
  writeError?: unknown
  workspace?: boolean
} = {}) {
  const readInstructions = vi.fn(async (_id?: WorkspaceId) => options.read ?? readValue())
  const writeInstructions = vi.fn(async (input: { content: string; expectedUpdatedAt?: string }) => {
    if (options.writeError !== undefined) throw options.writeError
    return file({ exists: input.content.trim() !== '', content: input.content,
      bytes: input.content.length, updatedAt: '2026-01-01T01:00:00.000Z' })
  })
  const view = render(
    <RulesEditor
      {...options.workspace === false ? {} : { workspaceId: WS }}
      readInstructions={readInstructions}
      writeInstructions={writeInstructions}
      t={translate}
    />,
  )
  return { view, readInstructions, writeInstructions }
}

describe('RulesEditor', () => {
  it('fills a website template in one click and saves with the read stamp', async () => {
    const { view, writeInstructions } = setup()
    fireEvent.click(await view.findByRole('button', { name: zh['rules.template.website.title'] }))
    const field = view.getByPlaceholderText(zh['rules.placeholder']) as HTMLTextAreaElement
    expect(field.value).toContain('npm install')
    fireEvent.change(field, { target: { value: `${field.value}- fix the header\n` } })
    fireEvent.click(view.getByRole('button', { name: zh['rules.save'] }))
    await waitFor(() => { expect(writeInstructions).toHaveBeenCalledTimes(1) })
    expect(writeInstructions).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: WS, expectedUpdatedAt: '',
    }))
    expect(await view.findByText(zh['rules.saved'])).toBeDefined()
  })

  it('shows the load chain and a missing-file marker', async () => {
    const { view } = setup()
    expect(await view.findByText(zh['rules.chainTitle'])).toBeDefined()
    expect(view.getAllByText(zh['rules.missing'])).toHaveLength(2)
  })

  it('warns on a stale-stamp conflict and reloads on request', async () => {
    const conflict = Object.assign(new Error('changed'), { rpcError: { code: 'workspace/instructions-conflict' } })
    const { view, readInstructions } = setup({ writeError: conflict })
    const field = await view.findByPlaceholderText(zh['rules.placeholder'])
    fireEvent.change(field, { target: { value: '# Rules\n' } })
    fireEvent.click(view.getByRole('button', { name: zh['rules.save'] }))
    expect(await view.findByText(zh['rules.conflict'])).toBeDefined()
    const before = readInstructions.mock.calls.length
    fireEvent.click(view.getByRole('button', { name: zh['rules.reload'] }))
    await waitFor(() => { expect(readInstructions.mock.calls.length).toBeGreaterThan(before) })
  })

  it('warns when the draft exceeds the 64 KB budget', async () => {
    const { view } = setup()
    const field = await view.findByPlaceholderText(zh['rules.placeholder'])
    fireEvent.change(field, { target: { value: 'x'.repeat(70_000) } })
    expect(await view.findByText(zh['rules.overBudget'])).toBeDefined()
  })

  it('warns when the workspace folder is not a git root', async () => {
    const { view } = setup({ read: readValue({ workspaceIsGitRoot: false }) })
    expect(await view.findByText(zh['rules.noGitRoot'])).toBeDefined()
  })
})
