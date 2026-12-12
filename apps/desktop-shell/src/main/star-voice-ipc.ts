import { ipcMain } from "electron";
import type { IpcMainEvent, IpcMainInvokeEvent } from "electron";
import type { StarMicPermission, StarVoiceAvailability, StarVoiceStartResult } from "../shared/types";
import type { createMicPermission } from "./mic-permission";
import type { StarFloatingController } from "./star-floating";
import type { StarVoiceBridge } from "./star-voice-bridge";

type VoiceEvent = IpcMainEvent | IpcMainInvokeEvent;

interface VoiceIpcOptions {
  bridge: Pick<StarVoiceBridge, "start" | "sendAudio" | "stop" | "cancel">;
  micPermission: ReturnType<typeof createMicPermission>;
  isTrustedStarSender: (event: VoiceEvent) => boolean;
  floating: Pick<StarFloatingController, "isTrustedChatSender">;
  getAvailability: () => StarVoiceAvailability;
}

export function installStarVoiceIpc({
  bridge, micPermission, isTrustedStarSender, floating, getAvailability,
}: VoiceIpcOptions): void {
  // Only voice channels are shared. The floating page gets no other Star privileges.
  const isTrustedVoiceSender = (event: VoiceEvent): boolean =>
    (event.senderFrame === event.sender.mainFrame && isTrustedStarSender(event)) ||
    floating.isTrustedChatSender(event);

  ipcMain.handle("star:voice-get-availability", (event): StarVoiceAvailability => {
    if (!isTrustedVoiceSender(event)) return { enabled: false, reason: "unknown" };
    return getAvailability();
  });
  ipcMain.handle("star:voice-get-mic-permission", (event): StarMicPermission =>
    isTrustedVoiceSender(event) ? micPermission.getMicPermission() : "unsupported",
  );
  ipcMain.handle("star:voice-request-mic-permission", (event) =>
    isTrustedVoiceSender(event) ? micPermission.requestMicPermission() : "unsupported",
  );
  ipcMain.handle("star:voice-open-mic-settings", (event) =>
    isTrustedVoiceSender(event) ? micPermission.openMicSettings() : { ok: false },
  );
  ipcMain.handle("star:voice-start", (event, options: unknown): Promise<StarVoiceStartResult> | StarVoiceStartResult => {
    if (!isTrustedVoiceSender(event)) {
      return { ok: false, code: "internal", message: "Voice input is unavailable here", retryable: false };
    }
    return bridge.start(event.sender, options);
  });
  ipcMain.on("star:voice-audio", (event, sessionId: unknown, pcm: unknown) => {
    if (!isTrustedVoiceSender(event) || typeof sessionId !== "string") return;
    bridge.sendAudio(event.sender, sessionId, pcm);
  });
  ipcMain.handle("star:voice-stop", (event, sessionId: unknown) => {
    if (!isTrustedVoiceSender(event) || typeof sessionId !== "string") return { ok: false };
    return bridge.stop(event.sender, sessionId);
  });
  ipcMain.on("star:voice-cancel", (event, sessionId: unknown) => {
    if (!isTrustedVoiceSender(event) || typeof sessionId !== "string") return;
    bridge.cancel(event.sender, sessionId);
  });
}
