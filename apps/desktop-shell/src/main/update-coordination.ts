import type { NetworkTransportState, ShellConfig, StarMode, StarRuntimeStatus } from "../shared/types";
import { shouldSkipBackgroundLargeDownload } from "./netd-supervisor";
import type { StarRuntimeCheckResult, StarRuntimeTarget } from "./star-runtime-installer";
import type { UpdateCheckResult } from "./updater";

export function canCheckManagedStarRuntimeUpdate(
  config: ShellConfig | null | undefined,
  { currentlyInstalled }: { currentlyInstalled: boolean },
): boolean {
  return (
    config?.star?.enabled === true &&
    (config.star.mode ?? "local") === "local" &&
    currentlyInstalled === true
  );
}

export type ManualStarFollowUpAction =
  | { kind: "show-up-to-date"; title: string; message: string; detail?: string }
  | {
      kind: "prompt-star-restart";
      title: string;
      message: string;
      detail: string;
      version: string;
    }
  | {
      kind: "prompt-star-update";
      title: string;
      message: string;
      detail: string;
      version: string;
      currentVersion: string | null;
      target: StarRuntimeTarget;
    };

export function planManualStarRuntimeFollowUp({
  appName,
  shellVersion,
  starCheck,
  pendingRestartVersion,
}: {
  appName: string;
  shellVersion: string;
  starCheck: StarRuntimeCheckResult | null;
  pendingRestartVersion?: string | null;
}): ManualStarFollowUpAction {
  const upToDate = {
    kind: "show-up-to-date" as const,
    title: `${appName} update`,
    message: `${appName} v${shellVersion} is up to date.`,
  };

  switch (starCheck?.status) {
    case "up-to-date": {
      const stagedVersion = pendingRestartVersion?.trim();
      if (stagedVersion) {
        return {
          kind: "prompt-star-restart",
          title: `${appName} update ready`,
          message: `Star runtime v${stagedVersion} is ready to restart.`,
          detail: `${upToDate.message}\n\nStar runtime v${stagedVersion} has been downloaded and is waiting for Star to become idle before restarting.`,
          version: stagedVersion,
        };
      }
      return { ...upToDate, detail: `Star runtime v${starCheck.currentVersion} is also up to date.` };
    }
    case "update-available":
      return {
        kind: "prompt-star-update",
        title: `${appName} update available`,
        message: `Star runtime v${starCheck.version} is available.`,
        detail: [
          starCheck.notes?.trim(),
          upToDate.message,
          [
            starCheck.currentVersion ? `Current Star runtime: v${starCheck.currentVersion}` : null,
            "Updating downloads the new runtime and restarts Star.",
          ].filter(Boolean).join("\n"),
        ].filter(Boolean).join("\n\n"),
        version: starCheck.version,
        currentVersion: starCheck.currentVersion,
        target: starCheck.target,
      };
    case "incompatible-shell":
      return {
        ...upToDate,
        detail: `Star runtime v${starCheck.latestVersion} requires ${appName} v${starCheck.minShellVersion} or newer.`,
      };
    case "error":
      return { ...upToDate, detail: `Could not check Star runtime updates: ${starCheck.error}` };
    case "install-available":
    case "unsupported-platform":
    case undefined:
      return upToDate;
  }
}

export function shouldRunBackgroundStarRuntimeSync(input: {
  shellCheckStatus: UpdateCheckResult["status"];
  starEnabled: boolean;
  starMode: StarMode;
  autoUpdate?: boolean;
  currentlyInstalled: boolean;
  installInProgress: boolean;
  checkInProgress: boolean;
  hasPendingRestart?: boolean;
  networkState?: NetworkTransportState;
}): boolean {
  return (
    input.shellCheckStatus === "up-to-date" &&
    input.starEnabled === true &&
    input.starMode === "local" &&
    input.autoUpdate !== false &&
    input.currentlyInstalled === true &&
    !input.installInProgress &&
    !input.checkInProgress &&
    input.hasPendingRestart !== true &&
    !shouldSkipBackgroundLargeDownload(input.networkState)
  );
}

export function resolveStarInstallStateTransition({
  wasRunning,
  hasPendingRestart = false,
}: {
  wasRunning: boolean;
  checkStatus: StarRuntimeCheckResult["status"];
  hasPendingRestart?: boolean;
}): { hideLiveViewDuringInstall: boolean; restartWhenUpToDate: boolean } {
  return {
    hideLiveViewDuringInstall: !wasRunning,
    restartWhenUpToDate: !wasRunning || hasPendingRestart === true,
  };
}

export function resolveManagedStarRestartOutcome({
  status,
  targetVersion,
  restartConfig,
  currentConfig,
  restartGeneration,
  currentGeneration,
  isQuitting,
}: {
  status: Pick<StarRuntimeStatus, "state" | "mode" | "version">;
  targetVersion: string | null;
  restartConfig: ShellConfig;
  currentConfig: ShellConfig | null;
  restartGeneration: number | undefined;
  currentGeneration: number;
  isQuitting: boolean;
}): "ready" | "start-failed" | "superseded" {
  if (isQuitting || restartGeneration !== currentGeneration || restartConfig !== currentConfig ||
    currentConfig.star?.enabled !== true || (currentConfig.star.mode ?? "local") !== "local") {
    return "superseded";
  }
  return status.state === "running" && status.mode === "local" && status.version === targetVersion
    ? "ready"
    : "start-failed";
}
