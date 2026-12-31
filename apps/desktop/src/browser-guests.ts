/** Main-process ownership and fixed isolation policy for Sidebar webview guests. */
import { randomUUID } from 'node:crypto'
import { app, session, type BrowserWindow, type Session, type WebContents } from 'electron'
import type {
  BrowserCommentTarget, DesktopBrowserLeaseId, DesktopBrowserOpenRequest, DesktopBrowserProxy, DesktopBrowserReservation,
} from '@deepseek-ai/dsh-client-ui-sidebar-browser/types'
import { DESKTOP_IPC } from './ipc.ts'
import { installBrowserProxyTrust, parseBrowserProxyCa } from './browser-trust.ts'

interface GuestLease {
  readonly owner: WebContents
  readonly partition: string
  readonly proxy?: URL
  attached: boolean
  guest?: WebContents
  releaseInput?: () => void
}

/** Fixed guest scripts for comment capture; renderer input never becomes code. */
const SELECTION_SCRIPT = `(() => {
  const selection = window.getSelection();
  if (selection === null) return null;
  const text = String(selection).slice(0, 4000);
  return text.trim() === '' ? null : { kind: 'text', text, detail: '' };
})()`

/** One-shot click capture with hover preview: outlines the hovered or clicked element. */
const ARM_PICK_SCRIPT = `(() => {
  window.__dshPickResult = null;
  window.__dshPickHover = null;
  if (window.__dshPickHandler) document.removeEventListener('click', window.__dshPickHandler, true);
  if (window.__dshPickHoverHandler) document.removeEventListener('mousemove', window.__dshPickHoverHandler, true);
  const clearHover = () => {
    const el = window.__dshPickHoverEl;
    if (el && el.style && el.__dshPickPrevOutline !== undefined) {
      el.style.outline = el.__dshPickPrevOutline;
      el.style.outlineOffset = el.__dshPickPrevOutlineOffset;
    }
    window.__dshPickHoverEl = null;
  };
  clearHover();
  const removeCursorStyle = () => { document.getElementById('dsh-pick-cursor-style')?.remove(); };
  removeCursorStyle();
  const describe = (el) => {
    const path = [];
    let node = el;
    while (node !== null && node.nodeType === 1 && path.length < 4) {
      let segment = String(node.tagName).toLowerCase();
      if (node.id) segment += '#' + node.id;
      else {
        const raw = node.className && node.className.baseVal !== undefined ? node.className.baseVal : node.className;
        const classes = String(raw || '').trim().split(/\\s+/).filter(Boolean).slice(0, 2);
        if (classes.length > 0) segment += '.' + classes.join('.');
      }
      path.unshift(segment);
      node = node.parentElement;
    }
    const rect = el.getBoundingClientRect();
    return {
      kind: 'element',
      text: String(el.innerText || el.textContent || '').trim().slice(0, 300),
      detail: path.join(' > '),
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    };
  };
  if (!document.getElementById('dsh-pick-cursor-style')) {
    const style = document.createElement('style');
    style.id = 'dsh-pick-cursor-style';
    style.textContent = '* { cursor: crosshair !important; }';
    (document.head || document.documentElement).appendChild(style);
  }
  window.__dshPickHoverHandler = (event) => {
    const target = event.target;
    if (target === null || target.nodeType !== 1) return;
    if (window.__dshPickHoverEl === target) return;
    clearHover();
    window.__dshPickHoverEl = target;
    if (target.style) {
      target.__dshPickPrevOutline = target.style.outline;
      target.__dshPickPrevOutlineOffset = target.style.outlineOffset;
      target.style.outline = '2px solid #2563eb';
      target.style.outlineOffset = '1px';
    }
    window.__dshPickHover = describe(target);
  };
  document.addEventListener('mousemove', window.__dshPickHoverHandler, true);
  window.__dshPickHandler = (event) => {
    event.preventDefault();
    event.stopPropagation();
    const target = event.target;
    if (target !== null && target.nodeType === 1) {
      clearHover();
      target.setAttribute('data-dsh-comment-outline', '1');
      if (target.style) { target.style.outline = '2px solid #2563eb'; target.style.outlineOffset = '1px'; }
      window.__dshPickResult = describe(target);
    }
    document.removeEventListener('click', window.__dshPickHandler, true);
    document.removeEventListener('mousemove', window.__dshPickHoverHandler, true);
    removeCursorStyle();
    window.__dshPickHandler = null;
    window.__dshPickHoverHandler = null;
  };
  document.addEventListener('click', window.__dshPickHandler, true);
  return true;
})()`

