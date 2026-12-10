import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("starFloatingOrbAPI", {
  startDrag: (screenX: number, screenY: number): void => {
    ipcRenderer.send("star-floating:orb-drag-start", screenX, screenY);
  },
  moveDrag: (screenX: number, screenY: number): void => {
    ipcRenderer.send("star-floating:orb-drag-move", screenX, screenY);
  },
  endDrag: (): void => {
    ipcRenderer.send("star-floating:orb-drag-end");
  },
  openChat: (): void => {
    ipcRenderer.send("star-floating:orb-click");
  },
  openContextMenu: (): void => {
    ipcRenderer.send("star-floating:orb-context-menu");
  },
  hide: (): void => {
    ipcRenderer.send("star-floating:orb-hide");
  },
});
