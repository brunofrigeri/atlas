import { contextBridge, ipcRenderer } from 'electron'
import {
  COMMAND_PREFIX,
  EVENT_CHANNEL,
  type AtlasBridge,
  type AtlasEvent,
  type CommandArg,
  type CommandName,
} from '@shared/ipc'

/**
 * The narrow bridge (SPEC §2). The renderer gets exactly three things: a typed `invoke`, a
 * subscription to the single event channel, and the platform string. It never receives
 * `ipcRenderer` itself, so it cannot reach a channel that main has not declared a handler for,
 * and it never receives `fs`.
 */
const bridge: AtlasBridge = {
  invoke: <N extends CommandName>(name: N, arg: CommandArg<N>) =>
    ipcRenderer.invoke(COMMAND_PREFIX + name, arg),

  subscribe: (listener: (event: AtlasEvent) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: AtlasEvent) => listener(payload)
    ipcRenderer.on(EVENT_CHANNEL, handler)
    return () => {
      ipcRenderer.off(EVENT_CHANNEL, handler)
    }
  },

  platform: process.platform,
}

contextBridge.exposeInMainWorld('atlas', bridge)
