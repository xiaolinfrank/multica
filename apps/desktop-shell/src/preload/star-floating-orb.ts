import { ipcRenderer } from "electron";

window.addEventListener("DOMContentLoaded", () => {
  document.querySelector("button")?.addEventListener("click", () => {
    ipcRenderer.send("star-floating:click");
  });
});
