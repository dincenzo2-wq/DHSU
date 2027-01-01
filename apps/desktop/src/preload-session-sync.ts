/** Isolated bridge for the shell-owned session-sync window. */
import { contextBridge, ipcRenderer } from 'electron'
import { SESSION_SYNC_IPC, type SessionSyncAction, type SessionSyncApi, type SessionSyncView } from './session-sync-ipc.ts'

const api: SessionSyncApi = {
  status: () => ipcRenderer.invoke(SESSION_SYNC_IPC.status) as Promise<SessionSyncView>,
  action: (action: SessionSyncAction) => ipcRenderer.invoke(SESSION_SYNC_IPC.action, action) as Promise<void>,
  subscribe: (listener) => {
    const receive = (_event: Electron.IpcRendererEvent, view: SessionSyncView): void => { listener(view) }
    ipcRenderer.on(SESSION_SYNC_IPC.changed, receive)
    return () => { ipcRenderer.removeListener(SESSION_SYNC_IPC.changed, receive) }
  },
}
if (location.href === SESSION_SYNC_IPC.url) contextBridge.exposeInMainWorld('dshuSync', api)
