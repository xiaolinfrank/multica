import type { ShellConfig } from "../shared/types";
import type { AgentSeedState } from "./agent-seeder";

/**
 * Pure decision logic and copy builders for the one-time post-upgrade prompt
 * offering to enable the Star (HelixHelm) personal assistant.
 *
 * Kept free of Electron imports so Vitest exercises every upgrade and
 * suppression path directly.
 */

export interface ShouldPromptEnableStarInput {
  config: ShellConfig | null;
  currentAppVersion: string;
  previousAppVersion: string | null;
  appVersionChanged: boolean;
  /**
   * True when the user upgraded from an older desktop shell (e.g. v0.3.x)
   * that predated `lastAppVersion` in `agent-seed-state.json`.
   */
  upgradedFromLegacyVersion: boolean;
  seedState: AgentSeedState;
  env?: Record<string, string | undefined>;
}

export interface StarUpgradePromptCopy {
  title: string;
  message: string;
  detail: string;
  buttons: [string, string];
  defaultId: 0;
  cancelId: 1;
}

export interface FormatStarUpgradePromptOptions {
  appName?: string;
  currentAppVersion: string;
  helixhelmDetected: boolean;
  helixhelmVersion?: string | null;
}

export interface BuildEnableStarConfigOptions {
  helixhelmDetected: boolean;
}

/**
 * Detects whether an `AgentSeedState` file came from a prior shell version
 * that ran before `lastAppVersion` tracking was introduced (v0.3.0 - v0.3.5).
 */
export function hasPriorSeedState(state: AgentSeedState): boolean {
  if (state.pathConfiguredOnce === true) return true;
  if (typeof state.lastSeededCliSha256 === "string" && state.lastSeededCliSha256) {
    return true;
  }
  if (typeof state.lastSeededHcSha256 === "string" && state.lastSeededHcSha256) {
    return true;
  }
  if (
    typeof state.lastSeededCaCertSha256 === "string" &&
    state.lastSeededCaCertSha256
  ) {
    return true;
  }
  if (typeof state.lastLegacyPromptKey === "string" && state.lastLegacyPromptKey) {
    return true;
  }
  if (
    state.seededSkills &&
    typeof state.seededSkills === "object" &&
    Object.keys(state.seededSkills).length > 0
  ) {
    return true;
  }
  return false;
}

/**
 * Decides whether to show the one-time post-upgrade Star opt-in prompt.
 *
 * Suppresses on:
 * - explicit opt-out env (`BAYCLAW_NO_STAR_PROMPT=1`)
 * - unconfigured shell or Star already enabled
 * - already answered once (recorded in `seedState.starUpgradePromptedVersion`)
 * - brand-new fresh installations (neither `appVersionChanged` nor legacy upgrade)
 */
export function shouldPromptEnableStarAfterUpgrade(
  input: ShouldPromptEnableStarInput,
): boolean {
  if (input.env?.BAYCLAW_NO_STAR_PROMPT === "1") return false;
  if (!input.config) return false;
  if (input.config.star?.enabled === true) return false;
  if (!input.currentAppVersion.trim()) return false;
  if (
    typeof input.seedState.starUpgradePromptedVersion === "string" &&
    input.seedState.starUpgradePromptedVersion.trim().length > 0
  ) {
    return false;
  }

  if (input.appVersionChanged) return true;
  if (input.previousAppVersion === null && input.upgradedFromLegacyVersion) {
    return true;
  }
  return false;
}

/** Builds formal Chinese prompt copy tailored to local HelixHelm detection. */
export function formatStarUpgradePrompt(
  options: FormatStarUpgradePromptOptions,
): StarUpgradePromptCopy {
  const appName = options.appName?.trim() || "BayClaw";
  const version = options.currentAppVersion.trim();
  const detectedVersion = options.helixhelmVersion?.trim();
  const versionSuffix = detectedVersion ? `（v${detectedVersion}）` : "";

  const detail = options.helixhelmDetected
    ? `检测到本机已有星舵实例${versionSuffix}。开启后将自动附着连接并保留现有记忆、模型与通道配置，同时在左侧提供星舵、团队空间与本机执行监控三视图切换。\n\n若暂不开启，将继续保持原有团队空间单视图，之后可随时在「设置」中开启。`
    : "开启后可在桌面端一站使用星舵个人助理与团队空间（支持一键安装受管星舵运行时、统一登录与技能自动更新），不影响现有团队空间使用。\n\n若暂不开启，将继续保持原有团队空间单视图，之后可随时在「设置」中开启。";

  return {
    title: `${appName} — 开启星舵个人助理`,
    message: `已升级至 ${appName} v${version}，是否开启「星舵」个人助理？`,
    detail,
    buttons: ["开启星舵", "暂不开启"],
    defaultId: 0,
    cancelId: 1,
  };
}

/**
 * Produces the next `ShellConfig` with Star enabled while preserving every
 * existing server, TLS, NAS, and Herdr setting.
 */
export function buildEnableStarConfig(
  config: ShellConfig,
  options: BuildEnableStarConfigOptions,
): ShellConfig {
  const existingStar = config.star;
  return {
    ...config,
    star: {
      enabled: true,
      mode: options.helixhelmDetected ? "attached" : "local",
      defaultLanding: "star",
      autoUpdate: existingStar?.autoUpdate ?? true,
      ...(existingStar?.instanceDir ? { instanceDir: existingStar.instanceDir } : {}),
      ...(existingStar?.remoteUrl ? { remoteUrl: existingStar.remoteUrl } : {}),
      ...(existingStar?.runtimeManifestPath
        ? { runtimeManifestPath: existingStar.runtimeManifestPath }
        : {}),
    },
  };
}
