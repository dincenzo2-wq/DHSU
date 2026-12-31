/** Iframe navigation provider with bounded application-known history. */
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { IframePresentation } from './view/IframePresentation.ts'
import type { BrowserCommentTarget } from '../../types.ts'
import { describeElementForComment, emptyBrowserFrame, type BrowserCommentControl, type BrowserFrame, type BrowserFrameState, type BrowserLoadError, type BrowserSandboxControl } from './BrowserFrame.ts'
import type { BrowserPageOptions } from './BrowserPage.ts'
import { BrowserNavigation } from './BrowserNavigation.ts'
import type { BrowserTarget } from './url.ts'

/** Owns iframe navigation; the view reports loads without reading cross-origin content. */
export class IframeImpl implements BrowserFrame {
  readonly sandbox: BrowserSandboxControl = { setEnabled: (enabled) => { this.setSandbox(enabled) } }
  private readonly navigation: BrowserNavigation
  private readonly store: SnapshotStore<BrowserFrameState>
  private sandboxed = true
  private error: BrowserLoadError | undefined
  private disposed = false
  private disposal: Promise<void> | undefined
  private pickHandler: ((event: Event) => void) | undefined
  private pickValue: BrowserCommentTarget | undefined
  private hoverHandler: ((event: Event) => void) | undefined
  private hoverValue: BrowserCommentTarget | undefined
  private hoverEl: { readonly el: Element; readonly outline: string; readonly offset: string } | undefined
  /** Same-origin only: cross-origin frames throw when their document is read. */
  readonly comment: BrowserCommentControl = {
    selection: () => {
      const doc = this.sameOriginDocument()
      const text = doc?.getSelection()?.toString() ?? ''
      return Promise.resolve(text.trim() === '' ? undefined : { kind: 'text', text: text.slice(0, 4000), detail: '' } as const)
    },
    armElementPick: () => {
      const doc = this.sameOriginDocument()
      if (doc === undefined) return Promise.resolve()
      this.disarmPick()
      this.pickValue = undefined
      this.hoverValue = undefined
      if (doc.getElementById('dsh-pick-cursor-style') === null) {
        const style = doc.createElement('style')
        style.id = 'dsh-pick-cursor-style'
        style.textContent = '* { cursor: crosshair !important; }'
        doc.head.appendChild(style)
      }
      const hover = (event: Event): void => {
        const target = event.target as Node | null
        if (target === null || target.nodeType !== 1) return
        const el = target as Element
        if (this.hoverEl?.el === el) return
        this.clearHoverOutline()
        const style = (el as HTMLElement).style
        this.hoverEl = { el, outline: style.outline, offset: style.outlineOffset }
        style.outline = '2px solid #2563eb'
        style.outlineOffset = '1px'
        this.hoverValue = describeElementForComment(el)
      }
      this.hoverHandler = hover
      doc.addEventListener('mousemove', hover, true)
      const handler = (event: Event): void => {
        event.preventDefault()
        event.stopPropagation()
        const target = event.target as Node | null
        const el = target !== null && target.nodeType === 1 ? target as Element : undefined
        this.disarmPick()
        if (el !== undefined) {
          const style = (el as HTMLElement).style
          style.outline = '2px solid #2563eb'; style.outlineOffset = '1px'
          this.pickValue = describeElementForComment(el)
        }
      }
      this.pickHandler = handler
      doc.addEventListener('click', handler, true)
      return Promise.resolve()
    },
    pickResult: () => {
      const value = this.pickValue
      this.pickValue = undefined
      return Promise.resolve(value)
    },
    pickHover: () => Promise.resolve(this.hoverValue),
    disarmElementPick: () => { this.disarmPick() },
  }

  private sameOriginDocument(): Document | undefined {
    try { return this.presentation.contentWindow()?.document }
    catch { return undefined }
  }

  private clearHoverOutline(): void {
    if (this.hoverEl !== undefined) {
      const style = (this.hoverEl.el as HTMLElement).style
      style.outline = this.hoverEl.outline; style.outlineOffset = this.hoverEl.offset
      this.hoverEl = undefined
    }
  }