const PICK_RESULT_SCRIPT = `(() => {
  const value = window.__dshPickResult ?? null;
  window.__dshPickResult = null;
  return value;
})()`

const PICK_HOVER_SCRIPT = '(() => window.__dshPickHover ?? null)()'

const DISARM_PICK_SCRIPT = `(() => {
  if (window.__dshPickHandler) document.removeEventListener('click', window.__dshPickHandler, true);
  if (window.__dshPickHoverHandler) document.removeEventListener('mousemove', window.__dshPickHoverHandler, true);
  const el = window.__dshPickHoverEl;
  if (el && el.style && el.__dshPickPrevOutline !== undefined) {
    el.style.outline = el.__dshPickPrevOutline;
    el.style.outlineOffset = el.__dshPickPrevOutlineOffset;
  }
  document.getElementById('dsh-pick-cursor-style')?.remove();
  window.__dshPickHandler = null;
  window.__dshPickHoverHandler = null;
  window.__dshPickHoverEl = null;
  window.__dshPickHover = null;
  window.__dshPickResult = null;
  return true;
})()`

/** Validate a guest-produced comment target before it crosses to the renderer. */
function sanitizeCommentTarget(value: unknown): BrowserCommentTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (record.kind !== 'text' && record.kind !== 'element') return undefined
  if (typeof record.text !== 'string') return undefined
  const text = record.text.slice(0, 4000)
  if (text.trim() === '') return undefined
  const detail = typeof record.detail === 'string' ? record.detail.slice(0, 300) : ''
  let rect: BrowserCommentTarget['rect']
  if (typeof record.rect === 'object' && record.rect !== null) {
    const box = record.rect as Record<string, unknown>
    const numbers = [box.x, box.y, box.width, box.height]
    if (numbers.every(n => typeof n === 'number' && Number.isFinite(n))) {
      rect = {
        x: Math.max(0, Math.round(box.x as number)), y: Math.max(0, Math.round(box.y as number)),
        width: Math.min(100_000, Math.max(0, Math.round(box.width as number))),
        height: Math.min(100_000, Math.max(0, Math.round(box.height as number))),
      }
    }
  }
  return { kind: record.kind, text, detail, rect }
}

/** Owns workspace and proxied-conversation storage independently from individual guests. */
export class DesktopBrowserGuests {
  private readonly partitions = new Map<string, Promise<string>>()
  private readonly leases = new Map<DesktopBrowserLeaseId, GuestLease>()

  /**
   * @param hostUrl - Current authenticated DSH Host, which guests cannot request.
   * @param readCertificate - Authenticated Host lookup for the exact issued route.
   */
  constructor(private readonly hostUrl: () => string | undefined,
    private readonly readCertificate: (proxy: DesktopBrowserProxy) => Promise<string | null>) {}

  /**
   * Reserve one guest after its process-local storage and optional proxy are ready.
   * @param owner - authenticated primary application WebContents.
   * @param workspace - workspace identity received over IPC.
   * @param routing - 此会话已获授权的本机 HTTP 代理。
   * @returns opaque lease and the partition approved for it.
   */
  async acquire(owner: WebContents, workspace: unknown, routing?: unknown): Promise<DesktopBrowserReservation> {
    if (typeof workspace !== 'string' || workspace.length === 0 || workspace.length > 4096) {
      throw new Error('desktop browser: a workspace storage identity is required')
    }
    const proxy = this.proxy(routing)
    const endpoint = proxy === undefined ? undefined : new URL(proxy.server)
    const pem = proxy === undefined ? null : await this.readCertificate(proxy)
    const certificate = pem === null ? undefined : parseBrowserProxyCa(pem)
    const key = JSON.stringify([workspace, proxy?.sessionId, proxy?.server, certificate?.fingerprint256])
    let pending = this.partitions.get(key)
    if (pending === undefined) {
      const selected = `dsh-sidebar-browser-${randomUUID()}`
      const browserSession = session.fromPartition(selected)
      this.configureSession(browserSession)
      pending = (endpoint === undefined ? Promise.resolve() : browserSession.setProxy({
        mode: 'fixed_servers', proxyRules: endpoint.origin, proxyBypassRules: '<-loopback>',
      })).then(() => {
        if (certificate !== undefined) installBrowserProxyTrust(browserSession, certificate)
        return selected
      }).catch((error: unknown) => {
        if (this.partitions.get(key) === pending) this.partitions.delete(key)
        throw error
      })
      this.partitions.set(key, pending)
    }
    const partition = await pending
    if (owner.isDestroyed()) throw new Error('desktop browser: application window closed during reservation')
    const lease = randomUUID() as DesktopBrowserLeaseId
    this.leases.set(lease, { owner, partition, attached: false, ...endpoint === undefined ? {} : { proxy: endpoint } })
    return { lease, partition }
  }

