/** Private bridge served only in the independent session-sync window. */
export const SESSION_SYNC_IPC = {
  url: 'dsh-app://shell/session-sync.html',
  status: 'dshu-sync:status',
  action: 'dshu-sync:action',
  changed: 'dshu-sync:changed',
} as const

/** State shown by the session-sync window. */
export interface SessionSyncView {
  /** A sync or connect request is running. */
  readonly busy: boolean
  /** A GitHub token is stored. */
  readonly connected: boolean
  /** GitHub login of the stored token. */
  readonly account?: string | undefined
  /** ISO time of the last completed sync. */
  readonly lastSyncAt?: string | undefined
  /** Human summary of the last completed sync. */
  readonly lastResult?: string | undefined
  /** Last failure, cleared on the next successful run. */
  readonly error?: string | undefined
  /** Target sync repository. */
  readonly repo: string
  /** Whether a token is stored encrypted by the OS keychain. */
  readonly encrypted: boolean
}

/** Actions accepted from the session-sync window. */
export type SessionSyncAction =
  | { readonly type: 'connect'; readonly token: string }
  | { readonly type: 'disconnect' }
  | { readonly type: 'sync' }
  | { readonly type: 'reload' }

/** Page-side API exposed as `window.dshuSync`. */
export interface SessionSyncApi {
  status(): Promise<SessionSyncView>
  action(action: SessionSyncAction): Promise<void>
  subscribe(listener: (view: SessionSyncView) => void): () => void
}
