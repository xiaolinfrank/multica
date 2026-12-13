// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ShellConfig } from "../shared/types";
import type { StarRuntimeCheckResult } from "./star-runtime-installer";
import {
  canCheckManagedStarRuntimeUpdate,
  planManualStarRuntimeFollowUp,
  resolveManagedStarRestartOutcome,
  resolveStarInstallStateTransition,
  shouldRunBackgroundStarRuntimeSync,
} from "./update-coordination";

const serverConfig: ShellConfig = {
  serverUrl: "https://bayclaw.example.test",
  allowSelfSignedCert: false,
};
const localStar: NonNullable<ShellConfig["star"]> = {
  enabled: true,
  mode: "local",
  defaultLanding: "bayclaw",
};
const localConfig = { ...serverConfig, star: localStar };

describe("canCheckManagedStarRuntimeUpdate", () => {
  it("checks an installed managed runtime even with automatic updates disabled", () => {
    expect(canCheckManagedStarRuntimeUpdate({
      ...localConfig,
      star: { ...localStar, autoUpdate: false },
    }, { currentlyInstalled: true })).toBe(true);
  });

  it("defaults to local when an older config omits the mode", () => {
    const { mode: _mode, ...legacyStar } = localStar;
    const legacyConfig = { ...serverConfig, star: legacyStar } as ShellConfig;
    expect(canCheckManagedStarRuntimeUpdate(legacyConfig, { currentlyInstalled: true })).toBe(true);
  });

  it.each([
    null,
    undefined,
    serverConfig,
    { ...serverConfig, star: { ...localStar, enabled: false } },
    { ...serverConfig, star: { ...localStar, mode: "attached" as const } },
    { ...serverConfig, star: { ...localStar, mode: "remote" as const } },
  ])("skips ineligible configurations (%j)", (config) => {
    expect(canCheckManagedStarRuntimeUpdate(config, { currentlyInstalled: true })).toBe(false);
  });

  it("skips a runtime that is not installed", () => {
    expect(canCheckManagedStarRuntimeUpdate(localConfig, { currentlyInstalled: false })).toBe(false);
  });
});

const target = {
  url: "https://bayclaw.example.test/downloads/star-runtime/star.tar.gz",
  sha256: "a".repeat(64),
  size: 1024,
};
const available = {
  version: "2.0.0",
  target,
  targetKey: "darwin-arm64",
} as const;
const shellUpToDate = {
  kind: "show-up-to-date",
  title: "BayClaw update",
  message: "BayClaw v1.2.3 is up to date.",
};

describe("planManualStarRuntimeFollowUp", () => {
  function plan(starCheck: StarRuntimeCheckResult | null) {
    return planManualStarRuntimeFollowUp({ appName: "BayClaw", shellVersion: "1.2.3", starCheck });
  }

  it.each<StarRuntimeCheckResult | null>([
    null,
    { ...available, status: "install-available", currentVersion: null, notes: "" },
    { status: "unsupported-platform", latestVersion: "2.0.0", targetKey: "linux-x64" },
  ])("reports only the shell version for %j", (starCheck) => {
    expect(plan(starCheck)).toStrictEqual(shellUpToDate);
  });

  it("reports the installed Star version when both are up to date", () => {
    expect(plan({ status: "up-to-date", currentVersion: "2.1.0", latestVersion: "2.0.0" }))
      .toStrictEqual({ ...shellUpToDate, detail: "Star runtime v2.1.0 is also up to date." });
  });

  it.each([
    { notes: "  Release notes  ", currentVersion: "1.0.0", detail: "Release notes\n\nBayClaw v1.2.3 is up to date.\n\nCurrent Star runtime: v1.0.0\nUpdating downloads the new runtime and restarts Star." },
    { notes: " \n ", currentVersion: "1.0.0", detail: "BayClaw v1.2.3 is up to date.\n\nCurrent Star runtime: v1.0.0\nUpdating downloads the new runtime and restarts Star." },
    { notes: "", currentVersion: null, detail: "BayClaw v1.2.3 is up to date.\n\nUpdating downloads the new runtime and restarts Star." },
  ])("prompts to update Star with notes $notes and current version $currentVersion", ({ notes, currentVersion, detail }) => {
    expect(plan({ ...available, status: "update-available", currentVersion, notes }))
      .toStrictEqual({
        kind: "prompt-star-update",
        title: "BayClaw update available",
        message: "Star runtime v2.0.0 is available.",
        detail,
        version: "2.0.0",
        currentVersion,
        target,
      });
  });

  it("explains an incompatible shell", () => {
    expect(plan({ status: "incompatible-shell", latestVersion: "2.0.0", minShellVersion: "1.3.0", shellVersion: "1.2.3" }))
      .toStrictEqual({ ...shellUpToDate, detail: "Star runtime v2.0.0 requires BayClaw v1.3.0 or newer." });
  });

  it("reports a Star feed error", () => {
    expect(plan({ status: "error", error: "HTTP 503" }))
      .toStrictEqual({ ...shellUpToDate, detail: "Could not check Star runtime updates: HTTP 503" });
  });

  it("prompts to restart Star when an update is staged and waiting for idle", () => {
    expect(planManualStarRuntimeFollowUp({
      appName: "BayClaw",
      shellVersion: "1.2.3",
      starCheck: { status: "up-to-date", currentVersion: "2.0.0", latestVersion: "2.0.0" },
      pendingRestartVersion: "2.0.0",
    })).toStrictEqual({
      kind: "prompt-star-restart",
      title: "BayClaw update ready",
      message: "Star runtime v2.0.0 is ready to restart.",
      detail: "BayClaw v1.2.3 is up to date.\n\nStar runtime v2.0.0 has been downloaded and is waiting for Star to become idle before restarting.",
      version: "2.0.0",
    });
  });

  it("prefers prompting to download when a newer release exists beyond the staged restart", () => {
    expect(planManualStarRuntimeFollowUp({
      appName: "BayClaw",
      shellVersion: "1.2.3",
      starCheck: { ...available, status: "update-available", currentVersion: "1.9.0", notes: "" },
      pendingRestartVersion: "1.9.0",
    })).toMatchObject({
      kind: "prompt-star-update",
      version: "2.0.0",
    });
  });
});

