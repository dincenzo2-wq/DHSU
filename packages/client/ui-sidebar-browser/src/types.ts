/** Type-only Electron bridge declarations shared by the desktop shell and browser provider. */
import type { Branded } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Host-issued routing for one Security conversation's native browser. */
export interface DesktopBrowserProxy {
  readonly sessionId: SessionId
  readonly server: string
}

/** Main-issued identity of one guest reservation. */
export type DesktopBrowserLeaseId = Branded<'DesktopBrowserLeaseId'>

/** A guest's approved, process-local storage partition. */
export interface DesktopBrowserReservation {
  readonly lease: DesktopBrowserLeaseId
  readonly partition: string
}

/** Main-approved request to open an HTTP(S) page from an existing guest. */
export interface DesktopBrowserOpenRequest {
  readonly lease: DesktopBrowserLeaseId
  readonly url: string
}

/** One page region captured for a comment: selected text, or a picked element's descriptor. */
export interface BrowserCommentTarget {
  /** Whether the target came from a text selection or an element pick. */
  readonly kind: 'text' | 'element'
  /** Selected text, or the picked element's own text (length-capped by the producer). */
  readonly text: string
  /** Short human-readable descriptor, e.g. a CSS-style element path. */
  readonly detail: string
  /** Element bounding box in page viewport coordinates, when picked by element. */
  readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined
}

/** Origin-scoped operations; no Electron objects or arbitrary IPC cross this interface. */
export interface DesktopBrowserBridge {
  /** Present when the native shell accepts session-scoped proxy reservations. */
  readonly proxyRouting?: true
  /**
   * @param workspace - resolved storage account.
   * @param proxy - optional conversation-owned local proxy.
   * @returns One approved guest reservation.
   */
  acquire(workspace: string, proxy?: DesktopBrowserProxy): Promise<DesktopBrowserReservation>
  /** @param lease - the caller's reservation. @returns after its guest has been destroyed. */
  release(lease: DesktopBrowserLeaseId): Promise<void>
  /** @param lease - originating guest. @param listener - approved URL consumer. @returns unsubscribe callback. */
  onOpenRequested(lease: DesktopBrowserLeaseId, listener: (url: string) => void): () => void
  /** @param lease - originating guest. @returns the guest's current text selection, if any. */
  selection(lease: DesktopBrowserLeaseId): Promise<BrowserCommentTarget | undefined>
  /** @param lease - originating guest. Arms a one-shot click capture inside the guest page. */
  armElementPick(lease: DesktopBrowserLeaseId): Promise<void>
  /** @param lease - originating guest. @returns the picked element once clicked, consuming it. */
  pickResult(lease: DesktopBrowserLeaseId): Promise<BrowserCommentTarget | undefined>
  /** @param lease - originating guest. @returns the element currently hovered while a pick is armed. */
  pickHover(lease: DesktopBrowserLeaseId): Promise<BrowserCommentTarget | undefined>
  /** @param lease - originating guest. Removes any armed click capture without picking. */
  disarmElementPick(lease: DesktopBrowserLeaseId): Promise<void>
}