  private disarmPick(): void {
    const doc = this.sameOriginDocument()
    if (this.pickHandler !== undefined) {
      doc?.removeEventListener('click', this.pickHandler, true)
      this.pickHandler = undefined
    }
    if (this.hoverHandler !== undefined) {
      doc?.removeEventListener('mousemove', this.hoverHandler, true)
      this.hoverHandler = undefined
    }
    this.clearHoverOutline()
    doc?.getElementById('dsh-pick-cursor-style')?.remove()
  }

  /** @param options - initial checkpoint and persistence writer. @param presentation - iframe DOM adapter. */
  constructor(private readonly options: BrowserPageOptions, private readonly presentation: IframePresentation) {
    this.navigation = new BrowserNavigation(options.initial)
    this.store = createSnapshotStore({ ...emptyBrowserFrame(), sandboxEnabled: this.sandboxed })
  }

  /**
   * Record a controlled load or a later navigation to an unreadable address.
   * @param revision - document generation whose iframe emitted load.
   */
  handleLoaded(revision: number): void {
    if (this.disposed) return
    this.navigation.frameLoaded(revision)
    this.publish()
  }

  /**
   * Publish a failure only for the current document generation.
   * @param revision - document generation whose iframe reported failure.
   */
  handleLoadFailed(revision: number): void {
    if (this.disposed || this.navigation.snapshot.request?.revision !== revision) return
    this.error = { code: undefined, description: undefined }
    this.publish()
  }

  /** @returns immutable navigation state. */
  getSnapshot = (): BrowserFrameState => this.store.getSnapshot()
  /** @param listener - state invalidation. @returns unsubscribe callback. */
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener)

  /** @param target - validated address; submitting the current address reloads it. */
  loadUrl(target: BrowserTarget): void {
    if (this.disposed) return
    const request = BrowserNavigation.current(this.navigation.snapshot)?.url === target.url
      ? this.navigation.reload() : this.navigation.navigate(target)
    this.load(request)
  }

  /** Move through application-known history while the iframe address remains known. */
  goBack(): void { if (!this.disposed) this.load(this.navigation.back()) }
  /** Move through application-known history while the iframe address remains known. */
  goForward(): void { if (!this.disposed) this.load(this.navigation.forward()) }
  /** Reload the last application-known address. */
  reload(): void { if (!this.disposed) this.load(this.navigation.reload()) }

  /** @returns after the presentation has been removed; repeated calls join disposal. */
  dispose(): Promise<void> {
    if (this.disposal !== undefined) return this.disposal
    this.disposed = true
    this.comment.disarmElementPick()
    this.presentation.dispose()
    this.disposal = Promise.resolve()
    return this.disposal
  }

  private setSandbox(enabled: boolean): void {
    if (this.disposed || enabled === this.sandboxed) return
    this.sandboxed = enabled
    if (this.store.getSnapshot().target === undefined) {
      this.store.set({ ...this.store.getSnapshot(), sandboxEnabled: enabled })
      return
    }
    this.load(this.navigation.reload())
  }

  private load(request: ReturnType<BrowserNavigation['navigate']> | undefined): void {
    if (request === undefined) return
    this.error = undefined
    this.publish()
    this.presentation.show({ target: request.target, revision: request.revision, sandboxed: this.sandboxed })
  }

  private snapshot(): BrowserFrameState {
    const state = this.navigation.snapshot
    const target = BrowserNavigation.current(state)
    return { target, address: target === undefined ? 'empty' : state.navigation.status === 'unknown' ? 'unknown' : 'requested',
      loading: state.navigation.status === 'loading' && this.error === undefined,
      canGoBack: this.navigation.canGoBack, canGoForward: this.navigation.canGoForward,
      error: this.error, sandboxEnabled: this.sandboxed }
  }

  private publish(): void {
    this.store.set(this.snapshot())
    this.options.persist(this.navigation.snapshot)
  }
}