describe("shouldRunBackgroundStarRuntimeSync", () => {
  type SyncInput = Parameters<typeof shouldRunBackgroundStarRuntimeSync>[0];
  const eligible: SyncInput = {
    shellCheckStatus: "up-to-date",
    starEnabled: true,
    starMode: "local",
    currentlyInstalled: true,
    installInProgress: false,
    checkInProgress: false,
  };

  it.each<Partial<SyncInput>>([
    {},
    { autoUpdate: true },
    { hasPendingRestart: false },
    { networkState: "lan" },
    { networkState: "tsnet_p2p" },
    { networkState: "disabled" },
  ])("allows an eligible installed runtime (%j)", (overrides) => {
    expect(shouldRunBackgroundStarRuntimeSync({ ...eligible, ...overrides })).toBe(true);
  });

  it.each<Partial<SyncInput>>([
    { shellCheckStatus: "update-available" },
    { shellCheckStatus: "not-configured" },
    { shellCheckStatus: "error" },
    { shellCheckStatus: "unsupported-platform" },
    { starEnabled: false },
    { starMode: "attached" },
    { starMode: "remote" },
    { autoUpdate: false },
    { currentlyInstalled: false },
    { installInProgress: true },
    { checkInProgress: true },
    { hasPendingRestart: true },
    { networkState: "tsnet_derp" },
  ])("skips an ineligible background check (%j)", (overrides) => {
    expect(shouldRunBackgroundStarRuntimeSync({ ...eligible, ...overrides })).toBe(false);
  });
});

describe("resolveStarInstallStateTransition", () => {
  it.each(["up-to-date", "update-available", "install-available"] as const)(
    "preserves the live view and skips a redundant restart while running (%s)",
    (checkStatus) => {
      expect(resolveStarInstallStateTransition({ wasRunning: true, checkStatus }))
        .toStrictEqual({ hideLiveViewDuringInstall: false, restartWhenUpToDate: false });
    },
  );

  it.each(["up-to-date", "update-available", "install-available"] as const)(
    "shows installation progress and recovers a stopped runtime (%s)",
    (checkStatus) => {
      expect(resolveStarInstallStateTransition({ wasRunning: false, checkStatus }))
        .toStrictEqual({ hideLiveViewDuringInstall: true, restartWhenUpToDate: true });
    },
  );

  it("restarts an already-running runtime when an up-to-date check has a pending deferred restart", () => {
    expect(resolveStarInstallStateTransition({
      wasRunning: true,
      checkStatus: "up-to-date",
      hasPendingRestart: true,
    })).toStrictEqual({ hideLiveViewDuringInstall: false, restartWhenUpToDate: true });
  });
});

describe("resolveManagedStarRestartOutcome", () => {
  type Input = Parameters<typeof resolveManagedStarRestartOutcome>[0];
  const targetVersion = "9.99.0";
  const running = { state: "running", mode: "local", version: targetVersion } as const;
  const input: Input = {
    status: running,
    targetVersion,
    restartConfig: localConfig,
    currentConfig: localConfig,
    restartGeneration: 12,
    currentGeneration: 12,
    isQuitting: false,
  };

  it("accepts the running target from the current restart", () => {
    expect(resolveManagedStarRestartOutcome(input)).toBe("ready");
  });

  it.each([
    { ...running, state: "error" },
    { ...running, state: "not_installed" },
    { ...running, state: "starting" },
    { ...running, version: "9.98.0" },
    { ...running, version: null },
    { ...running, mode: "attached" },
    { ...running, mode: "remote" },
  ] satisfies Input["status"][])("reports failure when restart returns %j", (status) => {
    expect(resolveManagedStarRestartOutcome({ ...input, status })).toBe("start-failed");
  });

  it.each([
    { currentConfig: null },
    { currentConfig: { ...localConfig, star: { ...localStar, mode: "remote" } } },
    { currentConfig: { ...localConfig } },
    { currentGeneration: 13 },
    { restartGeneration: undefined },
    { isQuitting: true },
  ] satisfies Partial<Input>[])("discards a running result after interruption (%j)", (overrides) => {
    expect(resolveManagedStarRestartOutcome({ ...input, ...overrides })).toBe("superseded");
  });

  it("accepts a legacy managed runtime whose expected version is unknown", () => {
    expect(resolveManagedStarRestartOutcome({ ...input, targetVersion: null, status: { ...running, version: null } }))
      .toBe("ready");
  });
});
