import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("starFloatingChatAPI", {
  collapse: (): void => {
    ipcRenderer.send("star-floating:chat-collapse");
  },
  openMainStar: (): void => {
    ipcRenderer.send("star-floating:chat-open-main");
  },
});

contextBridge.exposeInMainWorld("starDesktopAPI", {
  openLocalPath: (rawPath: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke("star-floating:chat-open-local-path", rawPath),
});
