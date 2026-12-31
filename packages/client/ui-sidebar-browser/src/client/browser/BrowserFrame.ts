/** Carrier-neutral page navigation and observable state. */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { BrowserCommentTarget } from '../../types.ts'
import type { BrowserTarget } from './url.ts'

/** A loading failure, optionally carrying the underlying browser's diagnostic. */
export interface BrowserLoadError {
  readonly code: number | undefined
  readonly description: string | undefined
}

/** State consumed by common browser chrome, without DOM or carrier identifiers. */
export interface BrowserFrameState {
  readonly target: BrowserTarget | undefined
  readonly address: 'empty' | 'requested' | 'observed' | 'unknown'
  readonly loading: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly error: BrowserLoadError | undefined
  /** Undefined when this provider does not expose a sandbox control. */
  readonly sandboxEnabled: boolean | undefined
}

/** Optional iframe policy control, not an Electron process-sandbox switch. */
export interface BrowserSandboxControl {
  /** @param enabled - whether the provider's embedding sandbox is enforced. */
  setEnabled(enabled: boolean): void
}

/** Page-region capture for comments; unsupported carriers simply omit it. */
export interface BrowserCommentControl {
  /** @returns the page's current text selection, if readable and nonblank. */
  selection(): Promise<BrowserCommentTarget | undefined>
  /** Arm a one-shot click capture; the next click in the page picks an element. */
  armElementPick(): Promise<void>
  /** @returns the picked element descriptor once clicked, consuming it. */
  pickResult(): Promise<BrowserCommentTarget | undefined>
  /** @returns the element currently hovered while a pick is armed, without consuming it. */
  pickHover(): Promise<BrowserCommentTarget | undefined>
  /** Cancel an armed pick without capturing anything. */
  disarmElementPick(): void
}

/** Describe an element for a comment target: CSS-style path, own text and box. */
export function describeElementForComment(element: Element): BrowserCommentTarget {
  const path: string[] = []
  let node: Element | null = element
  while (node !== null && path.length < 4) {
    let segment = node.tagName.toLowerCase()
    if (node.id !== '') segment += `#${node.id}`
    else {
      const raw = node instanceof SVGElement ? node.getAttribute('class') ?? '' : node.className
      const classes = (typeof raw === 'string' ? raw : '').trim().split(/\s+/u).filter(Boolean).slice(0, 2)
      if (classes.length > 0) segment += `.${classes.join('.')}`
    }
    path.unshift(segment)
    node = node.parentElement
  }
  const rect = element.getBoundingClientRect()
  const text = (element instanceof HTMLElement ? element.innerText : element.textContent).trim().slice(0, 300)
  return { kind: 'element', text, detail: path.join(' > '),
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } }
}

/** Navigation owns page lifetime; mounting and hiding belong to BrowserPresentation. */
export interface BrowserFrame extends HostObservable<BrowserFrameState> {
  readonly sandbox?: BrowserSandboxControl
  /** Recreate native networking after a conversation or transport change, when supported. */
  refreshNetwork?(): void
  /** Page-region capture for comments, when the carrier can read its page. */
  readonly comment?: BrowserCommentControl
  /** @param target - validated HTTP(S) address; loading failures are published in state. */
  loadUrl(target: BrowserTarget): void
  /** Move backward when the provider reports an available entry. */
  goBack(): void
  /** Move forward when the provider reports an available entry. */
  goForward(): void
  /** Reload the current address without creating a new history entry. */
  reload(): void
  /** @returns after the page, listeners and pending initialization have been released; repeated calls join disposal. */
  dispose(): Promise<void>
}

/**
 * Create idle navigation state without a page target.
 * @returns state before any page has been requested.
 */
export function emptyBrowserFrame(): BrowserFrameState {
  return { target: undefined, address: 'empty', loading: false, canGoBack: false, canGoForward: false,
    error: undefined, sandboxEnabled: undefined }
}
