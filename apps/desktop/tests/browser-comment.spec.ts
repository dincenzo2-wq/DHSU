import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserCommentTarget, DesktopBrowserLeaseId, DesktopBrowserReservation } from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'

vi.mock('electron', () => ({ app: { isPackaged: true }, session: { fromPartition: () => ({
  setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
  setDisplayMediaRequestHandler: vi.fn(), on: vi.fn(), webRequest: { onBeforeRequest: vi.fn() },
}) } }))

const { DesktopBrowserGuests } = await import('../src/browser-guests.ts')

type GuestsFixture = {
  acquire(owner: WebContents, workspace: unknown): Promise<DesktopBrowserReservation>
  selection(owner: WebContents, id: unknown): Promise<BrowserCommentTarget | undefined>
  armElementPick(owner: WebContents, id: unknown): Promise<void>
  pickResult(owner: WebContents, id: unknown): Promise<BrowserCommentTarget | undefined>
  pickHover(owner: WebContents, id: unknown): Promise<BrowserCommentTarget | undefined>
  disarmElementPick(owner: WebContents, id: unknown): Promise<void>
  bind(window: BrowserWindow, attachInput: (guest: WebContents, name: DesktopBrowserLeaseId) => () => void): void
}

async function fixture(result: unknown) {
  const guests = new DesktopBrowserGuests(() => undefined, async () => null) as unknown as GuestsFixture
  const owner = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() }) as unknown as WebContents & EventEmitter
  const executeJavaScript = vi.fn(async (_code: string) => result)
  const reservation = await guests.acquire(owner, 'cwd:/workspace')
  const guest = Object.assign(new EventEmitter(), {
    getURL: () => `about:blank#${reservation.lease}`,
    isDestroyed: () => false,
    setWindowOpenHandler: vi.fn(),
    setIgnoreMenuShortcuts: vi.fn(),
    executeJavaScript,
    close: vi.fn(),
  })
  const window = { webContents: owner } as unknown as BrowserWindow
  guests.bind(window, () => () => {})
  owner.emit('did-attach-webview', {}, guest)
  guest.emit('dom-ready')
  return { guests, owner, guest, executeJavaScript, lease: reservation.lease }
}

it('returns a sanitized text selection for the owning guest', async () => {
  const { guests, owner, lease, executeJavaScript } = await fixture({ kind: 'text', text: '  hello world  ', detail: 42 })
  await expect(guests.selection(owner, lease)).resolves.toEqual({ kind: 'text', text: '  hello world  ', detail: '', rect: undefined })
  expect(executeJavaScript.mock.calls[0]![0]).toContain('getSelection')
})

it('drops malformed comment targets from the guest', async () => {
  const badKind = await fixture({ kind: 'script', text: 'x', detail: '' })
  await expect(badKind.guests.selection(badKind.owner, badKind.lease)).resolves.toBeUndefined()
  const badText = await fixture({ kind: 'text', text: 42, detail: '' })
  await expect(badText.guests.selection(badText.owner, badText.lease)).resolves.toBeUndefined()
  const blank = await fixture({ kind: 'text', text: '   ', detail: '' })
  await expect(blank.guests.selection(blank.owner, blank.lease)).resolves.toBeUndefined()
})

it('keeps a picked element but drops an invalid box', async () => {
  const { guests, owner, lease } = await fixture({ kind: 'element', text: 'Buy', detail: 'main > button',
    rect: { x: 'a', y: 1, width: 2, height: 3 } })
  await expect(guests.pickResult(owner, lease)).resolves.toEqual({ kind: 'element', text: 'Buy', detail: 'main > button', rect: undefined })
})

it('rejects comment capture for a guest owned by another window', async () => {
  const { guests, lease } = await fixture({ kind: 'text', text: 'x', detail: '' })
  const stranger = new EventEmitter() as unknown as WebContents
  await expect(guests.selection(stranger, lease)).rejects.toThrow('belongs to another window')
})

it('arms and disarms the pick with fixed guest scripts', async () => {
  const { guests, owner, lease, executeJavaScript } = await fixture(null)
  await guests.armElementPick(owner, lease)
  await guests.disarmElementPick(owner, lease)
  const scripts = executeJavaScript.mock.calls.map(([code]) => code)
  expect(scripts[0]).toContain('__dshPickHandler')
  expect(scripts[0]).toContain("addEventListener('mousemove'")
  expect(scripts[0]).toContain('__dshPickHover')
  expect(scripts[0]).toContain('dsh-pick-cursor-style')
  expect(scripts[1]).toContain('removeEventListener')
  expect(scripts[1]).toContain('mousemove')
})

it('returns the sanitized hovered element while picking', async () => {
  const { guests, owner, lease, executeJavaScript } = await fixture({ kind: 'element', text: 'Search',
    detail: 'main > div.search > input', rect: { x: 1, y: 2, width: 300, height: 40 } })
  await expect(guests.pickHover(owner, lease)).resolves.toEqual({ kind: 'element', text: 'Search',
    detail: 'main > div.search > input', rect: { x: 1, y: 2, width: 300, height: 40 } })
  expect(executeJavaScript.mock.calls[0]![0]).toContain('__dshPickHover')
})