  private proxy(value: unknown): DesktopBrowserProxy | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'object' || value === null || !('sessionId' in value) || !('server' in value)
      || typeof value.sessionId !== 'string' || value.sessionId.length === 0 || value.sessionId.length > 4096
      || typeof value.server !== 'string' || value.server.length > 256) {
      throw new Error('desktop browser: invalid proxy reservation')
    }
    let server: URL
    try { server = new URL(value.server) }
    catch { throw new Error('desktop browser: invalid proxy address') }
    const hasLeaseCredential = server.username === 'dsh' && /^[A-Za-z0-9_-]{43}$/u.test(server.password)
    if (server.protocol !== 'http:' || server.hostname !== '127.0.0.1' || server.port === ''
      || !hasLeaseCredential && (server.username !== '' || server.password !== '')
      || server.pathname !== '/' || server.search !== '' || server.hash !== '') {
      throw new Error('desktop browser: invalid loopback HTTP proxy endpoint')
    }
    return { sessionId: value.sessionId as DesktopBrowserProxy['sessionId'], server: server.href.slice(0, -1) }
  }

  /**
   * Release only a lease issued to this application window; workspace storage survives.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   */
  async release(owner: WebContents, id: unknown): Promise<void> {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const key = id as DesktopBrowserLeaseId
    const lease = this.leases.get(key)
    if (lease === undefined) return
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    lease.releaseInput?.()
    this.leases.delete(key)
    const guest = lease.guest
    if (guest !== undefined && !guest.isDestroyed()) {
      const destroyed = new Promise<void>((resolve) => { guest.once('destroyed', resolve) })
      guest.close({ waitForBeforeUnload: false })
      await destroyed
    }
  }

  /**
   * Read the guest's current text selection through a fixed script.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   * @returns the sanitized selection target, when the guest can provide one.
   */
  async selection(owner: WebContents, id: unknown): Promise<BrowserCommentTarget | undefined> {
    const guest = this.guestFor(owner, id)
    if (guest === undefined) return undefined
    return sanitizeCommentTarget(await guest.executeJavaScript(SELECTION_SCRIPT))
  }

  /**
   * Arm the one-shot element-pick click capture inside the guest.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   */
  async armElementPick(owner: WebContents, id: unknown): Promise<void> {
    const guest = this.guestFor(owner, id)
    if (guest !== undefined) await guest.executeJavaScript(ARM_PICK_SCRIPT)
  }

  /**
   * Consume the picked element descriptor stored by an armed pick.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   * @returns the sanitized element target, once clicked.
   */
  async pickResult(owner: WebContents, id: unknown): Promise<BrowserCommentTarget | undefined> {
    const guest = this.guestFor(owner, id)
    if (guest === undefined) return undefined
    return sanitizeCommentTarget(await guest.executeJavaScript(PICK_RESULT_SCRIPT))
  }

  /**
   * Read the element currently hovered by an armed pick, without consuming it.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   * @returns the sanitized hover descriptor, while a pick is armed.
   */
  async pickHover(owner: WebContents, id: unknown): Promise<BrowserCommentTarget | undefined> {
    const guest = this.guestFor(owner, id)
    if (guest === undefined) return undefined
    return sanitizeCommentTarget(await guest.executeJavaScript(PICK_HOVER_SCRIPT))
  }

  /**
   * Remove any armed pick capture from the guest without picking.
   * @param owner - authenticated IPC sender.
   * @param id - lease received over IPC.
   */
  async disarmElementPick(owner: WebContents, id: unknown): Promise<void> {
    const guest = this.guestFor(owner, id)
    if (guest !== undefined) await guest.executeJavaScript(DISARM_PICK_SCRIPT)
  }

  /** Resolve an owned, attached guest for lease-scoped comment capture. */
  private guestFor(owner: WebContents, id: unknown): WebContents | undefined {
    if (typeof id !== 'string') throw new Error('desktop browser: invalid guest lease')
    const lease = this.leases.get(id as DesktopBrowserLeaseId)
    if (lease === undefined) return undefined
    if (lease.owner !== owner) throw new Error('desktop browser: guest belongs to another window')
    return lease.guest !== undefined && !lease.guest.isDestroyed() ? lease.guest : undefined
  }

  /**
   * Install attachment checks before the application document can create a webview.
   * @param window - primary application window.
   * @param attachInput - attaches native input after guest ownership is verified and returns its disposer.
   */
  bind(window: BrowserWindow, attachInput: (guest: WebContents, name: DesktopBrowserLeaseId) => () => void): void {
    const owner = window.webContents
    owner.on('will-attach-webview', (event, preferences, params) => {
      const id = typeof params.src === 'string' && params.src.startsWith('about:blank#')
        ? params.src.slice('about:blank#'.length) : ''
      const lease = this.leases.get(id as DesktopBrowserLeaseId)
      if (lease === undefined || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault()
        return
      }
      lease.attached = true
      // Keep Electron's allowpopups dispatch flag; the guest handler still denies native windows.
      for (const key of Object.keys(preferences)) {
        if (key !== 'disablePopups') Reflect.deleteProperty(preferences, key)
      }
      Object.assign(preferences, {
        partition: lease.partition,
        nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
        contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false,
        webviewTag: false, plugins: false, navigateOnDragDrop: false, disableDialogs: true,
        devTools: !app.isPackaged,
      })
      params.httpreferrer = ''
    })
    owner.on('did-attach-webview', (_event, guest) => {
      let attachedLease: DesktopBrowserLeaseId | undefined
      // The first document is an inert about:blank carrying the approved lease.
      // Bind on the main-process event before the renderer can navigate the ready guest.
      guest.once('dom-ready', () => {
        const url = guest.getURL()
        const id = (url.startsWith('about:blank#') ? url.slice('about:blank#'.length) : '') as DesktopBrowserLeaseId
        const lease = this.leases.get(id)
        if (lease === undefined || lease.owner !== owner || lease.guest !== undefined) {
          guest.close({ waitForBeforeUnload: false })
          return
        }
        lease.guest = guest
        attachedLease = id
        lease.releaseInput = attachInput(guest, id)
        guest.once('destroyed', () => { lease.releaseInput?.(); this.leases.delete(id) })
      })
      guest.setWindowOpenHandler(({ url, postBody }) => {
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        if (attachedLease !== undefined && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed()
          && postBody === undefined && this.allowedNavigation(url)) {
          const request: DesktopBrowserOpenRequest = { lease: attachedLease, url: new URL(url).href }
          owner.send(DESKTOP_IPC.browserOpenRequested, request)
        }
        return { action: 'deny' }
      })
      guest.on('will-frame-navigate', (event) => {
        if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault()
      })
      guest.on('will-redirect', (event, url, _inPlace, mainFrame) => {
        if (mainFrame && !this.allowedNavigation(url)) event.preventDefault()
      })
      guest.on('will-attach-webview', (event) => { event.preventDefault() })
      guest.on('login', (event, _details, authInfo, callback) => {
        event.preventDefault()
        const lease = attachedLease === undefined ? undefined : this.leases.get(attachedLease)
        const proxy = lease?.guest === guest ? lease.proxy : undefined
        if (proxy?.password && authInfo.isProxy && authInfo.scheme.toLowerCase() === 'basic'
          && authInfo.host === proxy.hostname && authInfo.port === Number(proxy.port)) {
          callback(proxy.username, proxy.password)
        } else callback()
      })
    })
    const releaseAll = (): void => {
      for (const [id, lease] of this.leases) {
        if (lease.owner === owner) void this.release(owner, id).catch((error: unknown) => { console.error(error) })
      }
    }
    owner.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) releaseAll()
    })
    owner.on('render-process-gone', releaseAll)
    owner.once('destroyed', releaseAll)
  }

  private configureSession(browserSession: Session): void {
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.setDevicePermissionHandler(() => false)
    browserSession.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    browserSession.on('will-download', (event) => { event.preventDefault() })
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      const url = new URL(details.url)
      const network = ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)
      callback({ cancel: network
        ? url.username !== '' || url.password !== '' || this.isApplicationHost(url)
        : !['about:', 'data:', 'blob:'].includes(url.protocol) })
    })
  }

  private allowedNavigation(value: string): boolean {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
      && !this.isApplicationHost(url)
  }

  private isApplicationHost(url: URL): boolean {
    const value = this.hostUrl()
    if (value === undefined) return false
    const host = new URL(value)
    return url.port === host.port
      && (url.hostname === host.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  }
}
