import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  WebContentsView,
} from "electron";
import type { WebContents } from "electron";
import { execFile } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import type {
  ActivityBarSnapshot,
  BayClawTabBarState,
  ClosePaneRequest,
  CloseTabRequest,
  DesktopViewId,
  HerdrAgentStatus,
  HerdrTerminalSummary,
  HerdrWorkspaceDoc,
  InboxOpenPayload,
  LocalAgentRegistryFile,
  LocalRunSpecResult,
  ManagedCapabilitiesSnapshot,
  ManualDispatchRequest,
  MonitorSnapshot,
  MonitorTerminalView,
  NativeNotificationPayload,
  NetworkTransportSnapshot,
  NetworkTransportState,
  OpenLocalPathOptions,
  OpenLocalPathResult,
  OpenTabOptions,
  PtyAttachRequest,
  PtyAttachResult,
  RenameSpaceRequest,
  RenameTabRequest,
  SettingsSectionId,
  ShellChromeTheme,
  ShellConfig,
  ShellInfo,
  ShellViewBadgeSummary,
  StarCapabilitiesConfig,
  StarInstallSnapshot,
  StarLocalAgentCardSummary,
  StarMemoryAgentId,
  StarMemorySnapshot,
  StarOpenTodoPayload,
  StarOwnerIdentity,
  StarRuntimeStatus,
  StarStatusSnapshot,
  StarWindowAttention,
  StartInteractiveSessionRequest,
  StartInteractiveSessionResult,
  UnifiedAuthSnapshot,
} from "../shared/types";
import {
  PROTOCOL_SCHEME,
  type BayclawProtocolAction,
  extractProtocolUrlFromArgv,
  isSameServerOrigin,
  normalizeSafeNavigationPath,
  parseBayclawProtocolUrl,
  resolveProtocolNavigationTarget,
} from "../shared/url-protocol";
import {
  BayClawTabManager,
  loadPersistedBayClawTabs,
  savePersistedBayClawTabs,
  type TabRecord,
} from "./bayclaw-tabs";
import { writeBayClawTabBarPageFile } from "./bayclaw-tab-bar-page";
import {
  bayclawAliasOrigins,
  buildBayClawProtocolNavigateUrl,
  buildBayClawShareUrl,
  formatBayClawDisplayPath,
  resolveBayClawHandoffPath,
  resolveBayClawInputToPath,
} from "./bayclaw-links";
import {
  buildStarSessionPath,
  buildStarSessionUrl,
  isViewingStarNotificationDestination,
  parseStarNotificationPayload,
  renderStarReplyObserverScript,
} from "./star-reply-notifications";
import {
  NotificationGate,
  buildNotificationTargetUrl,
  extractWorkspaceSlugFromUrl,
  formatDockBadge,
  isViewingNotificationDestination,
  normalizeBadgeCount,
  parseNativeNotificationPayload,
} from "./notifications";
import {
  formatTrayTooltip,
  buildTrayMenuTemplate,
  resolveTrayIconPath,
} from "./tray";
import { resolveFloatingUrls, StarFloatingController } from "./star-floating";
import type { FloatingEntryUrls } from "./star-floating";
import {
  WINDOW_FOREGROUND_CHANNEL,
  installStarWindowAttentionEvents,
  installViewForegroundEvents,
  installWindowForegroundEvents,
  windowForeground,
  type ViewForegroundHandle,
} from "./window-foreground";
import {
  HerdrBridge,
  isHerdrHolderStaleError,
  resolveHcBinary,
} from "./herdr-bridge";
import {
  HERDR_PTY_MAX_WRITE_BYTES,
  HerdrPtyClient,
  isValidHerdrAddress,
} from "./herdr-pty-client";
import {
  closePane,
  closeTab,
  fetchAggregatedWorkspaceDoc,
  renameSpace,
  renameTab,
  startInteractiveSession,
} from "./herdr-workspace-doc";
import {
  StarSupervisor,
  buildNativeConsoleUrl,
  bayclawNavigationPath,
  decideStarNavigation,
  detectExistingHelixHelm,
  isTrustedStarOrigin,
  requestHostHandshake,
  resolveExistingHelixHelmDir,
  resolveManagedStarDataDir,
  resolveManagedStarDir,
  resolveManagedStarRuntime,
  validateNativeConsoleRoute,
} from "./star-supervisor";
import { prepareOpenClawUpgrade } from "./star-openclaw-state";
import {
  canRollbackStarRuntime,
  checkStarRuntimeUpdate,
  installStarRuntime,
  readStarRuntimeCurrent,
  rollbackStarRuntime,
  shouldAutoUpdateStarRuntime,
  type InstallStarRuntimeResult,
  type StarRuntimeCheckResult,
  type StarRuntimeInstallProgress,
} from "./star-runtime-installer";
import {
  DeferredStarRestartController,
  isManagedStarRestartConfigCompatible,
  probeStarActivity,
} from "./star-idle-restart";
import {
  canCheckManagedStarRuntimeUpdate,
  planManualStarRuntimeFollowUp,
  resolveManagedStarRestartOutcome,
  resolveStarInstallStateTransition,
  shouldRunBackgroundStarRuntimeSync,
} from "./update-coordination";
import {
  inspectStarCliLink,
  resolveStarCliBinary,
  resolveStarProfileName,
  startStarCliConsentLogin,
} from "./star-cli-link";
import {
  UnifiedAuthManager,
  type StarStartupHandshake,
  type UnifiedAuthOwnerIdentityResult,
  decideStarMulticaIntegrationRestart,
  extractBayClawSessionCookies,
  linkDesktopSessionWithServer,
  readUnifiedAuthState,
  starOwnerIdentityResult,
} from "./unified-auth";
import { defaultAiUpstreamCaCertPath } from "./ai-upstream-agent";
import { LocalAiProxy, type LocalAiProxyUpstreamConfig } from "./local-ai-proxy";
import { getStarVoiceAvailability, ManagedCapabilitiesController } from "./managed-capabilities";
import { syncStarComputerControlConfig } from "./star-computer-control-sync";
import { StarVoiceBridge } from "./star-voice-bridge";
import { installStarVoiceIpc } from "./star-voice-ipc";
import { createMicPermission } from "./mic-permission";
import {
  createSystemPermissionsController,
  detectAdHocSignature,
  pathExists,
  probePathReadable,
  runAutomationCheck,
} from "./system-permissions";
import {
  NetdSupervisor,
  buildCanonicalServerUrl,
  defaultNetworkTransportSnapshot,
  resolveEffectiveCanonicalHost,
  resolveNetdProxyEndpointPath,
  shouldAllowOfflineStarAccess,
  shouldUseBootstrapAuth,
} from "./netd-supervisor";
import {
  buildEnableStarConfig,
  formatStarUpgradePrompt,
  hasPriorSeedState,
  shouldPromptEnableStarAfterUpgrade,
} from "./star-upgrade-prompt";
import { writeStarStatusPageFile } from "./star-status-page";
import {
  buildExplicitAgentArgv,
  discoverLocalAgents,
  resolveLocalAgentRegistryPath,
  writeLocalAgentRegistry,
} from "./agent-registry";
import { writeRailPageFile } from "./rail-page";
import { writeActivityBarPageFile } from "./activity-bar-page";
import { writeDrawerPageFile } from "./drawer-page";
import {
  isPathWithinRunsRoot,
  isValidRunId,
  readLocalRunSpec,
  resolveRunDir,
} from "./local-run-reader";
import { extractLatestOutputLine } from "./ansi-renderer";
import {
  extractLocalAgentRunIdFromUrl,
  matchCardTerminal,
  renderStarChatCardBootstrapScript,
} from "./star-chat-cards";
import {
  RECENT_COMPLETED_WINDOW_MS,
  computeActivityBarSignature,
  computeViewBounds,
  resolveInitialView,
  shouldGateDesktopOnBayClawLogin,
  shouldShowActivityBar,
  shouldShowRail,
} from "./view-manager";
import {
  coerceStarCapabilities,
  loadShellConfig,
  saveShellConfig,
  validateShellConfigPayload,
  type ShellConfigSource,
} from "./config";
import { installContextMenu } from "./context-menu";
import { downloadUrlSafely, installDownloadHandler } from "./downloads";
import { buildApplicationMenuTemplate } from "./menu";
import {
  EXTERNAL_TUNNEL_NAS_UNAVAILABLE_MESSAGE,
  openNasPathSafely,
  openStarMessagePath,
} from "./nas-path";
import { installSessionPermissionHandlers } from "./permissions";
import { fetchCollabSpaceHost } from "./server-config";
import {
  createElectronNetTransport,
  type ElectronNetTransport,
} from "./electron-net";
import { writeSetupPageFile } from "./setup-page";
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  loadWindowState,
  resolveWindowOptions,
  saveWindowStateSync,
  snapshotWindowState,
  trackWindowState,
  windowStateFilePath,
} from "./window-state";
import {
  buildSecureWebPreferences,
  decideNavigation,
  isTrustedWebOrigin,
  openExternalSafely,
  shouldTrustCertificateError,
} from "./window-security";
import {
  canReplaceMacAppInPlace,
  checkForUpdates,
  downloadAndVerifyUpdate,
  launchWindowsUpdate,
  resolveMacAppBundlePath,
  stageAndLaunchMacUpdate,
  type AvailableUpdate,
  type UpdateCheckResult,
} from "./updater";
import {
  UpdateCheckScheduler,
  resolveUpdateCheckIntervalMs,
} from "./update-scheduler";
import {
  computeLegacyPromptKey,
  ensureCliOnPath,
  formatLegacyMigrationPrompt,
  formatSeedSummary,
  loadSeedState,
  readBundleManifest,
  saveSeedState,
  seedBundledCliAndSkills,
  shouldShowLegacyMigrationPrompt,
  type ExtraAgentSkillTarget,
  type SeedRunReport,
} from "./agent-seeder";
import {
  StarMemoryMonitor,
  initializeStarMemory,
  resolveStarMemoryCliBinary,
} from "./star-memory-monitor";
import {
  STAR_MEMORY_AGENT_IDS,
  ensureStarMemoryInOpenClawConfig,
  formatStarMemoryPrompt,
  inspectStarMemoryAgents,
  inspectStarMemoryInOpenClawConfig,
  refreshInstalledStarMemoryTargets,
  resolveStarMemoryRoot,
  shouldPromptStarMemorySeeding,
} from "./star-memory-seeder";

import {
  getShellThemePalette,
  parseReportedShellTheme,
  resolveEffectiveShellTheme,
} from "./shell-theme";

const APP_NAME = "BayClaw";
/** Matches electron-builder.yml `appId` so Windows Action Center shows BayClaw. */
const APP_USER_MODEL_ID = "ai.bayclaw.shell";
/** Only the newest banners stay referenced so V8 cannot collect a live one. */
const MAX_ACTIVE_NOTIFICATIONS = 50;

let currentConfig: ShellConfig | null = null;
let configSource: ShellConfigSource = "none";
let starFloatingPreferenceSave = Promise.resolve();
let collabSpaceHostCache = "";
let collabSpaceHostPromise: Promise<string> | null = null;
let mainWindow: BrowserWindow | null = null;
let bayclawTabs: BayClawTabManager | null = null;
const bayclawTabViews = new Map<string, WebContentsView>();
const bayclawTabForegrounds = new Map<string, ViewForegroundHandle>();
let bayclawTabBarView: WebContentsView | null = null;
let bayclawTabsSaveTimer: ReturnType<typeof setTimeout> | null = null;
let railView: WebContentsView | null = null;
let starView: WebContentsView | null = null;
let starWindowAttention: ViewForegroundHandle | null = null;
let starStatusView: WebContentsView | null = null;
let activityBarView: WebContentsView | null = null;
let drawerView: WebContentsView | null = null;
let activeView: DesktopViewId = "bayclaw";
const reportedThemeByView: Partial<Record<DesktopViewId, ShellChromeTheme>> = {};
const bayclawTabThemes = new WeakMap<WebContents, ShellChromeTheme>();
let currentChromeTheme: ShellChromeTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
let railVisible = false;
let drawerOpen = false;
let drawerAddress: string | null = null;
let starPageLoaded = false;
let pendingStarLocalAgentsPage: { address?: string } | null = null;
let activityBarDismissedKey: string | null = null;
const recentCompletedMap = new Map<string, number>();
let recentCompletedExpireTimer: ReturnType<typeof setTimeout> | null = null;
const latestOutputCache = new Map<string, string>();
let latestOutputPollTimer: ReturnType<typeof setInterval> | null = null;
let latestOutputPollInFlight = false;
const managedTerminalStates = new Map<string, HerdrAgentStatus>();
let activeManagedAddresses = new Set<string>();
let bayclawAuthUnlocked = false;
let starServicesStarted = false;
let starSupervisor: StarSupervisor | null = null;
let herdrBridge: HerdrBridge | null = null;
let herdrPtyClient: HerdrPtyClient | null = null;
let workspaceDocPushInFlight = false;
let workspaceDocPushPending = false;
let localAgents: LocalAgentRegistryFile | null = null;
let starStatus: StarRuntimeStatus = {
  state: "stopped",
  mode: "local",
  entryUrl: null,
  workbenchPort: null,
  gatewayPort: null,
  instanceId: null,
  version: null,
};
let starInstallProgress: StarRuntimeInstallProgress | null = null;
let starInstallInProgress = false;
let starAutoInstallAttempted = false;
let starAutoRetryCount = 0;
let starAutoHealAttachedAttempted = false;
let starRuntimeCheckInProgress = false;
let starRuntimeUpdatePromptOpen = false;
let starAvailableVersion: string | null = null;
let lastStarUiUrl: string | null = null;
let starEntryGeneration = 0;
let floatingStarEntry: FloatingEntryUrls | null = null;
const starFloating = new StarFloatingController({
  orbPreload: preloadPath("star-floating-orb.js"),
  chatPreload: preloadPath("star-floating-chat.js"),
  isInspectEnabled: isDevToolsAllowed,
  onChange: () => {
    refreshTray();
    refreshAppMenu();
  },
  onFailure: (message) => {
    void dialog.showMessageBox({ type: "warning", title: "星舵浮窗", message });
  },
  onUserVisibilityChange: persistStarFloatingPreference,
  onOpenMainStar: openStarFromTray,
  onChatHidden: (contents) => starVoiceBridge.cancelForSender(contents),
  onOpenLocalPath: openStarLocalPath,
  onOpenBayClawLink: (url) => handleStarAppNavigation(url, { focusLocalRun: true }) === "handled",
  onOpenExternal: (url) => {
    void openExternalSafely(url);
  },
});
let lastNativeConsoleUrl: string | null = null;
let unifiedAuth: UnifiedAuthManager | null = null;
let lastAuthUserId: string | null = null;
let unifiedAuthRenewTimer: ReturnType<typeof setInterval> | null = null;
let localAiProxy: LocalAiProxy | null = null;
let localAiProxyStartPromise: Promise<number | null> | null = null;
let lastManagedAiUpstream: LocalAiProxyUpstreamConfig | null = null;
let managedCapabilities: ManagedCapabilitiesController | null = null;
const starVoiceBridge = new StarVoiceBridge();

type PendingStarRuntimeRestart = {
  version: string;
  runtimeRoot: string;
  config: ShellConfig;
  reason: "app-upgrade" | "scheduled";
  hadWorkingRuntime: boolean;
  installMode: Extract<InstallStarRuntimeResult, { ok: true }>["installMode"];
};

let deferredStarRestartProgress: StarRuntimeInstallProgress | null = null;

function probeLocalStarActivity(signal: AbortSignal) {
  return probeStarActivity({
    workbenchPort: starStatus.state === "running" ? starStatus.workbenchPort : null,
    aiProxyInFlightCount: localAiProxy?.getInFlightCount() ?? 0,
    voiceSessionActive: starVoiceBridge.hasActiveSession(),
    signal,
  });
}

const deferredStarRestart = new DeferredStarRestartController<PendingStarRuntimeRestart>({
  probeActivity: probeLocalStarActivity,
  canApply: (pending) => !isQuitting && isManagedStarRestartConfigCompatible(currentConfig, pending.config),
  isBlocked: () => starInstallInProgress || updateInProgress || starRuntimeUpdatePromptOpen ||
    starStatus.state === "starting" || starStatus.state === "stopping" ||
    (currentConfig !== null && shouldGateDesktopOnBayClawLogin(currentConfig) && !bayclawAuthUnlocked),
  onDeferred: (pending, probe) => {
    console.log(`[desktop-shell] Deferring Star runtime restart to v${pending.version} until Star is idle (${probe.reason})`);
    const progress: StarRuntimeInstallProgress = {
      stage: "switching",
      percent: null,
      message: `星舵运行时 v${pending.version} 已安装，等待星舵空闲后自动重启…`,
      version: pending.version,
    };
    deferredStarRestartProgress = progress;
    reportStarProgress(progress);
    void broadcastStarStatus();
  },
  onCancelled: () => {
    const waitingProgress = deferredStarRestartProgress;
    deferredStarRestartProgress = null;
    if (!starInstallInProgress && waitingProgress !== null && starInstallProgress === waitingProgress) {
      starInstallProgress = null;
      void broadcastStarStatus();
    }
  },
  applyRestart: async (pending) => {
    await applyAutoUpdatedStarRuntime(pending);
  },
});

const deferredStarConfigRestart = new DeferredStarRestartController<ShellConfig>({
  probeActivity: probeLocalStarActivity,
  canApply: (config) => !isQuitting && Boolean(starSupervisor) &&
    starStatus.mode === "local" && starStatus.state === "running" &&
    isManagedStarRestartConfigCompatible(currentConfig, config),
  isBlocked: () => deferredStarRestart.hasPending() || starInstallInProgress || updateInProgress ||
    starRuntimeUpdatePromptOpen ||
    (localAiProxy?.getInFlightCount() ?? 0) > 0 || starVoiceBridge.hasActiveSession() ||
    (currentConfig !== null && shouldGateDesktopOnBayClawLogin(currentConfig) && !bayclawAuthUnlocked),
  applyRestart: async () => {
    await restartStar();
  },
});

function openSystemSettingsUrl(url: string): Promise<void> {
  // Permission helpers select fixed OS settings URLs from their allowlists.
  // eslint-disable-next-line no-restricted-syntax
  return shell.openExternal(url);
}

const micPermission = createMicPermission({
  platform: process.platform,
  systemPreferences,
  openExternal: openSystemSettingsUrl,
});
const systemPermissions = createSystemPermissionsController({
  platform: process.platform,
  homeDir: os.homedir(),
  micPermission,
  systemPreferences,
  openExternal: openSystemSettingsUrl,
  getNetworkSnapshot: currentNetworkTransportSnapshot,
  probeNetwork: async () => netdSupervisor?.probeNow() ?? currentNetworkTransportSnapshot(),
  getStarMode: () => currentConfig?.star?.mode ?? null,
  getHerdrHostHint: () =>
    currentConfig?.herdr?.enabled !== false && localAgents?.herdrAppAvailable === true
      ? "若本机编排服务（hc）由独立 Herdr 应用或外部终端率先启动，派发出的 Agent 将继承对应终端应用的系统权限，而非 BayClaw。"
      : null,
  detectIsAdHocSigned: () => process.platform === "darwin" && app.isPackaged
    ? detectAdHocSignature(process.execPath)
    : Promise.resolve(null),
  isNotificationSupported: () => Notification.isSupported(),
  sendTestNotification: async () => {
    if (!Notification.isSupported()) return { ok: false, message: "此系统不支持桌面通知。" };
    const notification = new Notification({ title: APP_NAME, body: "这是一条系统权限测试通知。" });
    const release = (): void => { activeNotifications.delete(notification); };
    notification.once("close", release);
    notification.once("click", release);
    notification.once("failed", release);
    rememberActiveNotification(notification);
    notification.show();
    return { ok: true, message: "已发送测试通知，请查看系统通知中心。" };
  },
  pathExists,
  probePathReadable,
  runAutomationCheck,
});
let starMemoryMonitor: StarMemoryMonitor | null = null;
let netdSupervisor: NetdSupervisor | null = null;
let currentPacScript: string | null = null;
let netdEverConfiguredProxy = false;
let activeBootstrapAuthUrl: string | null = null;
let bootstrapEnrollInFlight = false;
let lastOnlineFlag: boolean | null = null;
let networkOnlineWatchTimer: ReturnType<typeof setInterval> | null = null;
const NETWORK_ONLINE_POLL_INTERVAL_MS = 5000;
const UNIFIED_AUTH_COOKIE_NAMES = new Set([
  "multica_auth",
  "multica_csrf",
  "multica_csrf_session",
]);
const UNIFIED_AUTH_RENEW_INTERVAL_MS = 6 * 60 * 60 * 1000;
let startupViewResolved = false;
let lastDesktopView: DesktopViewId | null = null;
let setupWindow: BrowserWindow | null = null;
let setupWindowOpening: Promise<void> | null = null;
let windowStateFile = "";
let ipcRegistered = false;
let checkInProgress = false;
let updateInProgress = false;
let updatePromptOpen = false;
let starUpgradePromptOpen = false;
let hadPriorUserDataAtBoot: boolean | null = null;
let pendingStarUpgradePrompt: {
  currentAppVersion: string;
  previousAppVersion: string | null;
  appVersionChanged: boolean;
  upgradedFromLegacyVersion: boolean;
} | null = null;
let seedInProgress = false;
let startupSeedScheduled = false;
let startupSeedTimer: ReturnType<typeof setTimeout> | null = null;
let startupSeedReady: Promise<void> | undefined;
let resolveStartupSeedReady: (() => void) | undefined;
let startupNetdReady: Promise<void> = Promise.resolve();
let resolveStartupNetdReady: (() => void) | null = null;
let dismissedUpdateVersion = "";
let notifiedUpdateVersion = "";
let availableUpdateVersion: string | null = null;
let pendingUpdatePrompt: { config: ShellConfig; update: AvailableUpdate } | null = null;
let powerMonitorRegistered = false;
const updateScheduler = new UpdateCheckScheduler({
  onCheck: () => {
    void runUpdateCheck({ manual: false });
  },
  intervalMs: resolveUpdateCheckIntervalMs(
    process.env.BAYCLAW_UPDATE_CHECK_INTERVAL_MS,
  ),
});
const onSystemResume = (): void => {
  updateScheduler.onSystemResume();
  void netdSupervisor?.probeNow().catch(() => undefined);
};
const onScreenUnlock = (): void => {
  void netdSupervisor?.probeNow().catch(() => undefined);
};
/** Close hides instead of destroying until a real quit is under way. */
let isQuitting = false;
let quitCleanupCompleted = false;
let quitCleanupPromise: Promise<void> | null = null;
let notificationSessionGeneration = 0;
let currentUnreadCount = 0;
let tray: Tray | null = null;
const notificationGate = new NotificationGate();
const starNotificationGate = new NotificationGate();
const activeNotifications = new Set<Notification>();
/** Contents whose web UI is listening for in-app inbox navigation. */
const inboxOpenReadyContents = new Set<WebContents>();
/** Contents whose web UI is listening for `bayclaw-open://navigate` route handoffs. */
const navigatePathReadyContents = new Set<WebContents>();
/** Per-contents unread counts, counted in the OS badge/tray as one workspace. */
const unreadBadgeCounts = new Map<WebContents, number>();
const pendingProtocolActions: BayclawProtocolAction[] = [];
/** Deep-linked route waiting for initial BayClaw login unlock. */
let pendingPostAuthNavigatePath: string | null = null;

function configPath(): string {
  return path.join(app.getPath("userData"), "shell-config.json");
}

function bundledDefaultsPath(): string {
  return path.join(process.resourcesPath, "shell-defaults.json");
}

function preloadPath(fileName: string): string {
  return path.join(__dirname, "..", "preload", fileName);
}

let mainNetTransport: ElectronNetTransport | null = null;

/**
 * Chromium's network stack can reach hosts that the main process's raw
 * sockets cannot (macOS Local Network Privacy, proxy/PAC environments), so
 * every background HTTP request goes through `electron.net` instead.
 */
function getMainNetTransport(): ElectronNetTransport {
  if (!mainNetTransport) {
    mainNetTransport = createElectronNetTransport(
      { net, session },
      {
        getProxyConfig: () => {
          if (currentPacScript) {
            return { mode: "pac_script", pacScript: currentPacScript };
          }
          if (netdEverConfiguredProxy) {
            return { mode: "direct" };
          }
          return null;
        },
      },
    );
  }
  return mainNetTransport;
}

function currentNetworkTransportSnapshot(): NetworkTransportSnapshot {
  return (
    netdSupervisor?.getSnapshot() ??
    defaultNetworkTransportSnapshot({ state: "disabled" })
  );
}

function currentNetworkTransportState(): NetworkTransportState {
  return currentNetworkTransportSnapshot().state;
}

function broadcastNetworkStatus(): void {
  const snapshot = currentNetworkTransportSnapshot();
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.webContents.send("shell:network-status-changed", snapshot);
  }
  broadcastBadgeSummary();
}

function applyManagedAiUpstream(
  upstream: LocalAiProxyUpstreamConfig | null,
): void {
  lastManagedAiUpstream = upstream;
  if (!upstream) {
    localAiProxy?.setUpstreamConfig(null);
    starVoiceBridge.setUpstreamConfig(null);
    return;
  }
  const createConnection = netdSupervisor?.getCreateConnectionForServerUrl(
    upstream.serverUrl,
  );
  const upstreamConfig = {
    ...upstream,
    ...(createConnection ? { createConnection } : {}),
  };
  localAiProxy?.setUpstreamConfig(upstreamConfig);
  starVoiceBridge.setUpstreamConfig(upstreamConfig);
}

async function applyProxyAcrossAllSessions(
  pacScript: string | null,
  config: ShellConfig | null,
): Promise<void> {
  currentPacScript = pacScript;
  if (pacScript) {
    netdEverConfiguredProxy = true;
  }

  const bayclawSes = getBayClawSession();
  if (pacScript) {
    await bayclawSes
      .setProxy({ mode: "pac_script", pacScript })
      .catch((error: unknown) => {
        console.warn("[desktop-shell] Failed to apply PAC to persist:bayclaw:", error);
      });
  } else if (netdEverConfiguredProxy) {
    await bayclawSes.setProxy({ mode: "system" }).catch(() => undefined);
  }

  const insecureHosts =
    config?.allowSelfSignedCert === true && serverHostOf(config.serverUrl)
      ? [serverHostOf(config.serverUrl)]
      : [];
  await getMainNetTransport()
    .reapplyProxy(insecureHosts)
    .catch((error) => {
      console.warn("[desktop-shell] Failed to reapply PAC across net partitions:", error);
    });

  if (lastManagedAiUpstream) {
    applyManagedAiUpstream(lastManagedAiUpstream);
  }
}

function stopNetworkOnlineWatcher(): void {
  if (networkOnlineWatchTimer) {
    clearInterval(networkOnlineWatchTimer);
    networkOnlineWatchTimer = null;
  }
  lastOnlineFlag = null;
}

function startNetworkOnlineWatcher(): void {
  stopNetworkOnlineWatcher();
  lastOnlineFlag = net.isOnline();
  networkOnlineWatchTimer = setInterval(() => {
    const nextOnline = net.isOnline();
    if (lastOnlineFlag !== null && nextOnline !== lastOnlineFlag) {
      lastOnlineFlag = nextOnline;
      void netdSupervisor?.probeNow().catch(() => undefined);
    } else {
      lastOnlineFlag = nextOnline;
    }
  }, NETWORK_ONLINE_POLL_INTERVAL_MS);
  networkOnlineWatchTimer.unref?.();
}

async function stopNetd(): Promise<void> {
  stopNetworkOnlineWatcher();
  activeBootstrapAuthUrl = null;
  bootstrapEnrollInFlight = false;
  const supervisor = netdSupervisor;
  netdSupervisor = null;
  if (supervisor) {
    await supervisor.stop().catch(() => undefined);
  }
  if (currentPacScript !== null || netdEverConfiguredProxy) {
    await applyProxyAcrossAllSessions(null, currentConfig);
  }
  broadcastNetworkStatus();
}

async function triggerAutoTunnelEnroll(
  pat: string | null,
  overrideServerUrl?: string,
): Promise<boolean> {
  const config = currentConfig;
  if (!config || config.tunnel?.enabled !== true || !netdSupervisor) {
    return false;
  }
  const token = typeof pat === "string" ? pat.trim() : "";
  if (!token) return false;

  const targetServerUrl = overrideServerUrl ?? config.serverUrl;
  const allowSelfSignedCert = overrideServerUrl ? false : config.allowSelfSignedCert;
  const result = await netdSupervisor.enrollIfNeeded({
    serverUrl: targetServerUrl,
    pat: token,
    deviceName: os.hostname(),
    allowSelfSignedCert,
    requestJson: (url, options) => getMainNetTransport().requestJson(url, options),
  });
  return result.enrolled;
}

async function revokeTunnelBestEffort(pat: string | null): Promise<void> {
  if (!netdSupervisor) return;
  const config = currentConfig;
  await netdSupervisor
    .revokeAndReset({
      serverUrl: config?.serverUrl ?? null,
      pat,
      allowSelfSignedCert: config?.allowSelfSignedCert === true,
      requestJson: (url, options) => getMainNetTransport().requestJson(url, options),
    })
    .catch(() => undefined);
}

function maybeUnlockOfflineStarFromCache(config: ShellConfig): void {
  if (bayclawAuthUnlocked || !shouldGateDesktopOnBayClawLogin(config)) return;
  void readUnifiedAuthState(app.getPath("userData"))
    .then((cached) => {
      const allowed = shouldAllowOfflineStarAccess({
        config,
        hasAuthCookie: false,
        networkState: currentNetworkTransportState(),
        cachedAuth: cached
          ? {
              serverUrl: cached.serverUrl,
              hasUser: cached.user !== null,
              tokenExpiresAt: cached.tokenExpiresAt,
            }
          : null,
      });
      if (allowed) {
        updateBayClawAuthGate(true);
        if (config.star?.enabled === true) {
          setActiveView("star");
        }
      }
    })
    .catch(() => undefined);
}

function handleNetworkStatusTransition(snapshot: NetworkTransportSnapshot): void {
  const config = currentConfig;
  if (!config) return;
  if (snapshot.state === "offline" && !bayclawAuthUnlocked) {
    maybeUnlockOfflineStarFromCache(config);
    const bootstrapUrl = shouldUseBootstrapAuth({
      tunnel: config.tunnel,
      networkSnapshot: snapshot,
      isSignedIn: bayclawAuthUnlocked,
    });
    if (bootstrapUrl && activeBootstrapAuthUrl !== bootstrapUrl) {
      activeBootstrapAuthUrl = bootstrapUrl;
      layoutViews();
      const contents = bayclawContents();
      if (contents && !contents.isDestroyed()) {
        void contents.loadURL(bootstrapUrl).catch(() => undefined);
      }
    }
  }
}

async function handleBootstrapLoginComplete(bootstrapUrl: string): Promise<void> {
  if (bootstrapEnrollInFlight) return;
  const config = currentConfig;
  if (!config || !netdSupervisor || activeBootstrapAuthUrl !== bootstrapUrl) return;

  bootstrapEnrollInFlight = true;
  try {
    const cookies = await getBayClawSession().cookies.get({ url: bootstrapUrl });
    const sessionCookies = extractBayClawSessionCookies(
      cookies.map((c) => ({ name: c.name, value: c.value })),
    );
    if (!sessionCookies) return;

    const link = await linkDesktopSessionWithServer({
      serverUrl: bootstrapUrl,
      cookieHeader: sessionCookies.cookieHeader,
      csrfToken: sessionCookies.csrfToken,
      deviceName: os.hostname(),
      profileName: starProfileName(),
      allowSelfSignedCert: false,
      expectedHost: serverHostOf(bootstrapUrl),
      requestJson: (url, options) => getMainNetTransport().requestJson(url, options),
    });
    if (link.kind !== "linked") return;

    const enrolled = await netdSupervisor.enrollIfNeeded({
      serverUrl: bootstrapUrl,
      pat: link.token,
      patId: link.tokenId,
      deviceName: os.hostname(),
      allowSelfSignedCert: false,
      requestJson: (url, options) => getMainNetTransport().requestJson(url, options),
    });
    if (!enrolled.enrolled) return;

    await netdSupervisor.probeNow().catch(() => undefined);
    activeBootstrapAuthUrl = null;
    layoutViews();
    const pacScript = netdSupervisor.getPacScript();
    if (pacScript) {
      await applyProxyAcrossAllSessions(pacScript, config);
    }

    const canonicalUrl = buildCanonicalServerUrl(config);
    const contents = bayclawContents();
    if (contents && !contents.isDestroyed()) {
      await contents.loadURL(canonicalUrl).catch(() => undefined);
    }
    unifiedAuth?.scheduleSync();
  } catch (error) {
    console.warn("[desktop-shell] Off-site bootstrap tunnel enrollment failed:", error);
  } finally {
    bootstrapEnrollInFlight = false;
  }
}

async function startOrReconcileNetd(config: ShellConfig): Promise<void> {
  if (config.tunnel?.enabled !== true) {
    await stopNetd();
    return;
  }

  await stopNetd();
  const supervisor = new NetdSupervisor({
    userDataDir: app.getPath("userData"),
    resourcesDir: process.resourcesPath,
    env: process.env,
    platform: process.platform,
    onProxyReady: ({ pacScript }) => {
      void applyProxyAcrossAllSessions(pacScript, currentConfig).catch(() => undefined);
    },
    onStatusChange: (snapshot) => {
      broadcastNetworkStatus();
      handleNetworkStatusTransition(snapshot);
    },
  });
  netdSupervisor = supervisor;

  await supervisor.start(config.tunnel, {
    fallbackCanonicalHost: resolveEffectiveCanonicalHost(config),
  });
  const pacScript = supervisor.getPacScript();
  if (pacScript) {
    await applyProxyAcrossAllSessions(pacScript, config);
  }
  if (supervisor.getSnapshot().state === "starting") {
    await supervisor.probeNow().catch(() => undefined);
  }
  startNetworkOnlineWatcher();
  broadcastNetworkStatus();
}

/** The configured server's `host[:port]`, or "" when the URL is unparsable. */
function serverHostOf(serverUrl: string): string {
  try {
    return new URL(serverUrl).host;
  } catch {
    return "";
  }
}

/** Resolves the bundled preload and applies the shared security and throttling preferences. */
function secureWebPreferences(
  preloadFile: string,
  extra: Partial<Electron.WebPreferences> = {},
): Electron.WebPreferences {
  return buildSecureWebPreferences(preloadPath(preloadFile), extra);
}

function effectiveCollabSpaceHost(): string {
  return currentConfig?.collabSpaceHostOverride?.trim() || collabSpaceHostCache;
}

function openStarLocalPath(rawPath: unknown): Promise<OpenLocalPathResult> {
  return openStarMessagePath(rawPath, ensureCollabSpaceHost, currentNetworkTransportState());
}

/**
 * Discovers the NAS host lazily and caches it. A manual override always wins,
 * so an admin can pin the host without a reachable `/api/config`.
 */
function ensureCollabSpaceHost(force = false): Promise<string> {
  const config = currentConfig;
  if (!config) return Promise.resolve("");
  const override = config.collabSpaceHostOverride?.trim();
  if (override) return Promise.resolve(override);
  if (!force && collabSpaceHostCache) {
    return Promise.resolve(collabSpaceHostCache);
  }
  if (!collabSpaceHostPromise) {
    collabSpaceHostPromise = fetchCollabSpaceHost(config.serverUrl, {
      allowSelfSignedCert: config.allowSelfSignedCert,
      fetchImpl: (url) =>
        getMainNetTransport().fetchServerConfig(url, {
          allowSelfSignedCert: config.allowSelfSignedCert,
          expectedHost: serverHostOf(config.serverUrl),
        }),
    }).then((host) => {
      collabSpaceHostCache = host;
      collabSpaceHostPromise = null;
      return host;
    });
  }
  return collabSpaceHostPromise;
}

/**
 * Brings the main window forward from any state: minimized, hidden to the
 * tray, or simply behind another application. macOS needs the explicit app
 * focus for the window to land in front of an unrelated app.
 */
function focusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  if (process.platform === "darwin") app.focus({ steal: true });
  mainWindow.focus();
}

/** Shows whichever window represents the app, starting it if none is open. */
function showPrimaryWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    focusMainWindow();
    return;
  }
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.show();
    setupWindow.focus();
    return;
  }
  void start();
}

/** True for the server's `/login` page, including deployments under a subpath. */
function isLoginUrl(currentUrl: string, serverUrl: string): boolean {
  if (!isTrustedWebOrigin(currentUrl, serverUrl)) return false;
  try {
    const url = new URL(currentUrl);
    const basePath = new URL(serverUrl).pathname.replace(/\/+$/, "");
    let pathname = url.pathname.replace(/\/+$/, "");
    if (basePath && (pathname === basePath || pathname.startsWith(`${basePath}/`))) {
      pathname = pathname.slice(basePath.length);
    }
    return pathname.split("/").filter(Boolean)[0] === "login";
  } catch {
    return false;
  }
}

function bayclawTabsFilePath(): string {
  return path.join(app.getPath("userData"), "bayclaw-tabs.json");
}

function flushPersistBayClawTabsSync(): void {
  if (bayclawTabsSaveTimer) {
    clearTimeout(bayclawTabsSaveTimer);
    bayclawTabsSaveTimer = null;
  }
  if (!bayclawTabs || !bayclawAuthUnlocked) return;
  savePersistedBayClawTabs(bayclawTabsFilePath(), bayclawTabs.serialize());
}

function schedulePersistBayClawTabs(): void {
  if (!bayclawTabs || !bayclawAuthUnlocked) return;
  if (bayclawTabsSaveTimer) clearTimeout(bayclawTabsSaveTimer);
  bayclawTabsSaveTimer = setTimeout(() => {
    bayclawTabsSaveTimer = null;
    if (!bayclawTabs || !bayclawAuthUnlocked) return;
    savePersistedBayClawTabs(bayclawTabsFilePath(), bayclawTabs.serialize());
  }, 250);
  bayclawTabsSaveTimer.unref?.();
}

function clearPersistedBayClawTabsFile(): void {
  if (bayclawTabsSaveTimer) {
    clearTimeout(bayclawTabsSaveTimer);
    bayclawTabsSaveTimer = null;
  }
  try {
    fs.unlinkSync(bayclawTabsFilePath());
  } catch {
    // Missing or unreadable file is safe to ignore on sign-out.
  }
}

function activeBayClawTabView(): WebContentsView | null {
  const activeId = bayclawTabs?.getActiveTab()?.id;
  if (!activeId) return null;
  const view = bayclawTabViews.get(activeId) ?? null;
  if (!view || view.webContents.isDestroyed()) return null;
  return view;
}

function bayclawContents(): WebContents | null {
  const view = activeBayClawTabView();
  return view && !view.webContents.isDestroyed() ? view.webContents : null;
}

function isBayClawTabWebContents(contents: WebContents): boolean {
  for (const view of bayclawTabViews.values()) {
    if (!view.webContents.isDestroyed() && view.webContents === contents) {
      return true;
    }
  }
  return false;
}

function notifyAllBayClawTabForegrounds(): void {
  for (const handle of bayclawTabForegrounds.values()) {
    handle.notify();
  }
}

function disposeAllBayClawTabViews(): void {
  for (const handle of bayclawTabForegrounds.values()) {
    handle.dispose();
  }
  bayclawTabForegrounds.clear();
  bayclawTabViews.clear();
}

/** True only for the exact `WebContents` owning `view`; never a remote frame. */
function senderMatchesView(
  sender: WebContents,
  view: WebContentsView | null,
): boolean {
  return (
    !!view && !view.webContents.isDestroyed() && sender === view.webContents
  );
}

function resolveStarUiEntryUrl(): string | null {
  const origins = starSupervisor?.getNavigationOptions().starOrigins ?? [];
  const currentUrl =
    starView && !starView.webContents.isDestroyed()
      ? starView.webContents.getURL()
      : "";
  if (currentUrl && origins.length > 0 && isTrustedStarOrigin(currentUrl, origins)) {
    if (starStatus.entryUrl && isSameServerOrigin(currentUrl, starStatus.entryUrl)) {
      return starStatus.entryUrl;
    }
    try {
      return new URL(currentUrl).origin;
    } catch {
      // Fall through to gatewayPort / entryUrl.
    }
  }
  if (starStatus.gatewayPort !== null) {
    return `http://127.0.0.1:${starStatus.gatewayPort}`;
  }
  return starStatus.entryUrl;
}

async function openStarTodo(
  payload: StarOpenTodoPayload,
  notificationGeneration: number,
): Promise<void> {
  const contents = starView?.webContents;
  const origins = starSupervisor?.getNavigationOptions().starOrigins ?? [];
  if (activeView !== "star" || !contents || contents.isDestroyed()) return;
  const currentUrl = contents.getURL();
  if (!isTrustedStarOrigin(currentUrl, origins)) return;

  // The native console can share the Star SPA's origin but does not handle todo events.
  const starUiUrl = lastStarUiUrl;
  if (starUiUrl && isTrustedStarOrigin(starUiUrl, origins)) {
    const current = new URL(currentUrl);
    const entry = new URL(starUiUrl);
    const basePath = entry.pathname.replace(/\/+$/, "");
    const inStarUi = current.origin === entry.origin &&
      (current.pathname === basePath || current.pathname.startsWith(`${basePath}/`));
    if (!inStarUi || contents.isLoadingMainFrame()) {
      try {
        await contents.loadURL(starUiUrl);
      } catch {
        return;
      }
    }
  }

  if (
    notificationGeneration !== notificationSessionGeneration ||
    contents !== starView?.webContents ||
    contents.isDestroyed() ||
    !isTrustedStarOrigin(contents.getURL(), starSupervisor?.getNavigationOptions().starOrigins ?? [])
  ) return;
  contents.send("star:open-todo", payload);
}

/** True only when the IPC came from starView's trusted loopback/remote origin. */
function isTrustedStarSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean {
  if (!senderMatchesView(event.sender, starView)) return false;
  const origins = starSupervisor?.getNavigationOptions().starOrigins ?? [];
  const frameUrl = event.senderFrame?.url ?? "";
  return origins.length > 0 && isTrustedStarOrigin(frameUrl, origins);
}

/**
 * True only when the IPC came from a trusted loopback Star workbench/gateway
 * origin (`http://127.0.0.1:<port>`). Remote Star origins and BayClaw remote
 * web views can never invoke local-agent execution IPCs.
 */
function isTrustedStarLocalAgentsSender(
  event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
): boolean {
  if (!isTrustedStarSender(event)) return false;
  const frameUrl = event.senderFrame?.url ?? "";
  try {
    const parsed = new URL(frameUrl);
    return parsed.protocol === "http:" && parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

/** True only for the local `file://` Star status view. */
function isTrustedStarStatusSender(
  event: Electron.IpcMainInvokeEvent,
): boolean {
  return senderMatchesView(event.sender, starStatusView);
}

/** True only for the local Settings window. */
function isTrustedSetupSender(
  event: Electron.IpcMainInvokeEvent,
): boolean {
  return (
    !!setupWindow &&
    !setupWindow.isDestroyed() &&
    event.sender === setupWindow.webContents &&
    event.senderFrame === event.sender.mainFrame
  );
}

/** Managed runtime root: an explicit config override, else the platform default. */
function starRuntimeRoot(): string {
  const star = currentConfig?.star;
  const override = (star?.mode ?? "local") === "local" ? star?.instanceDir?.trim() : undefined;
  if (override) return override;
  return resolveManagedStarDir({
    platform: process.platform,
    homeDir: os.homedir(),
  });
}

function starProfileName(): string {
  return resolveStarProfileName(starStatus.instanceId);
}

/**
 * Shell-owned skill roots seeded alongside detected Agent installations: the
 * Managed Star OpenClaw state directory and an attached external HelixHelm.
 */
function resolveStarExtraSkillTargets(
  config: ShellConfig | null,
): ExtraAgentSkillTarget[] {
  const star = config?.star;
  const managedInstanceDir =
    star?.mode !== "attached" ? star?.instanceDir?.trim() : "";
  const managedDataDir = resolveManagedStarDataDir({
    platform: process.platform,
    homeDir: os.homedir(),
    ...(managedInstanceDir ? { instanceDir: managedInstanceDir } : {}),
  });
  const attachedInstanceDir =
    (star?.mode === "attached" ? star.instanceDir?.trim() : "") ||
    resolveExistingHelixHelmDir({
      platform: process.platform,
      homeDir: os.homedir(),
    });
  const managedOpenClawDir = path.join(managedDataDir, "openclaw");
  const attachedOpenClawDir = path.join(
    attachedInstanceDir,
    "data",
    "openclaw",
  );
  return [
    {
      id: "bayclaw-star-managed",
      label: "Star (Managed OpenClaw)",
      skillsRootDir: path.join(managedOpenClawDir, "skills"),
      alwaysSeed: star?.enabled === true && (star.mode ?? "local") === "local",
      detectPaths: [managedOpenClawDir],
    },
    {
      id: "helixhelm-attached",
      label: "HelixHelm (Attached OpenClaw)",
      skillsRootDir: path.join(attachedOpenClawDir, "skills"),
      alwaysSeed: false,
      detectPaths: [attachedOpenClawDir],
    },
  ];
}

function starEnabled(): boolean {
  return currentConfig?.star?.enabled === true;
}

/**
 * True when Star is enabled and running locally/attached so either the
 * standalone Star UI (`http://127.0.0.1:<workbenchPort>/star...`) or the
 * legacy `helixhelm-local-agents` plugin owns the in-Star local-execution UI,
 * preventing Electron's separate bottom activity bar from duplicating it.
 */
function isStarNativeUiActive(): boolean {
  if (!starEnabled() || starStatus.state !== "running") return false;
  if (starStatus.mode !== "remote") return true;
  if (lastStarUiUrl) {
    try {
      const parsed = new URL(lastStarUiUrl);
      const host = parsed.hostname.toLowerCase();
      return (
        parsed.protocol === "http:" &&
        (host === "127.0.0.1" || host === "localhost") &&
        (parsed.pathname === "/star" || parsed.pathname.startsWith("/star/"))
      );
    } catch {
      return false;
    }
  }
  return false;
}

function starFloatingDefaultEnabled(config: ShellConfig | null = currentConfig): boolean {
  return config?.star?.floatingEnabled !== false;
}

function refreshFloatingStarEntry(): void {
  starFloating.setAutoShow(starFloatingDefaultEnabled());
  starFloating.setEntryUrls(bayclawAuthUnlocked && !isQuitting && starEnabled() ? floatingStarEntry : null);
}

function persistStarFloatingPreference(enabled: boolean): void {
  if (!currentConfig?.star) return;
  currentConfig.star = { ...currentConfig.star, floatingEnabled: enabled };
  if (configSource === "cli") return;

  const config = { ...currentConfig };
  starFloatingPreferenceSave = starFloatingPreferenceSave
    .then(async () => { await saveShellConfig(configPath(), config); })
    .catch(() => undefined);
}

function invalidateStarEntry(): void {
  starEntryGeneration += 1;
  lastStarUiUrl = null;
  floatingStarEntry = null;
  refreshFloatingStarEntry();
}

function updateStarRuntimeStatus(status: StarRuntimeStatus): void {
  const previous = starStatus;
  starStatus = status;
  if (previous.state === "running" && (status.state !== "running" || status.mode !== "local" ||
      status.instanceId !== previous.instanceId)) {
    deferredStarConfigRestart.cancel();
  }
  if (previous.state === "running" && (status.state !== "running" || status.mode !== previous.mode ||
      status.workbenchPort !== previous.workbenchPort || status.instanceId !== previous.instanceId ||
      status.entryUrl !== previous.entryUrl)) {
    invalidateStarEntry();
  }
}

function setStarEntry(url: string | undefined, cookiesApplied: boolean): void {
  if (url) lastStarUiUrl = url;
  const { mode, state, workbenchPort } = starStatus;
  floatingStarEntry = url && cookiesApplied && state === "running" && mode === "local" && workbenchPort !== null
    ? resolveFloatingUrls(url, workbenchPort)
    : null;
  refreshFloatingStarEntry();
}

/** Writes `Set-Cookie` strings from the Star handshake into `persist:star`. */
async function applyStarHandshakeCookies(
  setCookies: readonly string[],
  origin: string,
): Promise<boolean> {
  const contents = starView?.webContents;
  if (!contents || contents.isDestroyed()) return false;
  const cookies = contents.session.cookies;
  const generation = starEntryGeneration;
  let applied = true;
  for (const rawCookie of setCookies) {
    if (generation !== starEntryGeneration) return false;
    const [pair, ...attrs] = rawCookie.split(";").map((part) => part.trim());
    const eq = pair?.indexOf("=") ?? -1;
    if (!pair || eq <= 0) {
      applied = false;
      continue;
    }
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const httpOnly = attrs.some((attr) => attr.toLowerCase() === "httponly");
    await cookies.set({ url: origin, name, value, path: "/", httpOnly })
      .catch(() => { applied = false; });
  }
  return applied;
}

/**
 * Pushes the signed-in identity into the managed Star workbench. `setCookies`
 * from the handshake are applied here because only the main process may touch
 * the `persist:star` session.
 */
async function applyStarOwnerIdentity(
  identity: StarOwnerIdentity,
): Promise<UnifiedAuthOwnerIdentityResult> {
  const supervisor = starSupervisor;
  if (!supervisor) return { ok: false, reason: "unavailable" };
  const generation = starEntryGeneration;
  const result = await supervisor.syncOwnerIdentity(identity);
  if (!result.ok) return starOwnerIdentityResult(result, false);
  if (generation !== starEntryGeneration) return { ok: false, reason: "unavailable" };
  const { workbenchPort } = supervisor.getStatus();
  const cookiesApplied = workbenchPort !== null && await applyStarHandshakeCookies(
    result.setCookies,
    `http://127.0.0.1:${workbenchPort}`,
  );
  if (generation !== starEntryGeneration) return { ok: false, reason: "unavailable" };
  lastNativeConsoleUrl = result.browserUrl;
  setStarEntry(result.starUiUrl, cookiesApplied);
  return starOwnerIdentityResult(result, cookiesApplied);
}

const BAYCLAW_SESSION_PARTITION = "persist:bayclaw";

function getBayClawSession(): Electron.Session {
  return session.fromPartition(BAYCLAW_SESSION_PARTITION);
}

function readBayClawSessionCookies(
  configOverride?: ShellConfig,
): Promise<Array<{ name: string; value: string }>> {
  const config = configOverride ?? currentConfig;
  if (!config) {
    return Promise.resolve([]);
  }
  return getBayClawSession()
    .cookies.get({ url: config.serverUrl })
    .then((cookies) =>
      cookies.map((cookie) => ({ name: cookie.name, value: cookie.value })),
    )
    .catch(() => []);
}

/**
 * Copies BayClaw session cookies from pre-0.4.0 `session.defaultSession` into
 * `persist:bayclaw` once when `persist:bayclaw` does not yet hold `multica_auth`.
 * Keeps upgrading users seamlessly signed in across the session-partition move.
 */
async function migrateLegacyDefaultSessionCookies(
  config: ShellConfig,
): Promise<void> {
  try {
    const targetSession = session.fromPartition(BAYCLAW_SESSION_PARTITION);
    const existing = await targetSession.cookies.get({ url: config.serverUrl });
    if (hasBayClawAuthCookie(existing)) return;
    const legacy = await session.defaultSession.cookies.get({
      url: config.serverUrl,
    });
    if (!hasBayClawAuthCookie(legacy)) return;
    for (const cookie of legacy) {
      const details: Electron.CookiesSetDetails = {
        url: config.serverUrl,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path ?? "/",
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        ...(cookie.hostOnly === false && cookie.domain
          ? { domain: cookie.domain }
          : {}),
        ...(typeof cookie.expirationDate === "number"
          ? { expirationDate: cookie.expirationDate }
          : {}),
        ...(cookie.sameSite && cookie.sameSite !== "unspecified"
          ? { sameSite: cookie.sameSite }
          : {}),
      };
      await targetSession.cookies.set(details).catch(() => undefined);
    }
  } catch {
    // Best effort: never block startup if the legacy cookie jar is unreadable.
  }
}

/**
 * Copies BayClaw session cookies from the previous direct LAN origin onto the
 * canonical tunnel origin during a one-time bundled tunnel rollout so already
 * signed-in users stay logged in and enroll into the tunnel without re-auth.
 */
async function migrateBayClawOriginCookies(
  fromServerUrl: string,
  toServerUrl: string,
): Promise<void> {
  if (!fromServerUrl || !toServerUrl || fromServerUrl === toServerUrl) return;
  try {
    const targetSession = session.fromPartition(BAYCLAW_SESSION_PARTITION);
    const existing = await targetSession.cookies.get({ url: toServerUrl });
    if (hasBayClawAuthCookie(existing)) return;
    let source = await targetSession.cookies.get({ url: fromServerUrl });
    if (!hasBayClawAuthCookie(source)) {
      source = await session.defaultSession.cookies.get({ url: fromServerUrl });
    }
    if (!hasBayClawAuthCookie(source)) return;
    for (const cookie of source) {
      const details: Electron.CookiesSetDetails = {
        url: toServerUrl,
        name: cookie.name,
        value: cookie.value,
        path: cookie.path ?? "/",
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        ...(typeof cookie.expirationDate === "number"
          ? { expirationDate: cookie.expirationDate }
          : {}),
        ...(cookie.sameSite && cookie.sameSite !== "unspecified"
          ? { sameSite: cookie.sameSite }
          : {}),
      };
      await targetSession.cookies.set(details).catch(() => undefined);
    }
  } catch {
    // Best effort: never block startup if cookies cannot be copied.
  }
}

function emptyUnifiedAuthSnapshot(): UnifiedAuthSnapshot {
  return {
    status: "signed_out",
    user: null,
    workspaces: [],
    activeWorkspaceId: null,
    profileName: null,
    profileLinked: false,
    globalSeeded: false,
    starHandshake: "skipped",
    tokenExpiresAt: null,
    lastSyncedAt: null,
    serverUrl: currentConfig?.serverUrl ?? null,
  };
}

function unifiedAuthSnapshot(): UnifiedAuthSnapshot {
  return unifiedAuth?.getSnapshot() ?? emptyUnifiedAuthSnapshot();
}

/** Navigates the team view to the server's login page. */
function openTeamLogin(): void {
  const config = currentConfig;
  const contents = bayclawContents();
  if (!config || !contents || contents.isDestroyed()) {
    void showSetupWindow();
    return;
  }
  const target = `${config.serverUrl.replace(/\/+$/, "")}/login`;
  if (!isTrustedWebOrigin(target, config.serverUrl)) return;
  setActiveView("bayclaw");
  void contents.loadURL(target).catch(() => undefined);
}

function stopUnifiedAuth(): void {
  if (unifiedAuthRenewTimer) {
    clearInterval(unifiedAuthRenewTimer);
    unifiedAuthRenewTimer = null;
  }
  unifiedAuth?.dispose();
  unifiedAuth = null;
  lastAuthUserId = null;
  starVoiceBridge.setAuthToken(null);
}

/**
 * Builds the manager from the current config. Every Electron capability is
 * injected, keeping the credential logic unit-testable and token-free at the
 * renderer boundary.
 */
function createUnifiedAuthManager(): UnifiedAuthManager | null {
  const config = currentConfig;
  if (!config) return null;
  const homeDir = os.homedir();
  const manager = new UnifiedAuthManager({
    serverUrl: config.serverUrl,
    profileName: starProfileName(),
    deviceName: os.hostname(),
    userDataDir: app.getPath("userData"),
    homeDir,
    starDataDir: resolveManagedStarDataDir({
      platform: process.platform,
      homeDir,
      ...(config.star?.instanceDir
        ? { instanceDir: config.star.instanceDir }
        : {}),
    }),
    cliBinary: resolveStarCliBinary({
      homeDir,
      platform: process.platform,
    }),
    allowSelfSignedCert: config.allowSelfSignedCert,
    requestJson: (url, options) =>
      getMainNetTransport().requestJson(url, options),
    getCookies: () => readBayClawSessionCookies(),
    ...(config.star?.enabled === true
      ? { applyOwnerIdentity: (identity: StarOwnerIdentity) => applyStarOwnerIdentity(identity) }
      : {}),
    onChanged: (snapshot) => {
      if (snapshot.status === "signed_in") {
        updateBayClawAuthGate(true);
      } else if (snapshot.status === "signed_out") {
        updateBayClawAuthGate(false);
      }
      broadcastBadgeSummary();
      refreshTray();
      void broadcastStarStatus();
      if (setupWindow && !setupWindow.isDestroyed()) {
        setupWindow.webContents.send("shell:unified-auth-changed", snapshot);
      }
    },
    onAuthTokenChanged: (pat, { userId }) => {
      if (unifiedAuth !== manager) return;
      const sameUser = pat !== null && userId !== null && userId === lastAuthUserId;
      lastAuthUserId = pat ? userId : null;
      const abortInFlight = !sameUser;
      starVoiceBridge.setAuthToken(pat);
      localAiProxy?.setAuthToken(pat, { abortInFlight });
      void managedCapabilities?.handleAuthChanged(pat, {
        abortInFlight,
        source: sameUser ? "auth_renew" : "auth",
      }).catch(() => undefined);
      if (pat) {
        void triggerAutoTunnelEnroll(pat).catch(() => undefined);
      }
    },
    onMulticaIntegrationChanged: (event) => {
      if (unifiedAuth !== manager) return;
      reconcileStarMulticaIntegration({ accountSwitched: event.accountSwitched });
    },
    isOffline: () => currentNetworkTransportState() === "offline" || !net.isOnline(),
  });
  return manager;
}

function ensureLocalAiProxyStarted(): Promise<number | null> {
  if (!localAiProxy) {
    localAiProxy = new LocalAiProxy({
      caCertPath: defaultAiUpstreamCaCertPath(),
    });
  }
  const existingPort = localAiProxy.getPort();
  if (existingPort !== null) return Promise.resolve(existingPort);
  if (!localAiProxyStartPromise) {
    const proxy = localAiProxy;
    localAiProxyStartPromise = proxy
      .start()
      .then((port) => port)
      .catch((error) => {
        console.warn("[desktop-shell] Failed to start local AI proxy:", error);
        return null;
      })
      .finally(() => {
        localAiProxyStartPromise = null;
      });
  }
  return localAiProxyStartPromise;
}

async function stopLocalAiProxy(): Promise<void> {
  const proxy = localAiProxy;
  localAiProxy = null;
  localAiProxyStartPromise = null;
  if (!proxy) return;
  await proxy.stop().catch(() => undefined);
}

function emptyManagedCapabilitiesSnapshot(): ManagedCapabilitiesSnapshot {
  return {
    status: "signed_out",
    localProxyUrl: localAiProxy?.getBaseUrl() ?? null,
    modes: coerceStarCapabilities(currentConfig?.star?.capabilities),
    server: null,
    lastSyncedAt: null,
    embeddingReindexNotice: null,
  };
}

function managedCapabilitiesSnapshot(): ManagedCapabilitiesSnapshot {
  return managedCapabilities?.getSnapshot() ?? emptyManagedCapabilitiesSnapshot();
}

function starMemoryOptions(config: ShellConfig) {
  const bundledCli = readBundleManifest(process.resourcesPath).manifest?.cli;
  return {
    starEnabled: config.star?.enabled === true,
    starDataDir: resolveManagedStarDataDir({
      ...(config.star?.instanceDir ? { instanceDir: config.star.instanceDir } : {}),
    }),
    bundledCliPath: bundledCli ? path.resolve(process.resourcesPath, bundledCli.relativePath) : null,
  };
}

function stopStarMemoryMonitor(): void {
  starMemoryMonitor?.dispose();
  starMemoryMonitor = null;
}

function startStarMemoryMonitor(config: ShellConfig): void {
  const monitor = new StarMemoryMonitor({
    ...starMemoryOptions(config),
    getPromptAnswered: () => loadSeedState(app.getPath("userData")).starMemoryPrompted === true,
    onChanged: (snapshot) => {
      if (starMemoryMonitor === monitor && setupWindow && !setupWindow.isDestroyed()) {
        setupWindow.webContents.send("shell:star-memory-changed", snapshot);
      }
    },
    onHealthAlert: () => {
      if (starMemoryMonitor !== monitor || !Notification.isSupported()) return;
      const notification = new Notification({
        title: "星舵共享记忆异常",
        body: "连续两次自检未通过。请打开设置查看详情。",
      });
      const release = (): void => {
        activeNotifications.delete(notification);
      };
      notification.on("close", release);
      notification.on("failed", release);
      notification.on("click", () => {
        release();
        void showSetupWindow({ section: "star" });
      });
      rememberActiveNotification(notification);
      notification.show();
    },
  });
  starMemoryMonitor = monitor;
  void Promise.resolve(startupSeedReady).then(() => {
    if (starMemoryMonitor === monitor && !isQuitting) monitor.start();
  });
}

async function syncStarMemoryBeforeStarStart(config: ShellConfig): Promise<void> {
  const monitor = starMemoryMonitor;
  await startupSeedReady;
  if (!monitor || monitor !== starMemoryMonitor || isQuitting) return;
  const options = starMemoryOptions(config);
  const cliBinary = resolveStarMemoryCliBinary(options);
  if (!options.starEnabled || !cliBinary) return;
  await initializeStarMemory(cliBinary, resolveStarMemoryRoot(options.starDataDir));
  if (monitor !== starMemoryMonitor || isQuitting) return;
  const result = ensureStarMemoryInOpenClawConfig({ ...options, cliBinary });
  const snapshot = monitor.getSnapshot();
  if (snapshot.lastCheckedAt && snapshot.star.state !== result.state) {
    void monitor.probeNow().catch(() => undefined);
  }
}

function requireStarMemoryMonitor(event: Electron.IpcMainInvokeEvent): StarMemoryMonitor {
  if (!isTrustedSetupSender(event)) {
    throw new Error("设置窗口未获授权。");
  }
  if (!starMemoryMonitor) throw new Error("共享记忆尚未就绪。");
  return starMemoryMonitor;
}

function parseStarMemoryAgentIds(value: unknown): StarMemoryAgentId[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > STAR_MEMORY_AGENT_IDS.length) {
    throw new Error("智能体列表无效。");
  }
  const allowed: ReadonlySet<unknown> = new Set(STAR_MEMORY_AGENT_IDS);
  const ids: unknown[] = [...value];
  if (!ids.every((id): id is StarMemoryAgentId => allowed.has(id))) {
    throw new Error("智能体列表无效。");
  }
  return [...new Set(ids)];
}

function stopManagedCapabilities(): void {
  managedCapabilities?.dispose();
  managedCapabilities = null;
}

function startManagedCapabilities(): void {
  stopManagedCapabilities();
  const config = currentConfig;
  if (!config) return;
  const caCertPath = defaultAiUpstreamCaCertPath();
  applyManagedAiUpstream({
    serverUrl: config.serverUrl,
    allowSelfSignedCert: config.allowSelfSignedCert,
    caCertPath,
  });
  const homeDir = os.homedir();
  const starDataDir = resolveManagedStarDataDir({
    platform: process.platform,
    homeDir,
    ...(config.star?.instanceDir ? { instanceDir: config.star.instanceDir } : {}),
  });
  const controller = new ManagedCapabilitiesController({
    serverUrl: config.serverUrl,
    allowSelfSignedCert: config.allowSelfSignedCert,
    caCertPath,
    userDataDir: app.getPath("userData"),
    starDataDir,
    initialModes: coerceStarCapabilities(config.star?.capabilities),
    getPat: () => unifiedAuth?.getActivePat() ?? Promise.resolve(null),
    getLocalProxyInfo: () => ({
      port: localAiProxy?.getPort() ?? null,
      token: localAiProxy?.getLocalToken() ?? null,
      baseUrl: localAiProxy?.getBaseUrl() ?? null,
    }),
    onUpdateProxyUpstream: (upstream) => {
      applyManagedAiUpstream(upstream);
    },
    onUpdateProxyAuthToken: (pat, options) => {
      localAiProxy?.setAuthToken(pat, options);
      starVoiceBridge.setAuthToken(pat);
    },
    requestJson: (url, options) =>
      getMainNetTransport().requestJson(url, options),
    persistModes: async (modes) => {
      const active = currentConfig;
      if (!active) return;
      const nextStar = active.star
        ? { ...active.star, capabilities: { ...modes } }
        : {
            enabled: false,
            mode: "local" as const,
            defaultLanding: "bayclaw" as const,
            capabilities: { ...modes },
          };
      const saved = await saveShellConfig(configPath(), {
        ...active,
        star: nextStar,
      });
      currentConfig = saved;
    },
    onOpenClawConfigChanged: ({ changed, source }) => {
      const active = currentConfig;
      if (!changed || managedCapabilities !== controller || !active || !starSupervisor ||
        starStatus.mode !== "local" || starStatus.state !== "running") return;
      if (source === "user_mode" || (source === "auth" && controller.getSnapshot().status === "signed_out")) {
        void restartStar().catch(() => undefined);
      } else {
        void deferredStarConfigRestart.schedule(active).catch(() => undefined);
      }
    },
    onChanged: (snapshot) => {
      if (setupWindow && !setupWindow.isDestroyed()) {
        setupWindow.webContents.send("shell:managed-capabilities-changed", snapshot);
      }
    },
  });
  managedCapabilities = controller;
  void controller.initialize().catch(() => undefined);
}

/** Instantiates the manager and schedules the 6-hour PAT renewal. */
function startUnifiedAuth(): void {
  stopUnifiedAuth();
  const manager = createUnifiedAuthManager();
  if (!manager) return;
  unifiedAuth = manager;
  void manager
    .initialize()
    .catch(() => undefined)
    .then(() => manager.syncFromSession())
    .catch(() => undefined);
  const timer = setInterval(() => {
    void unifiedAuth?.renewIfNeeded().catch(() => undefined);
  }, UNIFIED_AUTH_RENEW_INTERVAL_MS);
  timer.unref?.();
  unifiedAuthRenewTimer = timer;
}


/**
 * Everything the local status page renders. Detection and CLI inspection are
 * best-effort: an unreachable loopback port or missing profile simply reports
 * "not found" instead of blocking the page.
 */
async function buildStarStatusSnapshot(): Promise<StarStatusSnapshot> {
  const config = currentConfig;
  const runtimeRoot = starRuntimeRoot();
  const [detected, cli, canRollback, managedCurrent, managedRuntime] = await Promise.all([
    detectExistingHelixHelm({ timeoutMs: 600 }).catch(() => null),
    inspectStarCliLink({
      serverUrl: config?.serverUrl ?? "",
      instanceId: starStatus.instanceId,
      profileName: starProfileName(),
    }).catch(() => null),
    canRollbackStarRuntime(runtimeRoot, { dataDir: resolveManagedStarDataDir() }).catch(() => false),
    readStarRuntimeCurrent(runtimeRoot).catch(() => null),
    resolveManagedStarRuntime(runtimeRoot).catch(() => null),
  ]);

  const install: StarInstallSnapshot = {
    installedVersion: managedCurrent?.version ?? starStatus.version,
    managedInstalled: managedRuntime !== null,
    managedVersion: managedCurrent?.version ?? null,
    latestVersion: starAvailableVersion,
    availableVersion: starAvailableVersion,
    canInstall:
      starEnabled() &&
      !starInstallInProgress &&
      starStatus.state !== "running" &&
      starStatus.state !== "starting",
    canRollback,
  };

  return {
    status: { ...starStatus },
    install,
    helixhelmDetected: detected?.running === true,
    cli: cli ?? {
      profileName: starProfileName(),
      profileConfigPath: "",
      cliBinary: null,
      linked: false,
      serverMatches: false,
      caConfigured: false,
    },
    progress: starInstallProgress,
    unifiedAuth: unifiedAuthSnapshot(),
  };
}

/** Pushes the current snapshot to the local status page. */
async function broadcastStarStatus(): Promise<void> {
  if (!starStatusView || starStatusView.webContents.isDestroyed()) return;
  const snapshot = await buildStarStatusSnapshot();
  if (!starStatusView || starStatusView.webContents.isDestroyed()) return;
  starStatusView.webContents.send("star-status:changed", snapshot);
}

function reportStarProgress(progress: StarRuntimeInstallProgress): void {
  starInstallProgress = progress;
  starStatusView?.webContents.send("star-status:progress", progress);
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.webContents.send("shell:star-install-progress", progress);
  }
}

let starUnreadCount = 0;

/**
 * The one workspace count the OS badge reflects. The BayClaw view is
 * authoritative when it has reported, so child windows showing the same
 * workspace cannot double-count it.
 */
function currentBadgeCount(): number {
  const contents = bayclawContents();
  if (contents && !contents.isDestroyed() && unreadBadgeCounts.has(contents)) {
    return unreadBadgeCounts.get(contents) ?? 0;
  }
  let max = 0;
  for (const count of unreadBadgeCounts.values()) {
    if (count > max) max = count;
  }
  return max;
}

function applyUnreadBadge(): void {
  const totalUnread = currentBadgeCount() + starUnreadCount;
  currentUnreadCount = totalUnread;
  if (process.platform === "darwin") {
    app.dock?.setBadge(formatDockBadge(totalUnread));
  } else if (process.platform === "linux") {
    // Guarded: not every Linux desktop exposes a badge service.
    try {
      app.setBadgeCount(totalUnread);
    } catch {
      // Badge is decorative; the tray tooltip still carries the count.
    }
  }
  refreshTray();
}

function clearStarUnread(): void {
  if (starUnreadCount === 0) return;
  starUnreadCount = 0;
  applyUnreadBadge();
  broadcastBadgeSummary();
}

function clearUnreadBadgeFor(contents: WebContents): void {
  if (unreadBadgeCounts.delete(contents)) applyUnreadBadge();
}

/** Tray assets ship alongside `dist/` in both dev checkouts and `app.asar`. */
function trayAssetsDir(): string {
  return path.join(__dirname, "..", "..", "assets");
}

function openInboxForSlug(slug: string): void {
  const config = currentConfig;
  const contents = bayclawContents();
  if (!config || !contents || contents.isDestroyed()) return;
  const targetUrl = `${config.serverUrl.replace(/\/+$/, "")}/${encodeURIComponent(slug)}/inbox`;
  if (!isTrustedWebOrigin(targetUrl, config.serverUrl)) return;
  setActiveView("bayclaw");
  void contents.loadURL(targetUrl).catch(() => undefined);
}

/**
 * Opens the inbox of the workspace the BayClaw view is currently showing.
 * Without a workspace in the URL the tray entry only brings the app forward.
 */
function openInboxFromTray(): void {
  const config = currentConfig;
  const contents = bayclawContents();
  if (!config || !contents || contents.isDestroyed()) {
    showPrimaryWindow();
    return;
  }
  focusMainWindow();
  setActiveView("bayclaw");
  const currentUrl = contents.getURL();
  const slug = extractWorkspaceSlugFromUrl(currentUrl, config.serverUrl);
  if (!slug) return;
  if (
    isViewingNotificationDestination(
      currentUrl,
      { slug, issueKey: "inbox" },
      config.serverUrl,
    )
  ) {
    return;
  }
  openInboxForSlug(slug);
}

function activeAgentCount(): number {
  return (herdrBridge?.getTerminals() ?? []).filter(
    (terminal) =>
      terminal.managedByBayclaw && terminal.alive && terminal.status === "working",
  ).length;
}

function blockedAgentCount(): number {
  return (herdrBridge?.getTerminals() ?? []).filter(
    (terminal) =>
      terminal.managedByBayclaw && terminal.alive && terminal.status === "blocked",
  ).length;
}

function pruneRecentCompleted(nowMs = Date.now()): void {
  for (const [address, completedAt] of recentCompletedMap.entries()) {
    if (nowMs - completedAt > RECENT_COMPLETED_WINDOW_MS || nowMs < completedAt) {
      recentCompletedMap.delete(address);
    }
  }
}

function clearExecutionTimers(): void {
  if (recentCompletedExpireTimer) {
    clearTimeout(recentCompletedExpireTimer);
    recentCompletedExpireTimer = null;
  }
  if (latestOutputPollTimer) {
    clearInterval(latestOutputPollTimer);
    latestOutputPollTimer = null;
  }
  latestOutputPollInFlight = false;
}

function scheduleRecentCompletedExpiry(): void {
  if (recentCompletedExpireTimer) {
    clearTimeout(recentCompletedExpireTimer);
    recentCompletedExpireTimer = null;
  }
  const nowMs = Date.now();
  pruneRecentCompleted(nowMs);
  if (recentCompletedMap.size === 0) return;

  let earliestExpiry = Number.POSITIVE_INFINITY;
  for (const completedAt of recentCompletedMap.values()) {
    const remaining = RECENT_COMPLETED_WINDOW_MS - (nowMs - completedAt);
    if (remaining < earliestExpiry) earliestExpiry = remaining;
  }
  if (!Number.isFinite(earliestExpiry)) return;

  recentCompletedExpireTimer = setTimeout(() => {
    recentCompletedExpireTimer = null;
    pruneRecentCompleted();
    layoutViews();
    pushAllExecutionViews();
    scheduleRecentCompletedExpiry();
  }, Math.max(50, earliestExpiry + 50));
}

function toMonitorTerminalView(terminal: HerdrTerminalSummary): MonitorTerminalView {
  return {
    address: terminal.address,
    name: terminal.name,
    status: terminal.status,
    cwd: terminal.cwd,
    command: terminal.command,
    ...(terminal.agentId ? { agentId: terminal.agentId } : {}),
    alive: terminal.alive,
    managedByBayclaw: terminal.managedByBayclaw,
    ...(terminal.title ? { title: terminal.title } : {}),
    ...(terminal.runId ? { runId: terminal.runId } : {}),
    ...(terminal.source ? { source: terminal.source } : {}),
    ...(terminal.parent ? { parent: terminal.parent } : {}),
    ...(terminal.turn !== undefined ? { turn: terminal.turn } : {}),
    ...(terminal.exitCode !== undefined ? { exitCode: terminal.exitCode } : {}),
    ...(terminal.reason ? { reason: terminal.reason } : {}),
    ...(terminal.where ? { where: terminal.where } : {}),
    ...(terminal.createdAt ? { createdAt: terminal.createdAt } : {}),
    updatedAt: terminal.updatedAt,
    ...(terminal.finishedAt ? { finishedAt: terminal.finishedAt } : {}),
    ...(terminal.labels ? { labels: { ...terminal.labels } } : {}),
    ...(terminal.machine ? { machine: terminal.machine } : {}),
    ...(terminal.keep !== undefined ? { keep: terminal.keep } : {}),
  };
}

function effectiveChromeTheme(): ShellChromeTheme {
  const tab = bayclawContents();
  return resolveEffectiveShellTheme(
    activeView,
    { ...reportedThemeByView, bayclaw: tab ? bayclawTabThemes.get(tab) : undefined },
    nativeTheme.shouldUseDarkColors,
  );
}

function syncLocalPageTheme(contents: WebContents, theme = effectiveChromeTheme()): void {
  if (contents.isDestroyed()) return;
  void contents.executeJavaScript(
    `document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`,
  ).catch(() => undefined);
}

function applyChromeThemeToViews(): void {
  const theme = effectiveChromeTheme();
  if (theme === currentChromeTheme) return;
  currentChromeTheme = theme;
  const palette = getShellThemePalette(theme);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setBackgroundColor(palette.windowBg);
  if (railView && !railView.webContents.isDestroyed()) railView.setBackgroundColor(palette.railBg);
  if (bayclawTabBarView && !bayclawTabBarView.webContents.isDestroyed()) {
    bayclawTabBarView.setBackgroundColor(palette.tabBarBg);
  }
  if (starStatusView && !starStatusView.webContents.isDestroyed()) {
    starStatusView.setBackgroundColor(palette.contentBg);
    syncLocalPageTheme(starStatusView.webContents, theme);
  }
  if (activityBarView && !activityBarView.webContents.isDestroyed()) {
    activityBarView.setBackgroundColor(palette.windowBg);
  }
  if (drawerView && !drawerView.webContents.isDestroyed()) drawerView.setBackgroundColor(palette.windowBg);
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.setBackgroundColor(palette.setupBg);
    syncLocalPageTheme(setupWindow.webContents, theme);
  }
  broadcastBadgeSummary();
  broadcastBayClawTabBarState();
  pushActivityBarSnapshot();
  pushDrawerSnapshot();
}

function badgeSummary(): ShellViewBadgeSummary {
  const auth = unifiedAuth?.getSnapshot();
  const tunnelEnabled = currentConfig?.tunnel?.enabled === true;
  return {
    activeView,
    theme: effectiveChromeTheme(),
    platform: process.platform,
    isFullScreen: mainWindow?.isFullScreen() === true,
    starEnabled: currentConfig?.star?.enabled === true,
    starState: starStatus.state,
    bayclawUnread: currentBadgeCount(),
    starUnread: starUnreadCount,
    activeAgentCount: activeAgentCount(),
    blockedAgentCount: blockedAgentCount(),
    ...(auth
      ? {
          unifiedAuthStatus: auth.status,
          unifiedUserName: auth.user?.name ?? null,
          unifiedUserEmail: auth.user?.email ?? null,
        }
      : {}),
    tunnelEnabled,
    ...(tunnelEnabled
      ? { networkTransport: currentNetworkTransportSnapshot() }
      : {}),
  };
}

function broadcastBadgeSummary(): void {
  if (!railView || railView.webContents.isDestroyed()) return;
  railView.webContents.send("chrome:state-changed", badgeSummary());
}

function buildMonitorSnapshot(): MonitorSnapshot {
  const nowMs = Date.now();
  pruneRecentCompleted(nowMs);
  const terminals = herdrBridge?.getTerminals() ?? [];
  return {
    theme: effectiveChromeTheme(),
    herdrAvailable: herdrBridge?.isAvailable() === true,
    herdrAppAvailable: localAgents?.herdrAppAvailable === true,
    hcBinary: localAgents?.hcBinary ?? herdrBridge?.getHcBinary() ?? null,
    hcVersion: herdrBridge?.getHcVersion() ?? null,
    managedActiveCount: activeAgentCount(),
    managedBlockedCount: blockedAgentCount(),
    recentCompletedCount: recentCompletedMap.size,
    drawerOpen,
    drawerAddress,
    agents: (localAgents?.agents ?? []).map((agent) => ({
      id: agent.id,
      label: agent.label,
      available: agent.available,
      binaryPath: agent.binaryPath,
      capabilities: [...agent.capabilities],
      ...(agent.hint ? { hint: agent.hint } : {}),
    })),
    terminals: terminals.map(toMonitorTerminalView),
  };
}

function buildActivityBarSnapshot(): ActivityBarSnapshot {
  const nowMs = Date.now();
  pruneRecentCompleted(nowMs);
  const terminals = herdrBridge?.getTerminals() ?? [];
  const managedActive = terminals.filter(
    (terminal) =>
      terminal.managedByBayclaw &&
      terminal.alive &&
      (terminal.status === "working" || terminal.status === "blocked"),
  );
  const managedBlocked = managedActive.filter((terminal) => terminal.status === "blocked");
  const managedWorking = managedActive.filter((terminal) => terminal.status === "working");
  const recentCompleted = terminals
    .filter(
      (terminal) =>
        terminal.managedByBayclaw &&
        !terminal.alive &&
        recentCompletedMap.has(terminal.address),
    )
    .sort(
      (a, b) =>
        (recentCompletedMap.get(b.address) ?? 0) -
        (recentCompletedMap.get(a.address) ?? 0),
    );

  const ordered = [...managedBlocked, ...managedWorking, ...recentCompleted];
  const primary = ordered[0] ?? null;
  const visible = shouldShowActivityBar({
    bayclawAuthUnlocked,
    railVisible,
    activeView,
    terminals,
    recentCompletedAddresses: recentCompletedMap,
    nowMs,
    drawerOpen,
    dismissedKey: activityBarDismissedKey,
    starNativeUiActive: isStarNativeUiActive(),
  });

  return {
    theme: effectiveChromeTheme(),
    visible,
    drawerOpen,
    drawerAddress,
    activeCount: managedWorking.length,
    blockedCount: managedBlocked.length,
    recentCompletedCount: recentCompleted.length,
    primaryTask: primary ? toMonitorTerminalView(primary) : null,
    tasks: ordered.map(toMonitorTerminalView),
    latestLine: primary ? (latestOutputCache.get(primary.address) ?? "") : "",
  };
}

function buildStarLocalAgentCards(): StarLocalAgentCardSummary[] {
  const terminals = herdrBridge?.getTerminals() ?? [];
  return terminals.map((terminal) => ({
    address: terminal.address,
    name: terminal.name,
    ...(terminal.title ? { title: terminal.title } : {}),
    ...(terminal.runId ? { runId: terminal.runId } : {}),
    ...(terminal.agentId ? { agentId: terminal.agentId } : {}),
    ...(terminal.source ? { source: terminal.source } : {}),
    status: terminal.status,
    alive: terminal.alive,
    managedByBayclaw: terminal.managedByBayclaw,
    ...(terminal.exitCode !== undefined ? { exitCode: terminal.exitCode } : {}),
    ...(terminal.turn !== undefined ? { turn: terminal.turn } : {}),
    ...(terminal.createdAt ? { createdAt: terminal.createdAt } : {}),
    updatedAt: terminal.updatedAt,
    ...(terminal.finishedAt ? { finishedAt: terminal.finishedAt } : {}),
  }));
}

function pushActivityBarSnapshot(): void {
  if (!activityBarView || activityBarView.webContents.isDestroyed()) return;
  activityBarView.webContents.send(
    "activity-bar:snapshot-changed",
    buildActivityBarSnapshot(),
  );
}

function pushDrawerSnapshot(): void {
  if (!drawerView || drawerView.webContents.isDestroyed()) return;
  drawerView.webContents.send("drawer:snapshot-changed", buildMonitorSnapshot());
}

function pushStarLocalAgentCards(): void {
  if (!starView || starView.webContents.isDestroyed()) return;
  starView.webContents.send(
    "star:local-agent-cards-changed",
    buildStarLocalAgentCards(),
  );
}

function emptyWorkspaceDoc(): HerdrWorkspaceDoc {
  return { version: 0, spaces: [], machines: [] };
}

function ensureHerdrPtyClient(): HerdrPtyClient {
  const resolvedHc =
    localAgents?.hcBinary ??
    herdrBridge?.getHcBinary() ??
    resolveHcBinary({
      resourcesPath: process.resourcesPath,
      env: process.env,
    });
  if (!herdrPtyClient) {
    herdrPtyClient = new HerdrPtyClient({
      hcBinary: resolvedHc,
      env: process.env,
    });
    herdrPtyClient.onData((payload) => {
      if (!starView || starView.webContents.isDestroyed()) return;
      starView.webContents.send("star:local-agents-pty-data", payload);
    });
    herdrPtyClient.onClosed((payload) => {
      if (!starView || starView.webContents.isDestroyed()) return;
      starView.webContents.send("star:local-agents-pty-closed", payload);
    });
  } else if (resolvedHc && herdrPtyClient.getHcBinary() !== resolvedHc) {
    herdrPtyClient.setHcBinary(resolvedHc);
  }
  return herdrPtyClient;
}

async function restartHerdrServerForStaleHolder(): Promise<HerdrPtyClient | null> {
  if (herdrBridge) {
    const ok = await herdrBridge.restartServer().catch(() => false);
    if (!ok) return null;
  } else {
    const hcBinary =
      localAgents?.hcBinary ??
      resolveHcBinary({
        resourcesPath: process.resourcesPath,
        env: process.env,
      });
    if (!hcBinary) return null;
    await new Promise<void>((resolve, reject) => {
      execFile(hcBinary, ["server", "restart"], { windowsHide: true }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    }).catch(() => undefined);
  }
  herdrPtyClient?.dispose();
  herdrPtyClient = null;
  return ensureHerdrPtyClient();
}

async function pushStarWorkspaceDocChanged(): Promise<void> {
  if (!starView || starView.webContents.isDestroyed()) return;
  if (workspaceDocPushInFlight) {
    workspaceDocPushPending = true;
    return;
  }
  workspaceDocPushInFlight = true;
  try {
    const client = ensureHerdrPtyClient();
    if (!client.getHcBinary()) return;
    const doc = await fetchAggregatedWorkspaceDoc(client);
    if (!starView || starView.webContents.isDestroyed()) return;
    starView.webContents.send("star:local-agents-workspace-changed", doc);
  } catch {
    // Best-effort push; hc may not be running yet.
  } finally {
    workspaceDocPushInFlight = false;
    if (workspaceDocPushPending) {
      workspaceDocPushPending = false;
      void pushStarWorkspaceDocChanged();
    }
  }
}

function pushStarLocalAgentsSnapshot(): void {
  if (!starView || starView.webContents.isDestroyed()) return;
  starView.webContents.send(
    "star:local-agents-snapshot-changed",
    buildMonitorSnapshot(),
  );
}

function pushAllExecutionViews(): void {
  pushActivityBarSnapshot();
  pushDrawerSnapshot();
  pushStarLocalAgentCards();
  pushStarLocalAgentsSnapshot();
}

async function pollPrimaryLatestOutput(): Promise<void> {
  if (latestOutputPollInFlight || !herdrBridge?.isAvailable()) return;
  const snapshot = buildActivityBarSnapshot();
  const primary = snapshot.primaryTask;
  if (
    !primary ||
    primary.alive === false ||
    (primary.status !== "working" && primary.status !== "blocked")
  ) {
    return;
  }
  latestOutputPollInFlight = true;
  try {
    const raw = await herdrBridge.readTerminal(primary.address, {
      lines: 20,
      maxChars: 8192,
    });
    const line = extractLatestOutputLine(raw, 120);
    if (latestOutputCache.get(primary.address) !== line) {
      latestOutputCache.set(primary.address, line);
      pushActivityBarSnapshot();
    }
  } catch {
    // Polling is best-effort; ignore transient RPC failures.
  } finally {
    latestOutputPollInFlight = false;
  }
}

function syncLatestOutputPolling(): void {
  const terminals = herdrBridge?.getTerminals() ?? [];
  const hasActiveManaged = terminals.some(
    (terminal) =>
      terminal.managedByBayclaw &&
      terminal.alive &&
      (terminal.status === "working" || terminal.status === "blocked"),
  );
  if (!hasActiveManaged || !herdrBridge?.isAvailable()) {
    if (latestOutputPollTimer) {
      clearInterval(latestOutputPollTimer);
      latestOutputPollTimer = null;
    }
    return;
  }
  if (!latestOutputPollTimer) {
    void pollPrimaryLatestOutput();
    latestOutputPollTimer = setInterval(() => {
      void pollPrimaryLatestOutput();
    }, 2000);
  }
}

function openStarFromTray(): void {
  setActiveView("star");
  focusMainWindow();
}

function refreshTray(): void {
  if (!tray || tray.isDestroyed()) return;
  const starEnabled = currentConfig?.star?.enabled === true;
  tray.setToolTip(formatTrayTooltip(APP_NAME, currentUnreadCount));
  tray.setContextMenu(
    Menu.buildFromTemplate(
      buildTrayMenuTemplate({
        appName: APP_NAME,
        unreadCount: currentUnreadCount,
        configured: currentConfig !== null,
        availableUpdateVersion,
        starEnabled,
        starState: starStatus.state,
        starFloating: starFloating.state,
        actions: {
          openApp: () => showPrimaryWindow(),
          openInbox: () => openInboxFromTray(),
          checkForUpdates: () => {
            void runUpdateCheck({ manual: true });
          },
          openServerSettings: () => {
            void showSetupWindow({ section: "network" });
          },
          openSystemPermissions: () => {
            void showSetupWindow({ section: "permissions" });
          },
          syncUnifiedLogin: () => {
            void unifiedAuth?.syncFromSession().catch(() => undefined);
          },
          quit: () => {
            isQuitting = true;
            app.quit();
          },
          ...(starEnabled
            ? {
                openStar: openStarFromTray,
                toggleStarFloating: () => starFloating.toggle(),
                restartStar: () => {
                  starAutoRetryCount = 0;
                  void restartStar();
                },
                linkStarWorkspace: () => {
                  void linkStarToTeamWorkspace();
                },
              }
            : {}),
        },
      }),
    ),
  );
}

function createTray(): void {
  if (tray && !tray.isDestroyed()) return;
  const iconPath = resolveTrayIconPath(process.platform, trayAssetsDir());
  const image = nativeImage.createFromPath(iconPath);
  if (image.isEmpty()) {
    console.warn(`[desktop-shell] Tray icon is empty: ${iconPath}`);
  }
  // The @2x variant is picked up automatically by the `...Template.png` name.
  if (process.platform === "darwin") image.setTemplateImage(true);
  tray = new Tray(image);
  // On macOS, clicking the menu bar icon opens the context menu; attaching a
  // click handler there would fight the menu by stealing focus.
  if (process.platform !== "darwin") {
    tray.on("click", () => showPrimaryWindow());
    tray.on("double-click", () => showPrimaryWindow());
  }
  refreshTray();
}

function destroyTray(): void {
  if (!tray) return;
  if (!tray.isDestroyed()) tray.destroy();
  tray = null;
}

/** True when the active BayClaw view already shows the exact destination. */
function foregroundWindowViewingDestination(
  payload: NativeNotificationPayload,
  serverUrl: string,
): boolean {
  const contents = bayclawContents();
  if (
    activeView === "bayclaw" &&
    contents &&
    !contents.isDestroyed() &&
    windowForeground(mainWindow) &&
    isViewingNotificationDestination(contents.getURL(), payload, serverUrl)
  ) {
    return true;
  }
  return BrowserWindow.getAllWindows().some((win) => {
    if (win.isDestroyed() || win === setupWindow) return false;
    if (!windowForeground(win)) return false;
    return isViewingNotificationDestination(
      win.webContents.getURL(),
      payload,
      serverUrl,
    );
  });
}

/**
 * Keeps the new banner referenced until the user acts on it. Without this a
 * banner whose `click` has not fired yet can be garbage-collected.
 */
function rememberActiveNotification(notification: Notification): void {
  activeNotifications.add(notification);
  while (activeNotifications.size > MAX_ACTIVE_NOTIFICATIONS) {
    const oldest = activeNotifications.values().next().value;
    if (!oldest) break;
    activeNotifications.delete(oldest);
  }
}

function handleNotificationClick(
  payload: NativeNotificationPayload,
  serverUrl: string,
): void {
  focusMainWindow();
  // An unresolved source workspace must never route to the wrong one.
  if (!payload.slug) return;
  const targetUrl = buildNotificationTargetUrl(payload, serverUrl);

  const navigation: InboxOpenPayload = {
    slug: payload.slug,
    itemId: payload.itemId,
  };
  if (payload.chatSessionId) navigation.chatSessionId = payload.chatSessionId;
  else if (payload.issueKey) navigation.issueKey = payload.issueKey;

  if (bayclawTabs && bayclawAuthUnlocked && targetUrl) {
    const existingTab = bayclawTabs.findByResourceKey(targetUrl);
    if (existingTab) {
      const wasLive = bayclawTabViews.has(existingTab.id);
      activateBayClawTab(existingTab.id);
      const contents = bayclawContents();
      if (contents && !contents.isDestroyed()) {
        if (
          wasLive &&
          isTrustedWebOrigin(contents.getURL(), serverUrl) &&
          inboxOpenReadyContents.has(contents)
        ) {
          contents.send("shell:inbox-open", navigation);
        } else if (contents.getURL() !== targetUrl) {
          void contents.loadURL(targetUrl).catch(() => undefined);
        }
      }
      return;
    }
    if (bayclawTabs.getActiveTab()?.pinned) {
      openBayClawTab(targetUrl, { activate: true });
      return;
    }
  }

  setActiveView("bayclaw");
  ensureActiveBayClawTabMounted();
  const contents = bayclawContents();
  if (!contents || contents.isDestroyed()) return;

  if (
    isTrustedWebOrigin(contents.getURL(), serverUrl) &&
    inboxOpenReadyContents.has(contents)
  ) {
    contents.send("shell:inbox-open", navigation);
    return;
  }

  // Older web deployments have no in-app listener: fall back to a full load.
  if (targetUrl) void contents.loadURL(targetUrl).catch(() => undefined);
}

function showNativeNotification(
  payload: NativeNotificationPayload,
  serverUrl: string,
): void {
  const notification = new Notification({
    title: payload.title,
    body: payload.body,
  });
  const notificationGeneration = notificationSessionGeneration;
  const release = (): void => {
    activeNotifications.delete(notification);
  };
  notification.on("close", release);
  notification.on("failed", release);
  notification.on("click", () => {
    release();
    // Ignore banners raised for a server that has since been left.
    if (notificationGeneration !== notificationSessionGeneration) return;
    handleNotificationClick(payload, serverUrl);
  });
  rememberActiveNotification(notification);
  notification.show();

  // Windows never brings its taskbar entry forward on its own.
  if (process.platform === "win32" && !windowForeground(mainWindow)) {
    mainWindow?.flashFrame(true);
  }
}

function isDevToolsAllowed(contents: WebContents): boolean {
  return !app.isPackaged || contents.isDevToolsOpened();
}

function configureContentWindow(
  win: BrowserWindow,
  contents: WebContents = win.webContents,
  options?: { allowOpenInNewTab?: boolean },
): void {
  const isWindowContents = contents === win.webContents;
  installSessionPermissionHandlers(contents.session, () => currentConfig?.serverUrl ?? null);
  installDownloadHandler(contents.session, () => app.getPath("downloads"));
  installContextMenu(win, {
    webContents: contents,
    getServerUrl: () => currentConfig?.serverUrl ?? null,
    ...(options?.allowOpenInNewTab
      ? {
          openNewTab: (url: string) => {
            if (bayclawAuthUnlocked && bayclawTabs) {
              openBayClawTab(url, { activate: false });
            }
          },
        }
      : {}),
    openNewWindow: (url) => {
      createChildWindow(url);
    },
    isInspectEnabled: isDevToolsAllowed,
  });
  if (isWindowContents) {
    installWindowForegroundEvents(win);
    attachNavigationGestures(win);
  }

  // A new document has not registered its inbox listener yet.
  contents.on(
    "did-start-navigation",
    (_event, _url, isInPage, isMainFrame) => {
      if (!isInPage && isMainFrame) {
        inboxOpenReadyContents.delete(contents);
        navigatePathReadyContents.delete(contents);
      }
    },
  );
  contents.on("render-process-gone", () => {
    inboxOpenReadyContents.delete(contents);
    navigatePathReadyContents.delete(contents);
  });
  const clearBadgeOnLoginUrl = (url: string): void => {
    const config = currentConfig;
    if (!config || contents !== bayclawContents()) return;
    if (isLoginUrl(url, config.serverUrl)) clearUnreadBadgeFor(contents);
  };
  contents.on("did-navigate", (_event, url) => clearBadgeOnLoginUrl(url));
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (isMainFrame) clearBadgeOnLoginUrl(url);
  });
  contents.on("destroyed", () => {
    inboxOpenReadyContents.delete(contents);
    navigatePathReadyContents.delete(contents);
    clearUnreadBadgeFor(contents);
  });
}

/**
 * Closing the main window keeps the app (and its realtime socket) alive in the
 * tray. Window state is snapshotted first, and macOS exits native fullscreen
 * before hiding so no empty Space is left behind.
 */
function installHideOnClose(win: BrowserWindow): void {
  win.on("close", (event) => {
    if (isQuitting) return;
    if (windowStateFile) {
      const state = snapshotWindowState(win);
      if (state) saveWindowStateSync(windowStateFile, state);
    }
    flushPersistBayClawTabsSync();
    event.preventDefault();

    if (process.platform === "darwin" && win.isFullScreen()) {
      win.once("leave-full-screen", () => {
        if (!win.isDestroyed() && !isQuitting) win.hide();
      });
      win.setFullScreen(false);
      return;
    }
    win.hide();
  });
}

function attachNavigationGuards(
  win: BrowserWindow,
  contents: WebContents = win.webContents,
): void {
  const decideWithBootstrap = (targetUrl: string): "allow" | "external" | "block" => {
    const config = currentConfig;
    if (!config) return "block";
    if (
      activeBootstrapAuthUrl &&
      isTrustedWebOrigin(targetUrl, activeBootstrapAuthUrl)
    ) {
      return "allow";
    }
    return decideNavigation(targetUrl, config.serverUrl);
  };

  contents.on("will-navigate", (event, targetUrl) => {
    const decision = decideWithBootstrap(targetUrl);
    if (decision === "allow") return;
    event.preventDefault();
    const path = currentConfig && resolveBayClawHandoffPath(targetUrl, currentConfig);
    if (path) openProtocolNavigate(path);
    else if (decision === "external") void openExternalSafely(targetUrl);
  });

  contents.setWindowOpenHandler(({ url, disposition }) => {
    const decision = decideWithBootstrap(url);
    const newTab = !!mainWindow && !mainWindow.isDestroyed() &&
      !!bayclawTabs && bayclawAuthUnlocked && disposition !== "new-window";
    const activate = disposition !== "background-tab";
    if (decision === "allow") {
      if (newTab) openBayClawTab(url, { activate });
      else createChildWindow(url);
    } else {
      const path = currentConfig && resolveBayClawHandoffPath(url, currentConfig);
      if (path) openProtocolNavigate(path, newTab ? { newTab, activate } : undefined);
      else if (decision === "external") void openExternalSafely(url);
    }
    return { action: "deny" };
  });

  contents.on("will-attach-webview", (event) => {
    event.preventDefault();
  });
}

/**
 * macOS trackpad swipes and Windows/Linux mouse back/forward buttons map onto
 * Chromium's own navigation history, matching what a browser would do.
 */
function attachNavigationGestures(win: BrowserWindow): void {
  const historyForWindow = (): Electron.NavigationHistory | null => {
    if (win === mainWindow) {
      return activeContents()?.navigationHistory ?? null;
    }
    return win.webContents.navigationHistory;
  };

  win.on("swipe", (_event, direction) => {
    const history = historyForWindow();
    if (!history) return;
    // macOS trackpad swipe: swiping right pulls the previous page back in;
    // swiping left advances forward (matches apps/desktop navigation-gestures).
    if (direction === "right" && history.canGoBack()) history.goBack();
    else if (direction === "left" && history.canGoForward()) history.goForward();
  });

  win.on("app-command", (_event, command) => {
    const history = historyForWindow();
    if (!history) return;
    if (command === "browser-backward" && history.canGoBack()) history.goBack();
    else if (command === "browser-forward" && history.canGoForward()) history.goForward();
  });
}

/**
 * An actionable failure dialog. Exactly one dialog is shown per failed load:
 * `did-fail-load` and the `loadURL` rejection both funnel here, and the first
 * caller wins while `showingLoadError` is set.
 */
function showLoadFailure(
  win: BrowserWindow,
  config: ShellConfig,
  targetUrl: string,
  detail: string,
  onSettled: () => void,
  targetContents?: WebContents,
): void {
  if (win.isDestroyed()) {
    onSettled();
    return;
  }
  if (!win.isVisible()) win.show();

  const retryUrl = isTrustedWebOrigin(targetUrl, config.serverUrl)
    ? targetUrl
    : config.serverUrl;

  const localNetworkHint =
    process.platform === "darwin" && detail.includes("ERR_ADDRESS_UNREACHABLE")
      ? "\n\nOn macOS, allow BayClaw in System Settings → Privacy & Security → Local Network, then click Retry."
      : "";

  void dialog
    .showMessageBox(win, {
      type: "error",
      title: `${APP_NAME} could not load the server`,
      message: "The server did not respond.",
      detail: `${targetUrl}\n\n${detail}${localNetworkHint}\n\nCheck the address in Server Settings, or retry once the server is reachable.`,
      buttons: ["Retry", "Server Settings…", "Close"],
      defaultId: 0,
      cancelId: 2,
    })
    .then(
      (result) => {
        onSettled();
        if (win.isDestroyed()) return;
        if (result.response === 0) {
          const contents =
            targetContents && !targetContents.isDestroyed()
              ? targetContents
              : bayclawContents();
          if (contents && !contents.isDestroyed()) {
            void contents.loadURL(retryUrl).catch(() => undefined);
          }
        } else if (result.response === 1) {
          void showSetupWindow({ section: "network" });
        } else {
          // Never park a window that failed to load in the tray.
          win.destroy();
          if (process.platform !== "darwin" && BrowserWindow.getAllWindows().length === 0) {
            app.quit();
          }
        }
      },
      () => onSettled(),
    );
}

/**
 * Loads the server into a window and recovers from a failed load with one
 * dialog. Chromium reports most failures through `did-fail-load`; the rejected
 * `loadURL` promise is only a fallback, because it also rejects for aborted
 * redirects that must stay silent.
 */
function loadServerIntoWindow(
  win: BrowserWindow,
  contents: WebContents,
  config: ShellConfig,
  overrideUrl?: string,
): void {
  let showingLoadError = false;
  let handledByDidFailLoad = false;

  const bootstrapUrl = shouldUseBootstrapAuth({
    tunnel: config.tunnel,
    networkSnapshot: currentNetworkTransportSnapshot(),
    isSignedIn: bayclawAuthUnlocked,
  });
  activeBootstrapAuthUrl = bootstrapUrl;
  const preferredUrl =
    overrideUrl && isTrustedWebOrigin(overrideUrl, config.serverUrl)
      ? overrideUrl
      : config.serverUrl;
  const initialUrl = bootstrapUrl ?? preferredUrl;

  const shouldDeferToOfflineStar = (): boolean =>
    bayclawAuthUnlocked &&
    config.star?.enabled === true &&
    (currentNetworkTransportState() === "offline" || !net.isOnline());

  contents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // ERR_ABORTED routinely fires on redirects and rapid navigation.
      if (errorCode === -3) return;
      if (win.isDestroyed() || contents.isDestroyed() || showingLoadError) return;
      if (shouldDeferToOfflineStar()) {
        setActiveView("star");
        return;
      }
      handledByDidFailLoad = true;
      showingLoadError = true;
      showLoadFailure(
        win,
        config,
        validatedURL,
        errorDescription,
        () => {
          showingLoadError = false;
        },
        contents,
      );
    },
  );

  void contents.loadURL(initialUrl).catch((error: unknown) => {
    if (win.isDestroyed() || contents.isDestroyed() || handledByDidFailLoad || showingLoadError) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("ERR_ABORTED")) return;
    if (shouldDeferToOfflineStar()) {
      setActiveView("star");
      return;
    }
    showingLoadError = true;
    showLoadFailure(
      win,
      config,
      initialUrl,
      message,
      () => {
        showingLoadError = false;
      },
      contents,
    );
  });
}

function activeBayClawPageUrl(): string {
  return bayclawTabs?.getActiveTab()?.url ?? bayclawContents()?.getURL() ?? "";
}

async function copyBayClawShareLink(): Promise<{ ok: boolean }> {
  const config = currentConfig;
  const url = config && buildBayClawShareUrl(activeBayClawPageUrl(), config);
  if (!url) return { ok: false };
  try {
    await clipboard.writeText(url);
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

function openBayClawLinkInput(
  rawInput: unknown,
  options?: { newTab?: boolean },
): { ok: true } | { ok: false; error: string } {
  const config = currentConfig;
  if (!config || typeof rawInput !== "string") {
    return { ok: false, error: "仅支持打开当前 BayClaw 链接或站内路径" };
  }
  const result = resolveBayClawInputToPath(rawInput, config);
  if (!result.ok) return result;
  openProtocolNavigate(result.path, options);
  bayclawContents()?.focus();
  return { ok: true };
}

function getBayClawTabBarState(): BayClawTabBarState {
  const history = bayclawContents()?.navigationHistory;
  const navigation = {
    canGoBack: history?.canGoBack() ?? false,
    canGoForward: history?.canGoForward() ?? false,
  };
  const tabs = bayclawTabs?.toBarState(navigation) ?? {
    tabs: [],
    activeTabId: null,
    canReopenClosed: false,
    ...navigation,
  };
  const config = currentConfig;
  const activePath = config ? formatBayClawDisplayPath(activeBayClawPageUrl(), config) : "";
  return {
    ...tabs,
    activePath,
    canCopyShareLink: activePath !== "",
    theme: effectiveChromeTheme(),
    trafficLightInset: process.platform === "darwin" && !railVisible && mainWindow?.isFullScreen() !== true,
  };
}

function broadcastBayClawTabBarState(): void {
  if (!bayclawTabBarView || bayclawTabBarView.webContents.isDestroyed()) return;
  bayclawTabBarView.webContents.send(
    "bayclaw-tabs:state-changed",
    getBayClawTabBarState(),
  );
}

function ensureBayClawTabBarView(win: BrowserWindow): void {
  if (bayclawTabBarView && !bayclawTabBarView.webContents.isDestroyed()) return;
  bayclawTabBarView = new WebContentsView({
    webPreferences: secureWebPreferences("bayclaw-tab-bar.js"),
  });
  bayclawTabBarView.setBackgroundColor(getShellThemePalette(effectiveChromeTheme()).tabBarBg);
  win.contentView.addChildView(bayclawTabBarView);
  bayclawTabBarView.setVisible(false);
  bayclawTabBarView.webContents.on("will-navigate", (event) => event.preventDefault());
  bayclawTabBarView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  bayclawTabBarView.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    const { canCut, canCopy, canPaste, canSelectAll } = params.editFlags;
    Menu.buildFromTemplate([
      { role: "cut", enabled: canCut },
      { role: "copy", enabled: canCopy },
      { role: "paste", enabled: canPaste },
      {
        label: "Paste and Go",
        enabled: canPaste,
        click: () => {
          void clipboard.readText().then((text) => openBayClawLinkInput(text)).catch(() => undefined);
        },
      },
      { type: "separator" },
      { role: "selectAll", enabled: canSelectAll },
    ]).popup({ window: win });
  });
  bayclawTabBarView.webContents.on("did-finish-load", () => {
    broadcastBayClawTabBarState();
  });
  void writeBayClawTabBarPageFile(app.getPath("userData"))
    .then((pagePath) => bayclawTabBarView?.webContents.loadFile(pagePath))
    .catch(() => undefined);
}

function focusBayClawAddressBar(): void {
  if (!bayclawAuthUnlocked || activeBootstrapAuthUrl || !bayclawTabs?.getActiveTab()) return;
  if (activeView !== "bayclaw") setActiveView("bayclaw");
  else layoutViews();

  const contents = bayclawTabBarView?.webContents;
  if (!contents || contents.isDestroyed()) return;
  const focus = (): void => {
    if (contents.isDestroyed() || activeView !== "bayclaw" ||
        !bayclawAuthUnlocked || activeBootstrapAuthUrl) return;
    focusMainWindow();
    contents.focus();
    contents.send("bayclaw-tabs:focus-address-bar");
  };
  if (!contents.getURL() || contents.isLoadingMainFrame()) {
    contents.once("did-finish-load", focus);
  } else {
    focus();
  }
}

function reconcileBayClawUrlAuth(sourceContents: WebContents): void {
  const config = currentConfig;
  if (!config || sourceContents.isDestroyed()) return;
  const url = sourceContents.getURL();
  if (!url) return;
  if (isLoginUrl(url, config.serverUrl)) {
    if (sourceContents !== bayclawContents()) return;
    void readBayClawSessionCookies(config)
      .then((cookies) => {
        if (!hasBayClawAuthCookie(cookies)) updateBayClawAuthGate(false);
      })
      .catch(() => undefined);
    return;
  }
  if (isTrustedWebOrigin(url, config.serverUrl)) {
    void readBayClawSessionCookies(config)
      .then((cookies) => {
        if (hasBayClawAuthCookie(cookies)) updateBayClawAuthGate(true);
      })
      .catch(() => undefined);
    unifiedAuth?.scheduleSync();
  }
}

function createBayClawTabView(
  win: BrowserWindow,
  tab: TabRecord,
  config: ShellConfig,
  options?: { loadNow?: boolean; onFirstLoad?: () => void },
): WebContentsView {
  const view = new WebContentsView({
    webPreferences: secureWebPreferences("index.js", {
      partition: BAYCLAW_SESSION_PARTITION,
    }),
  });
  win.contentView.addChildView(view);
  view.setVisible(false);
  attachNavigationGuards(win, view.webContents);
  configureContentWindow(win, view.webContents, { allowOpenInNewTab: true });

  const fgHandle = installViewForegroundEvents(
    win,
    view.webContents,
    () => activeView === "bayclaw" && bayclawTabs?.getActiveTab()?.id === tab.id,
    WINDOW_FOREGROUND_CHANNEL,
  );
  bayclawTabForegrounds.set(tab.id, fgHandle);
  bayclawTabViews.set(tab.id, view);

  const webContents = view.webContents;
  webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument && bayclawTabThemes.delete(webContents)) {
      applyChromeThemeToViews();
    }
  });
  webContents.on("did-start-loading", () => {
    if (bayclawTabs?.updateTabLoading(tab.id, true)) {
      broadcastBayClawTabBarState();
    }
  });
  webContents.on("did-stop-loading", () => {
    if (bayclawTabs?.updateTabLoading(tab.id, false)) {
      broadcastBayClawTabBarState();
    }
  });
  webContents.on("did-finish-load", () => {
    if (webContents.isDestroyed()) return;
    const loadedUrl = webContents.getURL();
    const loadedTitle = webContents.getTitle();
    let changed = false;
    if (loadedUrl && bayclawTabs?.updateTabUrl(tab.id, loadedUrl)) changed = true;
    if (loadedTitle && bayclawTabs?.updateTabTitle(tab.id, loadedTitle)) changed = true;
    reconcileBayClawUrlAuth(webContents);
    broadcastBayClawTabBarState();
    if (changed) schedulePersistBayClawTabs();
  });
  webContents.on("did-navigate", (_event, url) => {
    const changed = bayclawTabs?.updateTabUrl(tab.id, url) ?? false;
    reconcileBayClawUrlAuth(webContents);
    broadcastBayClawTabBarState();
    if (changed) schedulePersistBayClawTabs();
  });
  webContents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    if (!isMainFrame) return;
    const changed = bayclawTabs?.updateTabUrl(tab.id, url) ?? false;
    reconcileBayClawUrlAuth(webContents);
    broadcastBayClawTabBarState();
    if (changed) schedulePersistBayClawTabs();
  });
  webContents.on("page-title-updated", (_event, title) => {
    if (bayclawTabs?.updateTabTitle(tab.id, title)) {
      broadcastBayClawTabBarState();
      schedulePersistBayClawTabs();
    }
  });
  webContents.on("destroyed", () => {
    if (bayclawTabViews.get(tab.id) === view) {
      bayclawTabViews.delete(tab.id);
    }
    if (bayclawTabForegrounds.get(tab.id) === fgHandle) {
      fgHandle.dispose();
      bayclawTabForegrounds.delete(tab.id);
    }
    inboxOpenReadyContents.delete(webContents);
    navigatePathReadyContents.delete(webContents);
    clearUnreadBadgeFor(webContents);
  });

  if (options?.onFirstLoad) {
    webContents.once("did-finish-load", options.onFirstLoad);
  }
  if (options?.loadNow !== false) {
    loadServerIntoWindow(win, webContents, config, tab.url);
  }
  return view;
}

function destroyBayClawTabView(
  tabId: string,
  options?: { hibernate?: boolean },
): void {
  const fg = bayclawTabForegrounds.get(tabId);
  if (fg) {
    fg.dispose();
    bayclawTabForegrounds.delete(tabId);
  }
  const view = bayclawTabViews.get(tabId);
  if (view) {
    bayclawTabViews.delete(tabId);
    const contents = view.webContents;
    inboxOpenReadyContents.delete(contents);
    navigatePathReadyContents.delete(contents);
    clearUnreadBadgeFor(contents);
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.contentView.removeChildView(view);
      } catch {
        // View may already be detached.
      }
    }
    if (!contents.isDestroyed()) {
      try {
        (contents as unknown as { close?: () => void }).close?.();
      } catch {
        // Best-effort cleanup of hibernated/closed tab webContents.
      }
    }
  }
  if (options?.hibernate) {
    bayclawTabs?.markTabHibernated(tabId);
  }
}

function evictLiveBayClawTabs(evictedIds: readonly string[]): void {
  for (const id of evictedIds) {
    destroyBayClawTabView(id, { hibernate: true });
  }
}

function ensureActiveBayClawTabMounted(): void {
  const tab = bayclawTabs?.getActiveTab();
  if (!tab || !mainWindow || mainWindow.isDestroyed() || !currentConfig) return;
  const existing = bayclawTabViews.get(tab.id);
  if (!existing || existing.webContents.isDestroyed()) {
    if (existing) bayclawTabViews.delete(tab.id);
    createBayClawTabView(mainWindow, tab, currentConfig, { loadNow: true });
  }
  notifyAllBayClawTabForegrounds();
  layoutViews();
  if (activeView === "bayclaw" && windowForeground(mainWindow)) {
    bayclawContents()?.focus();
  }
  broadcastBayClawTabBarState();
  applyUnreadBadge();
  broadcastBadgeSummary();
}

function openBayClawTab(
  targetUrlOrPath: string,
  options?: OpenTabOptions,
): void {
  const config = currentConfig;
  const win = mainWindow;
  if (!config || !win || win.isDestroyed() || !bayclawTabs) return;

  const resolvedUrl = targetUrlOrPath.startsWith("/")
    ? resolveProtocolNavigationTarget(config.serverUrl, targetUrlOrPath)
    : targetUrlOrPath;
  if (!resolvedUrl || !isTrustedWebOrigin(resolvedUrl, config.serverUrl)) return;

  const result = bayclawTabs.openTab(resolvedUrl, { ...options, live: true });
  evictLiveBayClawTabs(result.evictedLiveTabIds);

  const existingView = bayclawTabViews.get(result.tab.id);
  if (result.created || !existingView || existingView.webContents.isDestroyed()) {
    if (existingView && existingView.webContents.isDestroyed()) {
      bayclawTabViews.delete(result.tab.id);
    }
    createBayClawTabView(win, result.tab, config, { loadNow: true });
  } else if (existingView.webContents.getURL() !== result.tab.url) {
    void existingView.webContents.loadURL(result.tab.url).catch(() => undefined);
  }

  if (options?.activate !== false) {
    if (activeView !== "bayclaw") {
      setActiveView("bayclaw");
    }
    ensureActiveBayClawTabMounted();
  } else {
    layoutViews();
    broadcastBayClawTabBarState();
  }
  schedulePersistBayClawTabs();
}

function newBayClawTab(): void {
  const config = currentConfig;
  if (!config || !bayclawTabs || !bayclawAuthUnlocked) return;
  const workspaceSlug = bayclawTabs.getActiveTab()?.workspaceSlug;
  const base = config.serverUrl.replace(/\/+$/, "");
  const defaultUrl = workspaceSlug
    ? `${base}/${encodeURIComponent(workspaceSlug)}`
    : config.serverUrl;
  openBayClawTab(defaultUrl, { activate: true });
}

function activateBayClawTab(tabId: string): void {
  if (!bayclawTabs) return;
  const result = bayclawTabs.activateTab(tabId);
  if (!result) return;
  evictLiveBayClawTabs(result.evictedLiveTabIds);
  if (activeView !== "bayclaw") {
    setActiveView("bayclaw");
  }
  ensureActiveBayClawTabMounted();
  schedulePersistBayClawTabs();
}

function closeBayClawTab(tabId: string): void {
  if (!bayclawTabs) return;
  const result = bayclawTabs.closeTab(tabId);
  if (!result) return;
  destroyBayClawTabView(tabId);
  evictLiveBayClawTabs(result.evictedLiveTabIds);
  ensureActiveBayClawTabMounted();
  schedulePersistBayClawTabs();
}

function closeBayClawTabOrHideWindow(): void {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed() && focused !== mainWindow) {
    focused.close();
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (
    activeView !== "bayclaw" ||
    !bayclawAuthUnlocked ||
    !bayclawTabs ||
    bayclawTabs.getTabs().length <= 1
  ) {
    mainWindow.close();
    return;
  }
  const activeTab = bayclawTabs.getActiveTab();
  if (!activeTab) {
    mainWindow.close();
    return;
  }
  if (activeTab.pinned) {
    // Pinned tabs stay open and do not hide the window on Cmd/Ctrl+W.
    return;
  }
  closeBayClawTab(activeTab.id);
}

function reopenClosedBayClawTab(): void {
  if (!bayclawTabs || !bayclawAuthUnlocked) return;
  const result = bayclawTabs.reopenClosedTab();
  if (!result) return;
  evictLiveBayClawTabs(result.evictedLiveTabIds);
  if (activeView !== "bayclaw") {
    setActiveView("bayclaw");
  }
  ensureActiveBayClawTabMounted();
  schedulePersistBayClawTabs();
}

function stepBayClawTab(delta: 1 | -1): void {
  if (!bayclawTabs || !bayclawAuthUnlocked || activeView !== "bayclaw") return;
  const result = bayclawTabs.stepTab(delta);
  if (!result) return;
  evictLiveBayClawTabs(result.evictedLiveTabIds);
  ensureActiveBayClawTabMounted();
  schedulePersistBayClawTabs();
}

function showBayClawTabContextMenu(tabId: string): void {
  const win = mainWindow;
  if (!win || win.isDestroyed() || !bayclawTabs) return;
  const tab = bayclawTabs.getTab(tabId);
  if (!tab) return;

  const tabs = bayclawTabs.getTabs();
  const tabIndex = tabs.findIndex((item) => item.id === tabId);
  const canClose = !tab.pinned && tabs.length > 1;
  const canCloseOthers = tabs.some((item) => item.id !== tabId && !item.pinned);
  const canCloseRight =
    tabIndex >= 0 && tabs.slice(tabIndex + 1).some((item) => !item.pinned);
  const canReopenClosed = getBayClawTabBarState().canReopenClosed;
  const config = currentConfig;
  const shareUrl = config && buildBayClawShareUrl(tab.url, config);
  const protocolUrl = config && buildBayClawProtocolNavigateUrl(tab.url, config);

  const menu = Menu.buildFromTemplate([
    {
      label: "Reload Tab",
      click: () => {
        const view = bayclawTabViews.get(tabId);
        if (view && !view.webContents.isDestroyed()) {
          view.webContents.reload();
        } else {
          activateBayClawTab(tabId);
        }
      },
    },
    {
      label: "Duplicate Tab",
      click: () => {
        if (!bayclawTabs) return;
        const dup = bayclawTabs.duplicateTab(tabId);
        if (!dup) return;
        evictLiveBayClawTabs(dup.evictedLiveTabIds);
        ensureActiveBayClawTabMounted();
        schedulePersistBayClawTabs();
      },
    },
    {
      label: tab.pinned ? "Unpin Tab" : "Pin Tab",
      click: () => {
        if (!bayclawTabs) return;
        bayclawTabs.togglePinTab(tabId);
        broadcastBayClawTabBarState();
        schedulePersistBayClawTabs();
      },
    },
    {
      label: "Copy Tab URL",
      click: () => {
        void clipboard.writeText(tab.url).catch(() => undefined);
      },
    },
    {
      label: "Copy Share Link",
      enabled: !!shareUrl,
      click: () => {
        if (shareUrl) void clipboard.writeText(shareUrl).catch(() => undefined);
      },
    },
    {
      label: "Copy Protocol Link",
      enabled: !!protocolUrl,
      click: () => {
        if (protocolUrl) void clipboard.writeText(protocolUrl).catch(() => undefined);
      },
    },
    { type: "separator" },
    {
      label: "Close Tab",
      enabled: canClose,
      click: () => closeBayClawTab(tabId),
    },
    {
      label: "Close Other Tabs",
      enabled: canCloseOthers,
      click: () => {
        if (!bayclawTabs) return;
        const res = bayclawTabs.closeOtherTabs(tabId);
        for (const closedId of res.closedIds) {
          destroyBayClawTabView(closedId);
        }
        ensureActiveBayClawTabMounted();
        schedulePersistBayClawTabs();
      },
    },
    {
      label: "Close Tabs to the Right",
      enabled: canCloseRight,
      click: () => {
        if (!bayclawTabs) return;
        const res = bayclawTabs.closeTabsToRight(tabId);
        for (const closedId of res.closedIds) {
          destroyBayClawTabView(closedId);
        }
        ensureActiveBayClawTabMounted();
        schedulePersistBayClawTabs();
      },
    },
    { type: "separator" },
    {
      label: "Reopen Closed Tab",
      enabled: canReopenClosed,
      click: () => reopenClosedBayClawTab(),
    },
  ]);
  menu.popup({ window: win });
}

function layoutViews(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  applyChromeThemeToViews();
  const [width, height] = win.getContentSize();
  const terminals = herdrBridge?.getTerminals() ?? [];
  const nowMs = Date.now();
  pruneRecentCompleted(nowMs);
  const starNativeUiActive = isStarNativeUiActive();
  const showBayClawTabBar =
    bayclawAuthUnlocked &&
    activeView === "bayclaw" &&
    !activeBootstrapAuthUrl &&
    (bayclawTabs?.getTabs().length ?? 0) > 0;
  const showActivityBar = shouldShowActivityBar({
    bayclawAuthUnlocked,
    railVisible,
    activeView,
    terminals,
    recentCompletedAddresses: recentCompletedMap,
    nowMs,
    drawerOpen,
    dismissedKey: activityBarDismissedKey,
    starNativeUiActive,
  });
  const showDrawer =
    bayclawAuthUnlocked &&
    railVisible &&
    !(starNativeUiActive && activeView === "star") &&
    drawerOpen;

  if (showBayClawTabBar) ensureBayClawTabBarView(win);
  if (showActivityBar) ensureActivityBarView(win);
  if (showDrawer) ensureDrawerView(win);

  const bounds = computeViewBounds(
    { width, height },
    railVisible && railView !== null,
    { showBayClawTabBar, showActivityBar, showDrawer },
  );
  if (railView) {
    if (bounds.rail) {
      railView.setBounds(bounds.rail);
      railView.setVisible(true);
    } else {
      railView.setVisible(false);
    }
  }
  if (bayclawTabBarView && !bayclawTabBarView.webContents.isDestroyed()) {
    if (bounds.tabBar) {
      bayclawTabBarView.setBounds(bounds.tabBar);
      bayclawTabBarView.setVisible(true);
    } else {
      bayclawTabBarView.setVisible(false);
    }
  }

  const activeTabId = bayclawTabs?.getActiveTab()?.id ?? null;
  for (const [tabId, view] of bayclawTabViews.entries()) {
    if (view.webContents.isDestroyed()) continue;
    view.setBounds(bounds.content);
    view.setVisible(activeView === "bayclaw" && tabId === activeTabId);
  }
  // The Star destination shows the live loopback page only while the runtime is
  // running; every other state shows the local `file://` status screen. The two
  // views never share a preload, so a remote page cannot reach status actions.
  const starDestination = activeView === "star";
  const showLiveStar =
    starDestination &&
    starStatus.state === "running" &&
    starStatus.entryUrl !== null;
  if (starView && !starView.webContents.isDestroyed()) {
    starView.setBounds(bounds.content);
    starView.setVisible(starDestination && showLiveStar);
  }
  if (starStatusView && !starStatusView.webContents.isDestroyed()) {
    starStatusView.setBounds(bounds.content);
    starStatusView.setVisible(starDestination && !showLiveStar);
  }

  if (activityBarView && !activityBarView.webContents.isDestroyed()) {
    if (bounds.activityBar) {
      activityBarView.setBounds(bounds.activityBar);
      activityBarView.setVisible(true);
    } else {
      activityBarView.setVisible(false);
    }
  }
  if (drawerView && !drawerView.webContents.isDestroyed()) {
    if (bounds.drawer) {
      drawerView.setBounds(bounds.drawer);
      drawerView.setVisible(true);
    } else {
      drawerView.setVisible(false);
    }
  }
}

function ensureActivityBarView(win: BrowserWindow): void {
  if (activityBarView && !activityBarView.webContents.isDestroyed()) return;
  activityBarView = new WebContentsView({
    webPreferences: secureWebPreferences("activity-bar.js"),
  });
  activityBarView.setBackgroundColor(getShellThemePalette(effectiveChromeTheme()).windowBg);
  win.contentView.addChildView(activityBarView);
  activityBarView.setVisible(false);
  activityBarView.webContents.on("will-navigate", (event) => event.preventDefault());
  activityBarView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  activityBarView.webContents.once("did-finish-load", () => {
    pushActivityBarSnapshot();
  });
  void writeActivityBarPageFile(app.getPath("userData"))
    .then((pagePath) => activityBarView?.webContents.loadFile(pagePath))
    .catch(() => undefined);
}

function ensureDrawerView(win: BrowserWindow): void {
  if (drawerView && !drawerView.webContents.isDestroyed()) return;
  drawerView = new WebContentsView({
    webPreferences: secureWebPreferences("drawer.js"),
  });
  drawerView.setBackgroundColor(getShellThemePalette(effectiveChromeTheme()).windowBg);
  win.contentView.addChildView(drawerView);
  drawerView.setVisible(false);
  drawerView.webContents.on("will-navigate", (event) => event.preventDefault());
  drawerView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  drawerView.webContents.once("did-finish-load", () => {
    pushDrawerSnapshot();
    if (drawerAddress) {
      drawerView?.webContents.send("drawer:select-task", drawerAddress);
    }
  });
  void writeDrawerPageFile(app.getPath("userData"))
    .then((pagePath) => drawerView?.webContents.loadFile(pagePath))
    .catch(() => undefined);
}

function resolveTerminalAddress(addressOrRunId?: string): string | null {
  const cards = buildStarLocalAgentCards();
  if (typeof addressOrRunId === "string" && addressOrRunId.trim()) {
    const matched = matchCardTerminal(addressOrRunId.trim(), cards);
    return matched ? matched.address : addressOrRunId.trim();
  }
  const primary = buildActivityBarSnapshot().primaryTask;
  if (primary) return primary.address;
  return cards[0]?.address ?? null;
}

function openDrawerForTask(addressOrRunId?: string): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (!bayclawAuthUnlocked || !railVisible) return;
  const resolved = resolveTerminalAddress(addressOrRunId);
  activityBarDismissedKey = null;

  if (isStarNativeUiActive() && starView && !starView.webContents.isDestroyed()) {
    drawerOpen = false;
    if (resolved) drawerAddress = resolved;
    if (activeView !== "star") {
      setActiveView("star");
    } else {
      layoutViews();
    }
    pushAllExecutionViews();
    starView.webContents.send("star:local-agents-open-drawer", resolved ?? "");
    return;
  }

  drawerOpen = true;
  if (resolved) drawerAddress = resolved;
  ensureDrawerView(win);
  layoutViews();
  pushAllExecutionViews();
  if (drawerAddress && drawerView && !drawerView.webContents.isDestroyed()) {
    drawerView.webContents.send("drawer:select-task", drawerAddress);
  }
}

function toggleDrawer(address?: string): void {
  const resolved = typeof address === "string" && address.trim()
    ? resolveTerminalAddress(address)
    : null;
  if (drawerOpen && (!resolved || resolved === drawerAddress)) {
    drawerOpen = false;
    layoutViews();
    pushAllExecutionViews();
    return;
  }
  openDrawerForTask(resolved ?? undefined);
}

function openStarLocalAgentsForTask(address?: string): void {
  const resolved = resolveTerminalAddress(address);
  drawerOpen = false;
  if (!starEnabled()) {
    layoutViews();
    pushDrawerSnapshot();
    return;
  }
  if (resolved) drawerAddress = resolved;
  setActiveView("star");
  if (activeView !== "star") return;
  pendingStarLocalAgentsPage = { address: resolved ?? undefined };
  flushStarLocalAgentsPage();
  pushAllExecutionViews();
}

function flushStarLocalAgentsPage(): void {
  if (
    !pendingStarLocalAgentsPage ||
    !starPageLoaded ||
    starStatus.state !== "running" ||
    !bayclawAuthUnlocked ||
    !starView ||
    starView.webContents.isDestroyed()
  ) return;
  const { address } = pendingStarLocalAgentsPage;
  pendingStarLocalAgentsPage = null;
  starView.webContents.send("star:local-agents-open-page", address);
}

function ensureStarStatusView(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  if (starStatusView && !starStatusView.webContents.isDestroyed()) return;
  starStatusView = new WebContentsView({
    webPreferences: secureWebPreferences("star-status.js"),
  });
  starStatusView.setBackgroundColor(getShellThemePalette(effectiveChromeTheme()).contentBg);
  win.contentView.addChildView(starStatusView);
  starStatusView.setVisible(false);
  starStatusView.webContents.on("will-navigate", (event) => event.preventDefault());
  starStatusView.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  starStatusView.webContents.once("did-finish-load", () => {
    if (starStatusView) syncLocalPageTheme(starStatusView.webContents);
    void broadcastStarStatus();
  });
  void writeStarStatusPageFile(app.getPath("userData"))
    .then((pagePath) => starStatusView?.webContents.loadFile(pagePath))
    .catch(() => undefined);
}

function ensureRailView(win: BrowserWindow): void {
  if (railView && !railView.webContents.isDestroyed()) return;
  railView = new WebContentsView({
    webPreferences: secureWebPreferences("rail.js"),
  });
  railView.setBackgroundColor(getShellThemePalette(effectiveChromeTheme()).railBg);
  win.contentView.addChildView(railView);
  railView.setVisible(false);
  void writeRailPageFile(app.getPath("userData"))
    .then((pagePath) => railView?.webContents.loadFile(pagePath))
    .then(() => broadcastBadgeSummary())
    .catch(() => undefined);
}

function collapseBayClawTabsForSignOut(win: BrowserWindow, config: ShellConfig): void {
  clearPersistedBayClawTabsFile();
  if (!bayclawTabs) return;
  const loginUrl = `${config.serverUrl.replace(/\/+$/, "")}/login`;
  const { keptTab, removedTabIds } = bayclawTabs.resetToSingleTab(loginUrl);
  for (const removedId of removedTabIds) {
    destroyBayClawTabView(removedId);
  }
  const existing = bayclawTabViews.get(keptTab.id);
  if (!existing || existing.webContents.isDestroyed()) {
    if (existing) bayclawTabViews.delete(keptTab.id);
    createBayClawTabView(win, keptTab, config, { loadNow: false });
  }
}

/**
 * Enforces a single login door: while BayClaw is signed out, Star and the
 * navigation rail remain hidden regardless of Star mode (local/attached/remote)
 * so users never see two competing login screens. Signing into BayClaw unlocks
 * the rail, starts Star/Herdr if needed, and enters the configured landing view.
 */
function updateBayClawAuthGate(unlocked: boolean): void {
  const config = currentConfig;
  const win = mainWindow;
  if (!config || !win || win.isDestroyed() || bayclawAuthUnlocked === unlocked) return;
  bayclawAuthUnlocked = unlocked;
  if (unlocked) refreshFloatingStarEntry();
  else invalidateStarEntry();
  if (!shouldGateDesktopOnBayClawLogin(config)) {
    if (!unlocked) {
      collapseBayClawTabsForSignOut(win, config);
    }
    layoutViews();
    notifyAllBayClawTabForegrounds();
    broadcastBayClawTabBarState();
    if (unlocked) schedulePersistBayClawTabs();
    return;
  }
  if (unlocked) {
    railVisible = shouldShowRail(config, true, true);
    if (railVisible) {
      ensureRailView(win);
    }
    if (config.star?.enabled === true) {
      if (starView && !starView.webContents.isDestroyed() && !starInstallInProgress &&
          (starStatus.state === "starting" || starStatus.state === "stopping")) {
        void startStar(config);
      } else {
        createStarView(win, config);
      }
    }
    if (!starServicesStarted) {
      starServicesStarted = true;
      void startLocalAgents(config);
    }
    const pendingPath = pendingPostAuthNavigatePath;
    pendingPostAuthNavigatePath = null;
    if (pendingPath) {
      openProtocolNavigate(pendingPath);
    } else {
      const landing = resolveInitialView(config, null, true);
      setActiveView(landing);
    }
    broadcastBayClawTabBarState();
    schedulePersistBayClawTabs();
    return;
  }

  collapseBayClawTabsForSignOut(win, config);
  railVisible = false;
  drawerOpen = false;
  drawerAddress = null;
  pendingStarLocalAgentsPage = null;
  activeView = "bayclaw";
  layoutViews();
  notifyAllBayClawTabForegrounds();
  starWindowAttention?.notify();
  broadcastBayClawTabBarState();
  broadcastBadgeSummary();
  refreshTray();
}

function hasBayClawAuthCookie(
  cookies: ReadonlyArray<{ name: string; value: string }>,
): boolean {
  return cookies.some(
    (cookie) => cookie.name === "multica_auth" && cookie.value.trim().length > 0,
  );
}

async function probeInitialBayClawAuth(config: ShellConfig): Promise<boolean> {
  await migrateLegacyDefaultSessionCookies(config);
  if (!shouldGateDesktopOnBayClawLogin(config)) return true;
  let hasCookie = false;
  try {
    const cookies = await readBayClawSessionCookies(config);
    hasCookie = hasBayClawAuthCookie(cookies);
  } catch {
    hasCookie = false;
  }
  if (hasCookie) return true;

  const cachedState = await readUnifiedAuthState(app.getPath("userData")).catch(
    () => null,
  );
  const effectiveNetworkState: NetworkTransportState =
    currentNetworkTransportState() === "offline" || !net.isOnline()
      ? "offline"
      : currentNetworkTransportState();
  return shouldAllowOfflineStarAccess({
    config,
    hasAuthCookie: false,
    networkState: effectiveNetworkState,
    cachedAuth: cachedState
      ? {
          serverUrl: cachedState.serverUrl,
          hasUser: cachedState.user !== null,
          tokenExpiresAt: cachedState.tokenExpiresAt,
        }
      : null,
  });
}

function setActiveView(viewId: DesktopViewId): void {
  const config = currentConfig;
  if (!config || !mainWindow || mainWindow.isDestroyed()) return;

  let target = viewId;
  if (shouldGateDesktopOnBayClawLogin(config) && !bayclawAuthUnlocked) {
    target = "bayclaw";
  }
  if (target === "star" && config.star?.enabled !== true) target = "bayclaw";
  if (target === "star") {
    ensureStarStatusView();
    createStarView(mainWindow, config);
  }
  if (target === "bayclaw" && bayclawTabs) {
    const activeTab = bayclawTabs.getActiveTab();
    if (activeTab) {
      const existing = bayclawTabViews.get(activeTab.id);
      if (!existing || existing.webContents.isDestroyed()) {
        if (existing) bayclawTabViews.delete(activeTab.id);
        createBayClawTabView(mainWindow, activeTab, config, { loadNow: true });
      }
    }
  }

  activeView = target;
  lastDesktopView = target;
  if (target === "star" && windowForeground(mainWindow) && starUnreadCount > 0) {
    starUnreadCount = 0;
    applyUnreadBadge();
  }
  layoutViews();
  notifyAllBayClawTabForegrounds();
  starWindowAttention?.notify();
  broadcastBayClawTabBarState();
  broadcastBadgeSummary();
  refreshTray();
  if (target === "star") void broadcastStarStatus();
}

function handleStarAppNavigation(
  targetUrl: string,
  { focusLocalRun = false } = {},
): "allow" | "handled" | "external" | "block" {
  const localRunId = extractLocalAgentRunIdFromUrl(targetUrl);
  if (localRunId) {
    if (focusLocalRun) focusMainWindow();
    openDrawerForTask(localRunId);
    return "handled";
  }
  const config = currentConfig;
  const supervisorOptions = {
    ...(starSupervisor?.getNavigationOptions() ?? {
      starOrigins: [],
      bayclawServerUrl: config?.serverUrl ?? "",
    }),
    bayclawAliasOrigins: bayclawAliasOrigins(config?.tunnel),
  };
  const decision = decideStarNavigation(targetUrl, supervisorOptions);
  if (decision === "allow") return decision;
  const path = decision === "switch-to-bayclaw"
    ? bayclawNavigationPath(targetUrl)
    : config && resolveBayClawHandoffPath(targetUrl, config);
  if (path) {
    openProtocolNavigate(path);
    return "handled";
  }
  return decision === "external" ? "external" : "block";
}

function handleStarNavigation(targetUrl: string): boolean {
  const decision = handleStarAppNavigation(targetUrl);
  if (decision === "external") void openExternalSafely(targetUrl);
  return decision === "allow";
}

function publishStarRuntimeStatus(
  status: StarRuntimeStatus,
  startup?: StarStartupHandshake,
): void {
  updateStarRuntimeStatus(status);
  void unifiedAuth?.onStarRuntimeChanged(status, startup).catch(() => undefined);
  broadcastBadgeSummary();
  refreshTray();
  layoutViews();
  void broadcastStarStatus();
}

function reconcileStarMulticaIntegration(options: { accountSwitched: boolean }): void {
  const active = currentConfig;
  if (isQuitting || !active || active.star?.enabled !== true || !starSupervisor) return;
  const action = decideStarMulticaIntegrationRestart({
    starMode: starStatus.mode,
    starState: starStatus.state,
    launchedIntegrationSha256: starSupervisor.getLaunchedMulticaIntegrationSha256(),
    expectedIntegrationSha256: unifiedAuth?.getExpectedMulticaIntegrationSha256() ?? null,
    accountSwitched: options.accountSwitched,
  });
  if (action === "immediate") {
    void restartStar().catch(() => undefined);
  } else if (action === "deferred") {
    void deferredStarConfigRestart.schedule(active).catch(() => undefined);
  }
}

async function startStar(config: ShellConfig): Promise<number | undefined> {
  if (isQuitting || config.star?.enabled !== true || !starView) return;
  deferredStarConfigRestart.cancel();
  deferredStarRestart.cancel();
  invalidateStarEntry();
  const mode = config.star.mode ?? "local";
  publishStarRuntimeStatus({ ...starStatus, mode, state: "starting", entryUrl: null, error: undefined });
  const generation = starEntryGeneration;

  const recoverStartupError = async (status: StarRuntimeStatus): Promise<number | undefined> => {
    if (generation !== starEntryGeneration || isQuitting) return;
    if (mode === "local" && !starInstallInProgress && starAutoRetryCount < 1) {
      starAutoRetryCount += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      if (generation === starEntryGeneration && !isQuitting) return startStar(config);
      return;
    }
    if (activeView === "star") ensureStarStatusView();
    publishStarRuntimeStatus(status);
    notifyStarError();
    return generation;
  };

  if (!starSupervisor) {
    starSupervisor = new StarSupervisor({
      bayclawProxyFile: resolveNetdProxyEndpointPath(app.getPath("userData")),
      beforeStartManagedRuntime: async (dataDir, runtime) => {
        await prepareOpenClawUpgrade(dataDir, runtime.currentDir);
        await unifiedAuth?.ensureIntegrationBeforeStarStart().catch(() => undefined);
        await ensureLocalAiProxyStarted();
        await managedCapabilities?.syncOpenClawBeforeStarStart().catch(() => undefined);
        if (currentConfig) {
          await syncStarMemoryBeforeStarStart(currentConfig).catch(() => {
            console.warn("[desktop-shell] Could not configure Star Memory before startup.");
          });
        }
        try {
          const permissions = await systemPermissions.checkComputerControlPermissions();
          if (permissions.supported) {
            await syncStarComputerControlConfig({ dataDir, permissionsReady: permissions.ready });
          }
        } catch {
          console.warn("[desktop-shell] Could not configure Star Computer Control before startup.");
        }
      },
    });
  }
  try {
    const status = await starSupervisor.start(config.star, config);
    if (generation !== starEntryGeneration || isQuitting) return;

    if (mode === "attached" && !config.star.instanceDir && !starAutoHealAttachedAttempted && status.state !== "running") {
      const runtime = await resolveManagedStarRuntime(starRuntimeRoot()).catch(() => null);
      if (generation !== starEntryGeneration || isQuitting) return;
      if (runtime && currentConfig === config && !starInstallInProgress) {
        starAutoHealAttachedAttempted = true;
        const localConfig = await switchStarConfigToLocal();
        if (generation !== starEntryGeneration || isQuitting) return;
        console.log("[desktop-shell] Auto-switched Star from inactive attached mode to installed managed runtime.");
        return await startStar(localConfig);
      }
    }

    if (mode === "local" && status.state === "not_installed" && !starAutoInstallAttempted && !starInstallInProgress) {
      starAutoInstallAttempted = true;
      void installStarRuntimeFromStatus();
      return;
    }
    if (status.state === "error") {
      return await recoverStartupError(status);
    }
    if (!status.entryUrl) {
      publishStarRuntimeStatus(status);
      return generation;
    }
    if (!starView || starView.webContents.isDestroyed()) return;
    let entryUrl = status.entryUrl;
    let starUiUrl: string | undefined;
    let cookiesApplied = false;
    let startupHandshake: StarStartupHandshake | undefined;
    lastNativeConsoleUrl = status.mode !== "remote" ? status.entryUrl : null;
    const authSnapshot = unifiedAuth?.getSnapshot();
    const ownerIdentity: StarOwnerIdentity | undefined =
      authSnapshot?.status === "signed_in" && authSnapshot.user
        ? {
            userId: authSnapshot.user.id,
            email: authSnapshot.user.email,
            displayName: authSnapshot.user.name,
          }
        : undefined;
    const token = starSupervisor.getHostAuthToken();
    if (token && status.mode === "local" && status.workbenchPort !== null) {
      const workbenchOrigin = `http://127.0.0.1:${status.workbenchPort}`;
      const handshake = await requestHostHandshake(
        workbenchOrigin,
        token,
        undefined,
        undefined,
        ownerIdentity,
      );
      if (generation !== starEntryGeneration) return;
      if (handshake.ok) {
        cookiesApplied = await applyStarHandshakeCookies(handshake.setCookies, workbenchOrigin);
        if (generation !== starEntryGeneration) return;
        lastNativeConsoleUrl = handshake.browserUrl;
        starUiUrl = handshake.starUiUrl;
        entryUrl = starUiUrl ?? handshake.browserUrl;
      }
      if (ownerIdentity) {
        startupHandshake = {
          userId: ownerIdentity.userId,
          result: starOwnerIdentityResult(handshake, cookiesApplied),
        };
      }
    }
    try {
      await starView.webContents.loadURL(entryUrl);
    } catch {
      if (generation !== starEntryGeneration) return;
      return await recoverStartupError({
        ...status,
        state: "error",
        entryUrl: null,
        error: "无法加载星舵页面",
      });
    }
    if (generation !== starEntryGeneration || isQuitting) return;
    if (status.state === "running") starAutoRetryCount = 0;
    publishStarRuntimeStatus(status, startupHandshake);
    setStarEntry(starUiUrl, cookiesApplied);
    if (status.state === "running" && status.mode === "local") {
      reconcileStarMulticaIntegration({ accountSwitched: false });
    }
    flushStarLocalAgentsPage();
    return generation;
  } catch (error) {
    if (generation !== starEntryGeneration) return;
    const failed: StarRuntimeStatus = {
      ...starStatus,
      state: "error",
      error: error instanceof Error ? error.message : String(error),
    };
    return recoverStartupError(failed);
  }
}

function createStarView(win: BrowserWindow, config: ShellConfig): void {
  if (starView && !starView.webContents.isDestroyed()) return;
  starPageLoaded = false;
  delete reportedThemeByView.star;
  ensureStarStatusView();
  starView = new WebContentsView({
    webPreferences: secureWebPreferences("star.js", {
      partition: "persist:star",
    }),
  });
  win.contentView.addChildView(starView);
  starView.setVisible(false);
  const contents = starView.webContents;
  installContextMenu(win, {
    webContents: contents,
    getServerUrl: resolveStarUiEntryUrl,
    isInspectEnabled: isDevToolsAllowed,
  });
  const attention = installStarWindowAttentionEvents(win, contents, () => activeView === "star");
  starWindowAttention = attention;
  const disposeAttention = (): void => {
    attention.dispose();
    win.removeListener("closed", disposeAttention);
    contents.removeListener("destroyed", disposeAttention);
    if (starWindowAttention === attention) starWindowAttention = null;
  };
  win.once("closed", disposeAttention);
  contents.once("destroyed", disposeAttention);

  installSessionPermissionHandlers(starView.webContents.session, () => {
    const origins = starSupervisor?.getNavigationOptions().starOrigins ?? [];
    return origins[0] ?? null;
  }, {
    allowAudioCapture: true,
    allowWebContents: (requester) => requester === starView?.webContents || starFloating.isChatWebContents(requester),
  });

  starView.webContents.on("will-navigate", (event, targetUrl) => {
    if (!handleStarNavigation(targetUrl)) event.preventDefault();
  });
  starView.webContents.setWindowOpenHandler(({ url }) => {
    handleStarNavigation(url);
    return { action: "deny" };
  });
  starView.webContents.on("will-attach-webview", (event) => event.preventDefault());
  starView.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      starPageLoaded = false;
      delete reportedThemeByView.star;
      applyChromeThemeToViews();
      void herdrPtyClient?.detachAllForOwner("star");
    }
  });
  starView.webContents.on("destroyed", () => {
    void herdrPtyClient?.detachAllForOwner("star");
  });
  starView.webContents.on("did-finish-load", () => {
    if (!starView || starView.webContents.isDestroyed()) return;
    starPageLoaded = isTrustedStarOrigin(
      starView.webContents.getURL(),
      starSupervisor?.getNavigationOptions().starOrigins ?? [],
    );
    flushStarLocalAgentsPage();
    void starView.webContents
      .executeJavaScript(renderStarChatCardBootstrapScript())
      .then(() => {
        pushStarLocalAgentCards();
        pushStarLocalAgentsSnapshot();
      })
      .catch(() => undefined);
    void starView.webContents
      .executeJavaScript(renderStarReplyObserverScript())
      .catch(() => undefined);
  });

  void startStar(config);
}

async function restartStar(config = currentConfig): Promise<number | undefined> {
  if (config !== currentConfig) return;
  deferredStarConfigRestart.cancel();
  const hadPendingRestart = deferredStarRestart.hasPending();
  deferredStarRestart.cancel();
  if (!config || config.star?.enabled !== true || isQuitting) return;
  invalidateStarEntry();
  starNotificationGate.reset();
  publishStarRuntimeStatus({ ...starStatus, state: "stopping", entryUrl: null, error: undefined });
  const generation = starEntryGeneration;
  if (starSupervisor) await starSupervisor.stop({ timeoutMs: 6000 });
  if (generation !== starEntryGeneration || currentConfig !== config || isQuitting) return;
  starPageLoaded = false;
  const startedGeneration = await startStar(config);
  if (hadPendingRestart && startedGeneration === starEntryGeneration && currentConfig === config &&
    !isQuitting && starStatus.state === "running") {
    reseedSkillTargetsAfterStarInstall();
  }
  return startedGeneration;
}

type StarActionResult = { ok: boolean; error?: string };
type StarInstallActionResult =
  | { ok: true; version: string }
  | { ok: false; error: string; filesInstalled?: true };

const STAR_CONFIG_CHANGED = "Star configuration changed.";
const STAR_START_FAILED = "星舵运行时启动失败，请在星舵状态页重试。";

function managedStarRestartOutcome(config: ShellConfig, version: string | null, generation: number | undefined) {
  return resolveManagedStarRestartOutcome({
    status: starStatus,
    targetVersion: version,
    restartConfig: config,
    currentConfig,
    restartGeneration: generation,
    currentGeneration: starEntryGeneration,
    isQuitting,
  });
}

async function switchStarConfigToLocal(): Promise<ShellConfig> {
  const config = currentConfig;
  if (!config || config.star?.enabled !== true) throw new Error("Star is disabled.");
  if (isQuitting) throw new Error(STAR_CONFIG_CHANGED);
  if ((config.star.mode ?? "local") === "local") return config;

  const generation = starEntryGeneration;
  const { star } = config;
  const nextConfig: ShellConfig = {
    ...config,
    star: {
      enabled: true,
      mode: "local",
      defaultLanding: star.defaultLanding,
      ...(star.autoUpdate !== undefined ? { autoUpdate: star.autoUpdate } : {}),
      ...(star.capabilities ? { capabilities: star.capabilities } : {}),
      ...(star.runtimeManifestPath ? { runtimeManifestPath: star.runtimeManifestPath } : {}),
    },
  };
  const saved = await saveShellConfig(configPath(), nextConfig);
  if (config !== currentConfig || generation !== starEntryGeneration || isQuitting) {
    throw new Error(STAR_CONFIG_CHANGED);
  }
  currentConfig = saved;
  return saved;
}

async function useLocalStarRuntime(): Promise<StarActionResult> {
  if (!starEnabled()) return { ok: false, error: "请先在设置中启用星舵个人助理。" };
  if (starInstallInProgress) return { ok: false, error: "已有一个安装任务正在进行。" };

  try {
    const generation = starEntryGeneration;
    const config = await switchStarConfigToLocal();
    const runtimeRoot = starRuntimeRoot();
    const runtime = await resolveManagedStarRuntime(runtimeRoot);
    // Legacy managed layouts can have version metadata without an installer pointer.
    const version = runtime
      ? (await readStarRuntimeCurrent(runtimeRoot))?.version ??
        (await detectExistingHelixHelm({ instanceDir: runtimeRoot, probe: false })).version
      : null;
    if (currentConfig !== config || generation !== starEntryGeneration || isQuitting) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    if (!runtime) return installStarRuntimeFromStatus();
    starAutoRetryCount = 0;
    const outcome = managedStarRestartOutcome(config, version, await restartStar(config));
    if (outcome === "ready") return { ok: true };
    return { ok: false, error: outcome === "superseded" ? STAR_CONFIG_CHANGED : STAR_START_FAILED };
  } catch (error) {
    if (error instanceof Error && (error.message === STAR_CONFIG_CHANGED || error.message === "Star is disabled.")) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: STAR_START_FAILED };
  }
}

/**
 * Re-seeds the bundled `multica-cli` skill right after the managed Star runtime
 * changes, so its OpenClaw state directory gets the current skill without a
 * restart. Failures are logged and never fail the install.
 */
function reseedSkillTargetsAfterStarInstall(): void {
  try {
    runSeed({ ensurePath: false });
  } catch (error) {
    console.warn("[desktop-shell] Re-seeding Star skill targets failed:", error);
  }
}

/** Non-blocking banner shown after a silent runtime auto-update. */
function notifyStarRuntimeAutoUpdated(version: string): void {
  if (!Notification.isSupported()) return;
  try {
    new Notification({
      title: `${APP_NAME} — 星舵运行时已更新`,
      body: `星舵运行时与内置技能已自动更新至 v${version}`,
    }).show();
  } catch {
    // The runtime is already updated; a failed banner must not surface.
  }
}

/**
 * One-click install/update from either the Star status page or Settings.
 * Checks the feed, then downloads, verifies, extracts, switches `current.json`,
 * and restarts the managed runtime.
 */
async function installStarRuntimeFromStatus(options?: {
  showWindowProgress?: boolean;
  prechecked?: Extract<StarRuntimeCheckResult, { status: "update-available" | "install-available" }>;
}): Promise<StarInstallActionResult> {
  const config = currentConfig;
  if (!config || config.star?.enabled !== true) {
    return { ok: false, error: "请先在设置中启用星舵个人助理。" };
  }
  if (isQuitting) return { ok: false, error: "BayClaw is quitting." };
  if (starInstallInProgress) {
    return { ok: false, error: "已有一个安装任务正在进行。" };
  }

  const wasRunning = starStatus.state === "running";
  const { hideLiveViewDuringInstall } = resolveStarInstallStateTransition({
    wasRunning,
    checkStatus: "update-available",
  });
  const runtimeRoot = starRuntimeRoot();
  const generation = starEntryGeneration;
  let activeGeneration = generation;
  let restartVersion: string | undefined;
  starInstallInProgress = true;

  try {
    if (hideLiveViewDuringInstall) {
      publishStarRuntimeStatus({ ...starStatus, state: "installing", entryUrl: null, error: undefined });
    }
    reportStarProgress({
      stage: "checking",
      percent: null,
      message: "正在检查星舵运行时更新…",
    });
    void broadcastStarStatus();

    const prechecked = options?.prechecked;
    if (prechecked) {
      // Settings may have changed the installed version while the prompt was open.
      const current = await readStarRuntimeCurrent(runtimeRoot);
      if ((current?.version ?? null) !== prechecked.currentVersion) {
        throw new Error("The installed Star runtime changed. Check for updates again.");
      }
    }
    const check = prechecked ?? await checkConfiguredStarRuntimeUpdate(
      config,
      runtimeRoot,
      (await resolveManagedStarRuntime(runtimeRoot)) === null,
    );

    if (isQuitting || generation !== starEntryGeneration ||
      (currentConfig !== config && !isManagedStarRestartConfigCompatible(currentConfig, config))) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    if (check.status === "error") throw new Error(check.error);
    if (check.status === "unsupported-platform") {
      throw new Error(`服务器没有适用于 ${check.targetKey} 的星舵运行时。`);
    }
    if (check.status === "incompatible-shell") {
      throw new Error(
        `星舵运行时 v${check.latestVersion} 需要 v${check.minShellVersion} 或更新的 BayClaw。`,
      );
    }
    let installMode: Extract<InstallStarRuntimeResult, { ok: true }>["installMode"];
    if (check.status === "up-to-date") {
      const hasPendingRestart = deferredStarRestart.hasPending();
      const { restartWhenUpToDate } = resolveStarInstallStateTransition({
        wasRunning,
        checkStatus: check.status,
        hasPendingRestart,
      });
      starAvailableVersion = check.latestVersion;
      if (!restartWhenUpToDate && (config.star.mode ?? "local") === "local") {
        reportStarProgress({
          stage: "ready",
          percent: 100,
          message: `已是最新版本 v${check.currentVersion}。`,
          version: check.currentVersion,
        });
        return { ok: true, version: check.currentVersion };
      }
      restartVersion = check.currentVersion;
    } else {
      starAvailableVersion = check.version;
      const result = await installStarRuntime({
        runtimeRoot,
        serverUrl: config.serverUrl,
        allowSelfSignedCert: config.allowSelfSignedCert,
        version: check.version,
        target: check.target,
        openStreamImpl: getMainNetTransport().openUpdateStream,
        platform: process.platform,
        onProgress: (progress) => {
          if (progress.stage === "ready" || isQuitting || generation !== starEntryGeneration) return;
          reportStarProgress(progress);
          if (options?.showWindowProgress && progress.stage !== "error") {
            const ratio = progress.stage === "downloading" && progress.percent !== null
              ? progress.percent / 100
              : 2;
            setUpdateProgress(mainWindow, ratio, progress.message);
          }
        },
      });
      if (!result.ok) throw new Error(result.error);
      restartVersion = result.pointer.version;
      installMode = result.installMode;
    }

    if (isQuitting || generation !== starEntryGeneration ||
      (currentConfig !== config && !isManagedStarRestartConfigCompatible(currentConfig, config))) {
      return { ok: false, error: STAR_CONFIG_CHANGED, filesInstalled: true };
    }
    deferredStarRestart.cancel();
    const localConfig = await switchStarConfigToLocal();
    if (isQuitting || generation !== starEntryGeneration || currentConfig !== localConfig) {
      return { ok: false, error: STAR_CONFIG_CHANGED, filesInstalled: true };
    }
    const startingMessage = `星舵运行时 v${restartVersion} 已安装，正在启动…`;
    reportStarProgress({ stage: "switching", percent: null, message: startingMessage, version: restartVersion });
    if (options?.showWindowProgress) setUpdateProgress(mainWindow, 2, startingMessage);
    const startedGeneration = await restartStar(localConfig);
    const outcome = managedStarRestartOutcome(localConfig, restartVersion, startedGeneration);
    if (outcome === "superseded") return { ok: false, error: STAR_CONFIG_CHANGED, filesInstalled: true };
    if (startedGeneration !== undefined) activeGeneration = startedGeneration;
    if (outcome === "start-failed") throw new Error(STAR_START_FAILED);

    reportStarProgress({
      stage: "ready",
      percent: 100,
      message: check.status === "up-to-date"
        ? `星舵运行时 v${restartVersion} 已启动。`
        : `星舵运行时已更新至 v${restartVersion}。`,
      version: restartVersion,
    });
    reseedSkillTargetsAfterStarInstall();
    if (check.status !== "up-to-date") {
      console.log(`[desktop-shell] Star runtime updated to v${restartVersion}${installMode ? ` (${installMode})` : ""}`);
    }
    return { ok: true, version: restartVersion };
  } catch (error) {
    if (error instanceof Error && error.message === STAR_CONFIG_CHANGED) {
      return { ok: false, error: STAR_CONFIG_CHANGED, ...(restartVersion ? { filesInstalled: true } : {}) };
    }
    const message = restartVersion
      ? `星舵运行时 v${restartVersion} 已安装，但启动失败。请在星舵状态页重试。`
      : error instanceof Error ? error.message : String(error);
    if (!wasRunning && currentConfig === config && generation === starEntryGeneration && !isQuitting) {
      publishStarRuntimeStatus({ ...starStatus, state: "error", entryUrl: null, error: message });
    }
    if (!isQuitting && activeGeneration === starEntryGeneration) {
      reportStarProgress({
        stage: "error",
        percent: null,
        message,
        ...(starAvailableVersion ? { version: starAvailableVersion } : {}),
      });
    }
    return { ok: false, error: message, ...(restartVersion ? { filesInstalled: true } : {}) };
  } finally {
    if (options?.showWindowProgress) setUpdateProgress(mainWindow, -1);
    starInstallInProgress = false;
    void broadcastStarStatus();
  }
}

function checkConfiguredStarRuntimeUpdate(
  config: ShellConfig,
  runtimeRoot = starRuntimeRoot(),
  repairMissingRuntime = false,
): Promise<StarRuntimeCheckResult> {
  return checkStarRuntimeUpdate({
    serverUrl: config.serverUrl,
    repairMissingRuntime,
    allowSelfSignedCert: config.allowSelfSignedCert,
    runtimeRoot,
    shellVersion: app.getVersion(),
    fetchImpl: getMainNetTransport().fetchText,
    ...(config.star?.runtimeManifestPath
      ? { manifestPath: config.star.runtimeManifestPath }
      : {}),
  });
}

async function applyAutoUpdatedStarRuntime({
  version,
  runtimeRoot,
  config,
  reason,
  hadWorkingRuntime,
  installMode,
}: PendingStarRuntimeRestart): Promise<"ready" | "start-failed" | "superseded"> {
  const restartConfig = currentConfig;
  if (!restartConfig || !isManagedStarRestartConfigCompatible(restartConfig, config) || isQuitting) return "superseded";
  deferredStarRestartProgress = null;
  starInstallInProgress = true;
  try {
    // Restarting refreshes HelixHelm's built-in skills before OpenClaw starts.
    const generation = await restartStar(restartConfig);
    const outcome = managedStarRestartOutcome(restartConfig, version, generation);
    if (outcome === "superseded") return "superseded";
    if (outcome === "start-failed") {
      reportStarProgress({ stage: "error", percent: null, message: STAR_START_FAILED, version });
      if (starStatus.state !== "running" && hadWorkingRuntime &&
        await canRollbackStarRuntime(runtimeRoot, { dataDir: resolveManagedStarDataDir() }).catch(() => false)) {
        if (generation !== starEntryGeneration || currentConfig !== restartConfig || isQuitting) return "superseded";
        console.warn("[desktop-shell] Updated Star runtime failed to start. Restoring the previous release.");
        const rollback = await rollbackStarRuntime(runtimeRoot, { dataDir: resolveManagedStarDataDir() });
        if (!rollback.ok) {
          console.warn(`[desktop-shell] Star runtime auto-rollback failed: ${rollback.error}`);
          return "start-failed";
        }
        if (generation !== starEntryGeneration || currentConfig !== restartConfig || isQuitting) return "superseded";
        reportStarProgress({
          stage: "switching",
          percent: null,
          message: `正在恢复星舵运行时 v${rollback.pointer.version}…`,
          version: rollback.pointer.version,
        });
        const rollbackGeneration = await restartStar(restartConfig);
        const rollbackOutcome = managedStarRestartOutcome(restartConfig, rollback.pointer.version, rollbackGeneration);
        if (rollbackOutcome === "superseded") return "superseded";
        if (rollbackOutcome === "ready") {
          reportStarProgress({
            stage: "ready",
            percent: 100,
            message: `已恢复星舵运行时 v${rollback.pointer.version}。`,
            version: rollback.pointer.version,
          });
        } else {
          reportStarProgress({
            stage: "error",
            percent: null,
            message: `已恢复星舵运行时 v${rollback.pointer.version} 的文件，但启动失败。请在星舵状态页重试。`,
            version: rollback.pointer.version,
          });
        }
      }
      return "start-failed";
    }
    reportStarProgress({
      stage: "ready",
      percent: 100,
      message: `星舵运行时已更新至 v${version}。`,
      version,
    });
    reseedSkillTargetsAfterStarInstall();
    notifyStarRuntimeAutoUpdated(version);
    console.log(`[desktop-shell] Star runtime auto-updated (${reason}) to v${version}${installMode ? ` (${installMode})` : ""}`);
    return "ready";
  } finally {
    starInstallInProgress = false;
    layoutViews();
    void broadcastStarStatus();
  }
}

/** Checks the managed runtime after a shell upgrade or a successful scheduled shell check. */
async function autoCheckAndUpdateStarRuntime(
  reason: "app-upgrade" | "scheduled",
  shellCheckStatus: UpdateCheckResult["status"] = "up-to-date",
): Promise<void> {
  if (deferredStarRestart.hasPending()) return;
  if (reason === "app-upgrade") await startupNetdReady;
  const config = currentConfig;
  if (!config || config.star?.enabled !== true || isQuitting) return;
  if (starInstallInProgress || starRuntimeCheckInProgress || starRuntimeUpdatePromptOpen) return;

  starRuntimeCheckInProgress = true;
  try {
    const runtimeRoot = starRuntimeRoot();
    let check: StarRuntimeCheckResult;
    try {
      const installed = await readStarRuntimeCurrent(runtimeRoot);
      if (!isManagedStarRestartConfigCompatible(currentConfig, config) || !shouldRunBackgroundStarRuntimeSync({
        shellCheckStatus,
        starEnabled: config.star.enabled,
        starMode: config.star.mode ?? "local",
        ...(config.star.autoUpdate !== undefined ? { autoUpdate: config.star.autoUpdate } : {}),
        currentlyInstalled: installed !== null,
        installInProgress: starInstallInProgress || updateInProgress,
        checkInProgress: checkInProgress || starRuntimeUpdatePromptOpen,
        hasPendingRestart: deferredStarRestart.hasPending(),
        networkState: currentNetworkTransportState(),
      })) return;

      check = await checkConfiguredStarRuntimeUpdate(config, runtimeRoot);
    } finally {
      starRuntimeCheckInProgress = false;
    }
    if (check.status === "error") {
      console.warn(`[desktop-shell] Star runtime auto-update (${reason}) check failed: ${check.error}`);
      return;
    }

    if (
      !isManagedStarRestartConfigCompatible(currentConfig, config) ||
      isQuitting ||
      checkInProgress ||
      starRuntimeUpdatePromptOpen ||
      updatePromptOpen ||
      availableUpdateVersion !== null ||
      !shouldAutoUpdateStarRuntime({
        starEnabled: true,
        mode: config.star.mode ?? "local",
        ...(config.star.autoUpdate !== undefined
          ? { autoUpdate: config.star.autoUpdate }
          : {}),
        currentlyInstalled: true,
        checkStatus: check.status,
        installInProgress: starInstallInProgress || updateInProgress,
        networkState: currentNetworkTransportState(),
      }) ||
      check.status !== "update-available"
    ) {
      return;
    }

    const hadWorkingRuntime = starStatus.state === "running";
    let pending: PendingStarRuntimeRestart;
    starInstallInProgress = true;
    try {
      starAvailableVersion = check.version;
      reportStarProgress({
        stage: "downloading",
        percent: null,
        message: `正在自动更新星舵运行时至 v${check.version}…`,
        version: check.version,
      });
      const result = await installStarRuntime({
        runtimeRoot,
        serverUrl: config.serverUrl,
        allowSelfSignedCert: config.allowSelfSignedCert,
        version: check.version,
        target: check.target,
        openStreamImpl: getMainNetTransport().openUpdateStream,
        platform: process.platform,
        onProgress: (progress) => {
          if (progress.stage !== "ready") reportStarProgress(progress);
        },
      });
      if (!result.ok) {
        console.warn(`[desktop-shell] Star runtime auto-update (${reason}) failed: ${result.error}`);
        return;
      }

      pending = {
        version: check.version,
        runtimeRoot,
        config,
        reason,
        hadWorkingRuntime,
        installMode: result.installMode,
      };
    } finally {
      starInstallInProgress = false;
      layoutViews();
      void broadcastStarStatus();
    }
    await deferredStarRestart.schedule(pending);
  } catch (error) {
    console.warn(`[desktop-shell] Star runtime auto-update (${reason}) failed:`, error);
  }
}

/** Switches the managed Star to attach to an already installed HelixHelm. */
async function attachExistingStar(): Promise<StarActionResult> {
  const config = currentConfig;
  if (!config || config.star?.enabled !== true) {
    return { ok: false, error: "请先在设置中启用星舵个人助理。" };
  }
  const nextConfig: ShellConfig = {
    ...config,
    star: {
      enabled: true,
      mode: "attached",
      defaultLanding: config.star.defaultLanding,
      ...(config.star.instanceDir ? { instanceDir: config.star.instanceDir } : {}),
      ...(config.star.remoteUrl ? { remoteUrl: config.star.remoteUrl } : {}),
      ...(config.star.runtimeManifestPath
        ? { runtimeManifestPath: config.star.runtimeManifestPath }
        : {}),
      ...(config.star.autoUpdate !== undefined
        ? { autoUpdate: config.star.autoUpdate }
        : {}),
    },
  };
  try {
    const saved = await saveShellConfig(configPath(), nextConfig);
    currentConfig = saved;
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  await restartStar();
  return { ok: true };
}

/** Restores the previous release and restarts the managed runtime. */
async function rollbackStarRuntimeFromStatus(): Promise<StarActionResult> {
  const config = currentConfig;
  if (!config || config.star?.enabled !== true) {
    return { ok: false, error: "请先在设置中启用星舵个人助理。" };
  }
  if (starInstallInProgress) return { ok: false, error: "已有一个安装任务正在进行。" };
  if (isQuitting) return { ok: false, error: STAR_CONFIG_CHANGED };
  deferredStarConfigRestart.cancel();
  deferredStarRestart.cancel();

  const previousStatus = starStatus;
  invalidateStarEntry();
  publishStarRuntimeStatus({ ...starStatus, state: "stopping", entryUrl: null, error: undefined });
  const generation = starEntryGeneration;
  let activeGeneration = generation;
  starInstallInProgress = true;
  let rollbackVersion: string | undefined;
  try {
    if (starSupervisor) await starSupervisor.stop({ timeoutMs: 6000 });
    if (generation !== starEntryGeneration || currentConfig !== config || isQuitting) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    const result = await rollbackStarRuntime(starRuntimeRoot(), { dataDir: resolveManagedStarDataDir() });
    if (!result.ok) {
      if (generation === starEntryGeneration && currentConfig === config && !isQuitting) {
        if (previousStatus.state === "running") await restartStar(config);
        else publishStarRuntimeStatus({ ...previousStatus, error: result.error });
      }
      return { ok: false, error: result.error };
    }
    if (generation !== starEntryGeneration || currentConfig !== config || isQuitting) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    rollbackVersion = result.pointer.version;
    const localConfig = await switchStarConfigToLocal();
    if (generation !== starEntryGeneration || currentConfig !== localConfig || isQuitting) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    starAvailableVersion = rollbackVersion;
    reportStarProgress({
      stage: "switching",
      percent: null,
      message: `正在启动上一版本 v${rollbackVersion}…`,
      version: rollbackVersion,
    });
    const startedGeneration = await restartStar(localConfig);
    const outcome = managedStarRestartOutcome(localConfig, rollbackVersion, startedGeneration);
    if (outcome === "superseded") return { ok: false, error: STAR_CONFIG_CHANGED };
    if (startedGeneration !== undefined) activeGeneration = startedGeneration;
    if (outcome === "start-failed") throw new Error(STAR_START_FAILED);
    reportStarProgress({
      stage: "ready",
      percent: 100,
      message: `已回滚到 v${rollbackVersion}。`,
      version: rollbackVersion,
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof Error && error.message === STAR_CONFIG_CHANGED) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    const message = rollbackVersion
      ? `已恢复星舵运行时 v${rollbackVersion} 的文件，但启动失败。请在星舵状态页重试。`
      : error instanceof Error ? error.message : String(error);
    if (generation === starEntryGeneration && currentConfig === config && !isQuitting) {
      publishStarRuntimeStatus({ ...starStatus, state: "error", entryUrl: null, error: message });
    }
    if (rollbackVersion && !isQuitting && activeGeneration === starEntryGeneration) {
      reportStarProgress({ stage: "error", percent: null, message, version: rollbackVersion });
    }
    return { ok: false, error: message };
  } finally {
    starInstallInProgress = false;
    void broadcastStarStatus();
  }
}

/**
 * Tray/menu action: run the CLI browser consent login and open the consent URL
 * inside `bayclawView`, reusing the user's existing team-space session.
 */
async function linkStarToTeamWorkspace(): Promise<void> {
  const config = currentConfig;
  if (!config) return;
  const result = await startStarCliConsentLogin({
    serverUrl: config.serverUrl,
    instanceId: starStatus.instanceId,
    onConsentUrl: (url) => {
      setActiveView("bayclaw");
      void bayclawContents()?.loadURL(url).catch(() => undefined);
    },
  });
  if (result.ok) {
    void broadcastStarStatus();
    return;
  }
  await showMessageBox({
    type: "error",
    title: `${APP_NAME} — Link Star to Team Workspace`,
    message: "The Star CLI could not start the team login.",
    detail: result.error,
    buttons: ["OK"],
  });
}

function notifyLocalAgentEvent(
  title: string,
  body: string,
  address: string,
): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({ title, body });
  const release = (): void => {
    activeNotifications.delete(notification);
  };
  notification.on("close", release);
  notification.on("failed", release);
  notification.on("click", () => {
    release();
    focusMainWindow();
    openDrawerForTask(address);
  });
  rememberActiveNotification(notification);
  notification.show();
}

function handleTerminalChanges(): void {
  const terminals = herdrBridge?.getTerminals() ?? [];
  const nowMs = Date.now();
  pruneRecentCompleted(nowMs);

  const managed = terminals.filter((terminal) => terminal.managedByBayclaw);
  const nextActiveManaged = new Set<string>();
  const newlyBlocked: HerdrTerminalSummary[] = [];
  const newlyCompleted: HerdrTerminalSummary[] = [];
  let hasNewStartedTask = false;

  for (const terminal of managed) {
    const prevStatus = managedTerminalStates.get(terminal.address);
    const isWorkingOrBlocked =
      terminal.alive &&
      (terminal.status === "working" || terminal.status === "blocked");
    if (isWorkingOrBlocked) {
      nextActiveManaged.add(terminal.address);
      if (!activeManagedAddresses.has(terminal.address)) {
        hasNewStartedTask = true;
      }
    }
    if (terminal.alive && terminal.status === "blocked" && prevStatus !== "blocked") {
      newlyBlocked.push(terminal);
    }
    const wasActive = prevStatus === "working" || prevStatus === "blocked";
    const isCompletedNow =
      !terminal.alive || terminal.status === "done" || terminal.status === "exited";
    if (wasActive && isCompletedNow) {
      recentCompletedMap.set(terminal.address, nowMs);
      newlyCompleted.push(terminal);
    }
    managedTerminalStates.set(terminal.address, terminal.status);
  }

  const currentManagedAddresses = new Set(managed.map((t) => t.address));
  for (const existingAddress of [...managedTerminalStates.keys()]) {
    if (!currentManagedAddresses.has(existingAddress)) {
      managedTerminalStates.delete(existingAddress);
      latestOutputCache.delete(existingAddress);
    }
  }
  activeManagedAddresses = nextActiveManaged;

  if (hasNewStartedTask || newlyBlocked.length > 0) {
    activityBarDismissedKey = null;
  }

  if (newlyCompleted.length > 0) {
    scheduleRecentCompletedExpiry();
  }

  layoutViews();
  pushAllExecutionViews();
  broadcastBadgeSummary();
  refreshTray();
  syncLatestOutputPolling();

  for (const terminal of newlyBlocked) {
    const label = terminal.title || terminal.name || terminal.address;
    notifyLocalAgentEvent(
      "本机 Agent 需要确认",
      `${label} 正在等待你的确认`,
      terminal.address,
    );
  }

  const windowFocused = Boolean(
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused(),
  );
  if (!windowFocused) {
    for (const terminal of newlyCompleted) {
      const label = terminal.title || terminal.name || terminal.address;
      const failed = typeof terminal.exitCode === "number" && terminal.exitCode !== 0;
      notifyLocalAgentEvent(
        failed ? "任务异常退出" : "本机 Agent 任务已完成",
        failed ? `${label}（退出码 ${terminal.exitCode}）` : label,
        terminal.address,
      );
    }
  }
}

function notifyStarError(): void {
  if (!Notification.isSupported()) return;
  const notification = new Notification({
    title: "星舵 Star",
    body: "星舵启动失败，请在星舵状态页查看详情或重试。",
  });
  const release = (): void => {
    activeNotifications.delete(notification);
  };
  notification.on("close", release);
  notification.on("failed", release);
  notification.on("click", () => {
    release();
    focusMainWindow();
    setActiveView("star");
  });
  rememberActiveNotification(notification);
  notification.show();
}

async function startLocalAgents(config: ShellConfig): Promise<void> {
  if (config.herdr?.enabled === false) return;
  // Wait for startup CLI seeding so bundled `hc` is copied to the stable
  // `~/.local/bin/hc` path before Herdr starts its daemon on a fresh install.
  await startupSeedReady;
  if (isQuitting) return;
  try {
    localAgents = discoverLocalAgents({
      resourcesPath: process.resourcesPath,
      env: process.env,
    });
    await writeLocalAgentRegistry(resolveLocalAgentRegistryPath(), localAgents);
  } catch {
    // A read-only home directory must not break startup.
  }
  if (!herdrBridge) {
    herdrBridge = new HerdrBridge({
      resourcesPath: process.resourcesPath,
      env: process.env,
      onTerminalsChanged: () => handleTerminalChanges(),
      onWorkspaceDocChange: () => {
        void pushStarWorkspaceDocChanged();
      },
    });
  }
  ensureHerdrPtyClient();
  void herdrBridge
    .start()
    .then(() => {
      handleTerminalChanges();
      void pushStarWorkspaceDocChanged();
    })
    .catch(() => undefined);
}

/** Stops the Star supervisor and Herdr bridge, bounded so quit never hangs. */
async function stopStarAndHerdr(): Promise<void> {
  deferredStarConfigRestart.cancel();
  deferredStarRestart.cancel();
  invalidateStarEntry();
  clearExecutionTimers();
  lastNativeConsoleUrl = null;
  if (herdrPtyClient) {
    herdrPtyClient.dispose();
    herdrPtyClient = null;
  }
  const tasks: Array<Promise<unknown>> = [];
  if (starSupervisor) tasks.push(starSupervisor.stop({ timeoutMs: 3000 }));
  if (herdrBridge) tasks.push(herdrBridge.stop());
  if (tasks.length === 0) return;
  await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => setTimeout(resolve, 3200)),
  ]);
}

function createMainWindow(
  config: ShellConfig,
  initialAuthUnlocked = true,
): BrowserWindow {
  const saved = windowStateFile ? loadWindowState(windowStateFile) : {};
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const resolved = resolveWindowOptions(saved, displays, primaryWorkArea);

  bayclawAuthUnlocked = initialAuthUnlocked;
  activeView = resolveInitialView(
    config,
    startupViewResolved ? lastDesktopView : null,
    bayclawAuthUnlocked,
  );
  delete reportedThemeByView.star;

  const win = new BrowserWindow({
    width: resolved.width,
    height: resolved.height,
    ...(resolved.x !== undefined && resolved.y !== undefined
      ? { x: resolved.x, y: resolved.y }
      : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    show: false,
    title: APP_NAME,
    backgroundColor: getShellThemePalette(effectiveChromeTheme()).windowBg,
    ...(process.platform === "darwin"
      ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 12, y: 15 } }
      : {}),
    // The empty window hosts WebContentsView children; it holds no content.
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });

  mainWindow = win;
  starServicesStarted = false;
  railVisible = shouldShowRail(config, true, bayclawAuthUnlocked);
  startupViewResolved = true;
  pendingStarLocalAgentsPage = null;
  managedTerminalStates.clear();
  activeManagedAddresses = new Set();
  recentCompletedMap.clear();
  latestOutputCache.clear();
  drawerOpen = false;
  drawerAddress = null;
  activityBarDismissedKey = null;

  const reveal = (): void => {
    if (win.isDestroyed() || win.isVisible()) return;
    if (resolved.isMaximized) win.maximize();
    if (resolved.isFullScreen) win.setFullScreen(true);
    win.show();
  };
  win.once("ready-to-show", reveal);
  setTimeout(reveal, 1200);

  win.on("focus", () => {
    if (process.platform === "win32") win.flashFrame(false);
    if (activeView === "star" && starUnreadCount > 0) {
      clearStarUnread();
    }
  });
  win.on("show", () => {
    layoutViews();
    if (activeView === "star" && starUnreadCount > 0) {
      clearStarUnread();
    }
    void flushPendingUpdatePrompt();
    void flushPendingStarUpgradePrompt();
  });
  win.on("restore", () => {
    void flushPendingUpdatePrompt();
    void flushPendingStarUpgradePrompt();
    layoutViews();
  });
  win.on("resize", () => layoutViews());
  win.on("maximize", () => layoutViews());
  win.on("unmaximize", () => layoutViews());
  const syncFullscreenChrome = (): void => {
    layoutViews();
    broadcastBadgeSummary();
    broadcastBayClawTabBarState();
  };
  win.on("enter-full-screen", syncFullscreenChrome);
  win.on("leave-full-screen", syncFullscreenChrome);
  win.on("closed", () => {
    clearExecutionTimers();
    flushPersistBayClawTabsSync();
    disposeAllBayClawTabViews();
    bayclawTabBarView = null;
    bayclawTabs = null;
    railView = null;
    starView = null;
    starStatusView = null;
    activityBarView = null;
    drawerView = null;
    if (mainWindow === win) mainWindow = null;
  });

  if (windowStateFile) trackWindowState(win, windowStateFile);
  installHideOnClose(win);
  attachNavigationGestures(win);

  bayclawTabs = bayclawAuthUnlocked
    ? BayClawTabManager.restore(
        loadPersistedBayClawTabs(bayclawTabsFilePath()),
        config.serverUrl,
      )
    : new BayClawTabManager(config.serverUrl);
  if (bayclawTabs.getTabs().length === 0) {
    bayclawTabs.openTab(config.serverUrl, { activate: true, live: true });
  }

  // Unified login: watch the two session cookies on persist:bayclaw.
  const bayclawSession = getBayClawSession();
  const onUnifiedAuthCookieChanged = (
    _event: unknown,
    cookie: { name?: string },
    cause: string,
    removed: boolean,
  ): void => {
    const name = typeof cookie?.name === "string" ? cookie.name : "";
    if (!UNIFIED_AUTH_COOKIE_NAMES.has(name)) return;
    if (removed) {
      // Chromium emits removed + cause="overwrite" right before writing the
      // replacement cookie on sliding renewal or account switch. Only treat
      // non-overwrite removals (explicit logout, expiry, eviction) as sign-out.
      if (cause === "overwrite") return;
      if (name === "multica_auth") {
        updateBayClawAuthGate(false);
        void (async () => {
          const pat = await unifiedAuth?.getActivePat().catch(() => null);
          await revokeTunnelBestEffort(pat ?? null);
          await unifiedAuth?.handleSessionCleared().catch(() => undefined);
        })();
        return;
      }
    }
    if (!removed && activeBootstrapAuthUrl) {
      void handleBootstrapLoginComplete(activeBootstrapAuthUrl);
      return;
    }
    if (!removed && name === "multica_auth") {
      updateBayClawAuthGate(true);
    }
    unifiedAuth?.scheduleSync();
  };
  bayclawSession.cookies.on("changed", onUnifiedAuthCookieChanged);
  win.once("closed", () => {
    bayclawSession.cookies.removeListener(
      "changed",
      onUnifiedAuthCookieChanged,
    );
  });

  // Mount only the active tab eagerly so cold-start speed matches single-tab.
  const initialTab = bayclawTabs.getActiveTab() ?? bayclawTabs.getTabs()[0] ?? null;
  if (initialTab) {
    createBayClawTabView(win, initialTab, config, {
      loadNow: true,
      onFirstLoad: reveal,
    });
  }

  if (railVisible) ensureRailView(win);

  startUnifiedAuth();
  if (bayclawAuthUnlocked && config.star?.enabled === true) {
    createStarView(win, config);
  }

  layoutViews();
  setActiveView(activeView);
  scheduleStartupUpdateCheck();
  if (bayclawAuthUnlocked) {
    starServicesStarted = true;
    void startLocalAgents(config);
  }
  return win;
}

function createChildWindow(url: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 800,
    title: APP_NAME,
    backgroundColor: getShellThemePalette(effectiveChromeTheme()).contentBg,
    webPreferences: secureWebPreferences("index.js"),
  });
  attachNavigationGuards(win);
  configureContentWindow(win);
  void win.loadURL(url).catch(() => undefined);
  return win;
}

async function showSetupWindow(options?: { section?: SettingsSectionId }): Promise<void> {
  if (setupWindowOpening) await setupWindowOpening;
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.show();
    setupWindow.focus();
    if (options?.section) {
      setupWindow.webContents.send("shell:setup-select-section", options.section);
    }
    return;
  }

  const initialSection = options?.section ?? (currentConfig ? "account" : "network");
  setupWindowOpening = createSetupWindow(initialSection).finally(() => {
    setupWindowOpening = null;
  });
  await setupWindowOpening;
}

async function createSetupWindow(initialSection: SettingsSectionId): Promise<void> {
  let pagePath: string;
  try {
    pagePath = await writeSetupPageFile(app.getPath("userData"));
  } catch (error) {
    dialog.showErrorBox(
      `${APP_NAME} setup failed`,
      `Could not create the settings page: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }

  const { width: workAreaWidth, height: workAreaHeight } = screen.getPrimaryDisplay().workArea;
  const setupWidth = Math.min(940, Math.max(840, workAreaWidth - 80));
  const setupHeight = Math.min(720, Math.max(600, workAreaHeight - 80));

  const win = new BrowserWindow({
    width: setupWidth,
    height: setupHeight,
    minWidth: 740,
    minHeight: 540,
    resizable: true,
    minimizable: true,
    maximizable: true,
    ...(process.platform === "darwin" ? {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { x: 16, y: 16 },
    } : {}),
    show: false,
    title: `${APP_NAME} — Settings`,
    backgroundColor: getShellThemePalette(effectiveChromeTheme()).setupBg,
    webPreferences: secureWebPreferences("setup.js"),
  });

  setupWindow = win;
  win.on("closed", () => {
    if (setupWindow === win) setupWindow = null;
  });
  win.on("focus", () => {
    win.webContents.send("shell:setup-window-focused");
  });

  // The settings page is local and static: it may not navigate away or open
  // windows, even if its own markup were ever compromised.
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  try {
    await win.loadFile(pagePath);
  } catch (error) {
    if (!win.isDestroyed()) {
      win.destroy();
      dialog.showErrorBox(
        `${APP_NAME} setup failed`,
        `Could not load the settings page: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return;
  }
  if (!win.isDestroyed()) {
    syncLocalPageTheme(win.webContents);
    win.webContents.send("shell:setup-select-section", initialSection);
    win.show();
  }
}

function reportProtocolFailure(
  reason: string,
  targetPath: string,
  detail?: string,
): void {
  if (detail === EXTERNAL_TUNNEL_NAS_UNAVAILABLE_MESSAGE) {
    dialog.showErrorBox(
      `${APP_NAME} 无法访问内网共享盘`,
      `${detail}\n\n${targetPath}`,
    );
    return;
  }
  const guidance: Record<string, string> = {
    invalid:
      "This link does not name a NAS share path the desktop shell can open.",
    not_found:
      "The folder or file was not found. Check that the NAS is reachable.",
    untrusted_host:
      "The NAS host in this link is not configured. Open Server Settings and set the NAS host.",
    unsupported:
      "Opening NAS paths is not supported on this operating system.",
    error: "The operating system could not open this item.",
    untrusted_origin: "The request did not come from the configured BayClaw server.",
  };
  const message = guidance[reason] ?? guidance.error;
  dialog.showErrorBox(
    `${APP_NAME} could not open this folder`,
    `${message}\n\n${detail ? `${detail}\n\n` : ""}${targetPath}`,
  );
}

async function openProtocolPath(targetPath: string): Promise<void> {
  const config = currentConfig;
  if (!config) {
    pendingProtocolActions.push({ kind: "open-path", path: targetPath });
    return;
  }
  focusMainWindow();
  const trustedHost =
    config.collabSpaceHostOverride?.trim() || (await ensureCollabSpaceHost());
  const result = await openNasPathSafely(targetPath, {
    source: "protocol",
    trustedHost,
    networkState: currentNetworkTransportState(),
  });
  if (!result.ok) {
    reportProtocolFailure(result.reason, targetPath, result.error);
  }
}

function openProtocolNavigate(
  relativePath: string,
  options?: { newTab?: boolean; activate?: boolean },
): void {
  const config = currentConfig;
  if (!config || !mainWindow || mainWindow.isDestroyed() || !bayclawTabs) {
    pendingProtocolActions.push({ kind: "navigate", path: relativePath });
    return;
  }
  focusMainWindow();

  if (shouldGateDesktopOnBayClawLogin(config) && !bayclawAuthUnlocked) {
    pendingPostAuthNavigatePath = relativePath;
    setActiveView("bayclaw");
    return;
  }

  const targetUrl = resolveProtocolNavigationTarget(config.serverUrl, relativePath);
  if (targetUrl && isTrustedWebOrigin(targetUrl, config.serverUrl)) {
    if (options?.newTab && bayclawAuthUnlocked) {
      openBayClawTab(targetUrl, { activate: options.activate !== false });
      return;
    }

    const existingTab = bayclawTabs.findByResourceKey(targetUrl);
    if (existingTab) {
      const wasLive = bayclawTabViews.has(existingTab.id);
      activateBayClawTab(existingTab.id);
      const contents = bayclawContents();
      if (contents && !contents.isDestroyed() && existingTab.url !== targetUrl) {
        if (
          wasLive &&
          isTrustedWebOrigin(contents.getURL(), config.serverUrl) &&
          navigatePathReadyContents.has(contents)
        ) {
          contents.send("shell:navigate-path", relativePath);
        } else {
          void contents.loadURL(targetUrl).catch(() => undefined);
        }
      }
      return;
    }

    if (bayclawTabs.getActiveTab()?.pinned) {
      openBayClawTab(targetUrl, { activate: true });
      return;
    }
  }

  setActiveView("bayclaw");
  ensureActiveBayClawTabMounted();
  const contents = bayclawContents();
  if (!contents || contents.isDestroyed()) return;

  if (
    isTrustedWebOrigin(contents.getURL(), config.serverUrl) &&
    navigatePathReadyContents.has(contents)
  ) {
    contents.send("shell:navigate-path", relativePath);
    return;
  }

  if (targetUrl && isTrustedWebOrigin(targetUrl, config.serverUrl)) {
    void contents.loadURL(targetUrl).catch(() => undefined);
  }
}

function dispatchProtocolAction(action: BayclawProtocolAction): void {
  if (action.kind === "navigate") {
    openProtocolNavigate(action.path);
    return;
  }
  void openProtocolPath(action.path);
}

function handleIncomingProtocolUrl(rawUrl: string): void {
  const parsed = parseBayclawProtocolUrl(rawUrl);
  if (!parsed) return;
  if (!app.isReady() || !currentConfig) {
    pendingProtocolActions.push(parsed);
    return;
  }
  dispatchProtocolAction(parsed);
}

function flushPendingProtocolPaths(): void {
  if (!currentConfig) return;
  const pending = pendingProtocolActions.splice(0);
  for (const action of pending) dispatchProtocolAction(action);
}

/**
 * Persists the outgoing window's geometry before tearing it down, so switching
 * servers in Server Settings does not reset the window position.
 */
function destroyMainWindowPreservingState(): void {
  clearExecutionTimers();
  flushPersistBayClawTabsSync();
  if (!mainWindow || mainWindow.isDestroyed()) {
    disposeAllBayClawTabViews();
    mainWindow = null;
    bayclawTabBarView = null;
    bayclawTabs = null;
    railView = null;
    starView = null;
    starStatusView = null;
    activityBarView = null;
    drawerView = null;
    return;
  }
  if (windowStateFile) {
    const state = snapshotWindowState(mainWindow);
    if (state) saveWindowStateSync(windowStateFile, state);
  }
  disposeAllBayClawTabViews();
  mainWindow.destroy();
  mainWindow = null;
  bayclawTabBarView = null;
  bayclawTabs = null;
  railView = null;
  starView = null;
  starStatusView = null;
  activityBarView = null;
  drawerView = null;
}

/** Persists geometry before the process exits for an update. */
function flushWindowState(): void {
  if (!windowStateFile || !mainWindow || mainWindow.isDestroyed()) return;
  const state = snapshotWindowState(mainWindow);
  if (state) saveWindowStateSync(windowStateFile, state);
}

function showMessageBox(
  options: Electron.MessageBoxOptions,
): Promise<Electron.MessageBoxReturnValue> {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized()
  ) {
    return dialog.showMessageBox(mainWindow, options);
  }
  return dialog.showMessageBox(options);
}

/**
 * Reflects download progress on the taskbar/dock. `progress` of -1 clears it;
 * anything above 1 renders the platform's indeterminate state.
 */
function setUpdateProgress(
  win: BrowserWindow | null,
  progress: number,
  label?: string,
): void {
  if (!win || win.isDestroyed()) return;
  win.setProgressBar(progress);
  win.setTitle(label ? `${APP_NAME} — ${label}` : APP_NAME);
}

function canPerformInPlaceUpdate(): boolean {
  if (!app.isPackaged) return false;
  if (process.platform === "darwin") {
    const bundlePath = resolveMacAppBundlePath(process.execPath);
    return !!bundlePath && canReplaceMacAppInPlace(bundlePath).ok;
  }
  return process.platform === "win32";
}

function inPlaceUnavailableExplanation(): string {
  if (!app.isPackaged) {
    return "This copy is running from a development build, so it cannot replace itself.";
  }
  if (process.platform === "darwin") {
    const bundlePath = resolveMacAppBundlePath(process.execPath);
    if (bundlePath && canReplaceMacAppInPlace(bundlePath).reason === "translocated_or_volume") {
      return "The app is running from a read-only disk image or a translocated location. Move it to Applications, or download the update instead.";
    }
    return "The app bundle is not writable. Move it to Applications, or download the update instead.";
  }
  return "One-click updates are not supported on this platform.";
}

async function performOneClickUpdate(
  config: ShellConfig,
  update: AvailableUpdate,
): Promise<void> {
  if (updateInProgress) return;
  updateInProgress = true;

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bayclaw-update-"));
  fs.chmodSync(workDir, 0o700);

  try {
    const fileName =
      update.target.kind === "macos-zip" ? "update.zip" : "update-setup.exe";
    const destinationPath = path.join(workDir, fileName);
    let lastProgressAt = 0;

    await downloadAndVerifyUpdate({
      url: update.target.url,
      serverUrl: config.serverUrl,
      allowSelfSignedCert: config.allowSelfSignedCert,
      expectedSha256: update.target.sha256,
      ...(update.target.size !== undefined ? { expectedSize: update.target.size } : {}),
      destinationPath,
      openStreamImpl: getMainNetTransport().openUpdateStream,
      onProgress: ({ receivedBytes, totalBytes }) => {
        const now = Date.now();
        if (now - lastProgressAt < 200) return;
        lastProgressAt = now;
        const ratio = totalBytes > 0 ? Math.min(1, receivedBytes / totalBytes) : -1;
        const percent =
          totalBytes > 0 ? Math.floor((receivedBytes / totalBytes) * 100) : 0;
        setUpdateProgress(
          mainWindow,
          ratio,
          `Downloading update v${update.version} (${percent}%)…`,
        );
      },
    });

    if (process.platform === "darwin") {
      const bundlePath = resolveMacAppBundlePath(process.execPath);
      if (!bundlePath) throw new Error("Could not locate the BayClaw application bundle");
      setUpdateProgress(mainWindow, 2, "Installing update…");
      await stageAndLaunchMacUpdate({
        zipPath: destinationPath,
        appBundlePath: bundlePath,
        workDir,
      });
      setUpdateProgress(mainWindow, -1);
      flushWindowState();
      isQuitting = true;
      app.quit();
      return;
    }

    if (process.platform === "win32") {
      launchWindowsUpdate({
        installerPath: destinationPath,
        isPortable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE),
      });
      setUpdateProgress(mainWindow, -1);
      flushWindowState();
      isQuitting = true;
      app.quit();
      return;
    }

    throw new Error("One-click updates are not supported on this platform");
  } catch (error) {
    fs.rmSync(workDir, { recursive: true, force: true });
    setUpdateProgress(mainWindow, -1);
    updateInProgress = false;

    const detail = error instanceof Error ? error.message : String(error);
    const fallback = update.target.fallbackUrl ?? update.target.url;
    const result = await showMessageBox({
      type: "error",
      title: `${APP_NAME} could not install the update`,
      message: "The update could not be downloaded or installed.",
      detail,
      buttons: fallback ? ["Download in Browser", "Close"] : ["Close"],
      defaultId: 0,
      cancelId: fallback ? 1 : 0,
    });
    if (fallback && result.response === 0) {
      await openExternalSafely(fallback);
    }
  }
}

async function promptForAvailableUpdate(
  config: ShellConfig,
  update: AvailableUpdate,
): Promise<void> {
  if (updatePromptOpen || updateInProgress) return;
  updatePromptOpen = true;
  pendingUpdatePrompt = null;

  try {
    const detailParts = [
      update.notes,
      `Current version: v${update.currentVersion}`,
    ].filter(Boolean);

    if (canPerformInPlaceUpdate()) {
      const choice = await showMessageBox({
        type: "info",
        title: `${APP_NAME} update available`,
        message: `${APP_NAME} v${update.version} is available.`,
        detail: detailParts.join("\n\n"),
        buttons: ["Update and Restart", "Later"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (choice.response !== 0) {
        dismissedUpdateVersion = update.version;
        return;
      }
      await performOneClickUpdate(config, update);
      return;
    }

    const unavailable = await showMessageBox({
      type: "info",
      title: `${APP_NAME} update available`,
      message: `${APP_NAME} v${update.version} is available, but it cannot install itself here.`,
      detail: [inPlaceUnavailableExplanation(), ...detailParts].join("\n\n"),
      buttons: ["Download in Browser", "Later"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (unavailable.response !== 0) {
      dismissedUpdateVersion = update.version;
      return;
    }
    await openExternalSafely(update.target.fallbackUrl ?? update.target.url);
  } finally {
    updatePromptOpen = false;
  }
}

async function flushPendingUpdatePrompt(): Promise<void> {
  const pending = pendingUpdatePrompt;
  if (!pending || updatePromptOpen || updateInProgress || checkInProgress) return;
  if (!currentConfig || currentConfig.serverUrl !== pending.config.serverUrl) {
    pendingUpdatePrompt = null;
    return;
  }
  if (dismissedUpdateVersion === pending.update.version) {
    pendingUpdatePrompt = null;
    return;
  }
  await promptForAvailableUpdate(pending.config, pending.update);
}

function notifyBackgroundUpdateAvailable(
  config: ShellConfig,
  update: AvailableUpdate,
): void {
  if (notifiedUpdateVersion === update.version || !Notification.isSupported()) return;
  notifiedUpdateVersion = update.version;
  const notificationGeneration = notificationSessionGeneration;
  const notification = new Notification({
    title: `${APP_NAME} v${update.version} is available`,
    body: canPerformInPlaceUpdate()
      ? "Click to review and update."
      : "Click to download the update.",
  });
  const release = (): void => {
    activeNotifications.delete(notification);
  };
  notification.on("close", release);
  notification.on("failed", release);
  notification.on("click", () => {
    release();
    if (notificationGeneration !== notificationSessionGeneration) return;
    pendingUpdatePrompt = { config, update };
    focusMainWindow();
    void flushPendingUpdatePrompt();
  });
  rememberActiveNotification(notification);
  notification.show();
}

async function showManualStarRuntimeFollowUp(
  config: ShellConfig,
  shellVersion: string,
  starCheck: StarRuntimeCheckResult | null,
): Promise<void> {
  const plan = planManualStarRuntimeFollowUp({
    appName: APP_NAME,
    shellVersion,
    starCheck,
    pendingRestartVersion: deferredStarRestart.getPending()?.version ?? null,
  });
  if (plan.kind === "show-up-to-date") {
    await showMessageBox({
      type: "info",
      title: plan.title,
      message: plan.message,
      ...(plan.detail ? { detail: plan.detail } : {}),
      buttons: ["OK"],
    });
    return;
  }

  starRuntimeUpdatePromptOpen = true;
  try {
    if (plan.kind === "prompt-star-restart") {
      const { response } = await showMessageBox({
        type: "info",
        title: plan.title,
        message: plan.message,
        detail: plan.detail,
        buttons: ["Restart Star Now", "Later"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (response !== 0 || !isManagedStarRestartConfigCompatible(currentConfig, config)) return;
      const pending = deferredStarRestart.getPending();
      if (!pending) return;
      deferredStarRestart.cancel();
      const applied = await applyAutoUpdatedStarRuntime(pending).catch(() => "start-failed" as const);
      if (isQuitting || applied === "superseded") return;
      if (applied === "ready") {
        await showMessageBox({
          type: "info",
          title: `${APP_NAME} update`,
          message: `Star runtime updated to v${pending.version}.`,
          buttons: ["OK"],
        });
      } else {
        await showMessageBox({
          type: "error",
          title: `${APP_NAME} could not restart Star runtime`,
          message: `Star runtime v${pending.version} was installed but could not be started.`,
          detail: "You can retry from the Star status page or check for updates again.",
          buttons: ["OK"],
        });
      }
      return;
    }

    const { response } = await showMessageBox({
      type: "info",
      title: plan.title,
      message: plan.message,
      detail: plan.detail,
      buttons: ["Update and Restart Star", "Later"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (
      response !== 0 ||
      (currentConfig !== config && !isManagedStarRestartConfigCompatible(currentConfig, config)) ||
      starCheck?.status !== "update-available"
    ) {
      return;
    }

    const result = await installStarRuntimeFromStatus({
      showWindowProgress: true,
      prechecked: starCheck,
    });
    if (isQuitting || (!result.ok && result.error === STAR_CONFIG_CHANGED)) return;
    if (result.ok) {
      const { version } = result;
      notifyStarRuntimeAutoUpdated(version);
      await showMessageBox({
        type: "info",
        title: `${APP_NAME} update`,
        message: `Star runtime updated to v${version}.`,
        buttons: ["OK"],
      });
    } else {
      await showMessageBox({
        type: "error",
        title: result.filesInstalled
          ? `${APP_NAME} could not restart Star runtime`
          : `${APP_NAME} could not update Star runtime`,
        message: result.filesInstalled
          ? `Star runtime v${starCheck.version} was installed but could not be started.`
          : "Star runtime could not be downloaded or installed.",
        detail: result.filesInstalled
          ? "You can retry from the Star status page or check for updates again."
          : "Check for updates again to retry the download.",
        buttons: ["OK"],
      });
    }
  } finally {
    starRuntimeUpdatePromptOpen = false;
  }
}

async function runUpdateCheck(options: { manual: boolean }): Promise<void> {
  if (updateInProgress) {
    if (options.manual) {
      await showMessageBox({
        type: "info",
        title: `${APP_NAME} update`,
        message: "An update is already being downloaded.",
        buttons: ["OK"],
      });
    }
    return;
  }
  if (starInstallInProgress) {
    if (options.manual) {
      await showMessageBox({
        type: "info",
        title: `${APP_NAME} update`,
        message: "Star runtime is already being updated.",
        buttons: ["OK"],
      });
    }
    return;
  }
  if (checkInProgress || starRuntimeUpdatePromptOpen) return;
  checkInProgress = true;
  let postCheckAction: (() => Promise<void>) | null = null;

  try {
    const config = currentConfig;
    if (!config) {
      if (options.manual) {
        await showMessageBox({
          type: "info",
          title: `${APP_NAME} update`,
          message: "Set the server address in Server Settings before checking for updates.",
          buttons: ["OK"],
        });
      }
      return;
    }

    updateScheduler.markChecked();
    const result = await checkForUpdates({
      serverUrl: config.serverUrl,
      allowSelfSignedCert: config.allowSelfSignedCert,
      currentVersion: app.getVersion(),
      fetchImpl: getMainNetTransport().fetchText,
    });

    switch (result.status) {
      case "not-configured":
        if (availableUpdateVersion !== null || pendingUpdatePrompt !== null) {
          availableUpdateVersion = null;
          pendingUpdatePrompt = null;
          refreshTray();
        }
        if (options.manual) {
          await showMessageBox({
            type: "info",
            title: `${APP_NAME} update`,
            message: "No update feed is configured on this server.",
            buttons: ["OK"],
          });
        }
        return;

      case "error":
        if (options.manual) {
          await showMessageBox({
            type: "error",
            title: `${APP_NAME} update`,
            message: "Could not check for updates.",
            detail: result.error,
            buttons: ["OK"],
          });
        }
        return;

      case "up-to-date": {
        if (availableUpdateVersion !== null || pendingUpdatePrompt !== null) {
          availableUpdateVersion = null;
          pendingUpdatePrompt = null;
          refreshTray();
        }
        if (config !== currentConfig) return;
        if (!options.manual) {
          if (config.star?.enabled === true && (config.star.mode ?? "local") === "local") {
            postCheckAction = () => autoCheckAndUpdateStarRuntime("scheduled", result.status);
          }
          break;
        }

        const currentlyInstalled = (await readStarRuntimeCurrent(starRuntimeRoot())) !== null;
        const starCheck = canCheckManagedStarRuntimeUpdate(config, { currentlyInstalled })
          ? await checkConfiguredStarRuntimeUpdate(config)
          : null;
        postCheckAction = () =>
          showManualStarRuntimeFollowUp(config, result.currentVersion, starCheck);
        break;
      }

      case "unsupported-platform":
        if (options.manual) {
          await showMessageBox({
            type: "info",
            title: `${APP_NAME} update`,
            message: `Version ${result.latestVersion} is available, but this server has no package for ${result.targetKey}.`,
            buttons: ["OK"],
          });
        }
        return;

      case "update-available": {
        const update = result.update;
        if (availableUpdateVersion !== update.version) {
          availableUpdateVersion = update.version;
          refreshTray();
        }
        if (!options.manual && dismissedUpdateVersion === update.version) return;

        // Avoid popping a modal dialog while the window is hidden in the tray;
        // announce once via an OS banner and prompt when the user brings it back.
        const mainVisible =
          !!mainWindow &&
          !mainWindow.isDestroyed() &&
          mainWindow.isVisible() &&
          !mainWindow.isMinimized();
        if (!options.manual && !mainVisible) {
          pendingUpdatePrompt = { config, update };
          notifyBackgroundUpdateAvailable(config, update);
          return;
        }

        await promptForAvailableUpdate(config, update);
        return;
      }

      default:
        return;
    }
  } finally {
    checkInProgress = false;
  }

  const followUp = postCheckAction;
  if (followUp) {
    if (options.manual) {
      await followUp();
    } else {
      void followUp();
    }
  }
}

/**
 * A packaged build checks silently shortly after launch and repeats every few
 * hours (plus on system wake) so tray-resident sessions still discover updates.
 * Development checkouts stay quiet unless explicitly opted in.
 */
function scheduleStartupUpdateCheck(): void {
  if (!app.isPackaged && process.env.BAYCLAW_CHECK_UPDATES_ON_START !== "1") return;
  updateScheduler.start();
}

function stopUpdateScheduler(): void {
  updateScheduler.stop();
}

async function applyConfig(config: ShellConfig): Promise<void> {
  const previous = currentConfig;
  currentConfig = config;
  if (setupWindow && !setupWindow.isDestroyed()) setupWindow.close();
  setupWindow = null;

  if (previous?.star && config.star && previous.star.floatingEnabled !== config.star.floatingEnabled) {
    const before = { ...previous, star: { ...previous.star, floatingEnabled: undefined } };
    const after = { ...config, star: { ...config.star, floatingEnabled: undefined } };
    if (isDeepStrictEqual(before, after)) {
      refreshFloatingStarEntry();
      return;
    }
  }

  collabSpaceHostCache = "";
  collabSpaceHostPromise = null;

  // Banners and pending updates from the previous server must not carry over.
  notificationSessionGeneration += 1;
  notificationGate.reset();
  starNotificationGate.reset();
  starUnreadCount = 0;
  inboxOpenReadyContents.clear();
  unreadBadgeCounts.clear();
  availableUpdateVersion = null;
  pendingUpdatePrompt = null;
  if (config.star?.enabled) pendingStarUpgradePrompt = null;
  dismissedUpdateVersion = "";
  notifiedUpdateVersion = "";
  applyUnreadBadge();

  stopUpdateScheduler();

  // Tear down the previous runtime first so no stale view keeps reporting.
  stopUnifiedAuth();
  stopManagedCapabilities();
  stopStarMemoryMonitor();
  localAiProxy?.setAuthToken(null);
  await stopStarAndHerdr();
  starInstallProgress = null;
  starAvailableVersion = null;
  starAutoInstallAttempted = false;
  starAutoRetryCount = 0;
  starAutoHealAttachedAttempted = config.star?.mode === "attached";
  starStatus = {
    state: "stopped",
    mode: config.star?.mode ?? "local",
    entryUrl: null,
    workbenchPort: null,
    gatewayPort: null,
    instanceId: null,
    version: null,
  };
  destroyMainWindowPreservingState();

  await ensureLocalAiProxyStarted();
  await startOrReconcileNetd(config);
  startManagedCapabilities();
  startStarMemoryMonitor(config);
  const initialAuthUnlocked = await probeInitialBayClawAuth(config);
  createMainWindow(config, initialAuthUnlocked);
  refreshAppMenu();
  refreshTray();
  void ensureCollabSpaceHost();
  flushPendingProtocolPaths();

  if (!seedInProgress && (app.isPackaged || process.env.BAYCLAW_AUTO_SEED === "1")) {
    clearStartupSeedTimer();
    void runStartupAutoSeed();
  }
}

function registerIpcHandlers(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;

  nativeTheme.on("updated", applyChromeThemeToViews);
  ipcMain.on("shell:report-theme", (event, rawTheme: unknown) => {
    const theme = parseReportedShellTheme(rawTheme);
    if (!theme || event.senderFrame !== event.sender.mainFrame) return;
    if (isTrustedStarSender(event)) {
      reportedThemeByView.star = theme;
    } else if ([...bayclawTabViews.values()].some((view) => senderMatchesView(event.sender, view))) {
      bayclawTabThemes.set(event.sender, theme);
    } else {
      return;
    }
    applyChromeThemeToViews();
  });

  ipcMain.handle(
    "shell:open-local-path",
    async (
      event,
      rawPath: unknown,
      rawOptions?: unknown,
    ): Promise<OpenLocalPathResult> => {
      const config = currentConfig;
      if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
        return { ok: false, reason: "untrusted_origin" };
      }
      // The web UI sets allowNasMount: false for workspaces that keep their
      // shared directory off the NAS. An empty trusted host makes the opener
      // treat the path as local, and skips resolving the host over the network.
      const allowNasMount = !(
        typeof rawOptions === "object" &&
        rawOptions !== null &&
        (rawOptions as OpenLocalPathOptions).allowNasMount === false
      );
      const trustedHost = allowNasMount
        ? config.collabSpaceHostOverride?.trim() || (await ensureCollabSpaceHost())
        : "";
      return openNasPathSafely(rawPath, {
        source: "ipc",
        trustedHost,
        networkState: currentNetworkTransportState(),
      });
    },
  );

  ipcMain.handle(
    "shell:open-external",
    async (event, rawUrl: unknown): Promise<{ ok: boolean }> => {
      const config = currentConfig;
      if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
        return { ok: false };
      }
      if (typeof rawUrl !== "string") return { ok: false };
      return { ok: await openExternalSafely(rawUrl) };
    },
  );

  ipcMain.on("shell:open-tab", (event, rawPath: unknown, rawOptions: unknown) => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      return;
    }
    if (!event.sender || event.sender === setupWindow?.webContents) return;
    if (!bayclawAuthUnlocked || !bayclawTabs) return;
    if (typeof rawPath !== "string") return;
    const safePath = normalizeSafeNavigationPath(rawPath);
    if (!safePath) return;

    const opts: OpenTabOptions = {};
    if (rawOptions && typeof rawOptions === "object" && !Array.isArray(rawOptions)) {
      const record = rawOptions as Record<string, unknown>;
      if (typeof record.title === "string") opts.title = record.title;
      if (typeof record.activate === "boolean") opts.activate = record.activate;
      if (typeof record.dedupe === "boolean") opts.dedupe = record.dedupe;
    }
    openBayClawTab(safePath, opts);
  });

  ipcMain.handle("shell:download-url", (event, rawUrl: unknown): void => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      throw new Error("Untrusted origin");
    }
    const started = downloadUrlSafely(event.sender, rawUrl, config.serverUrl);
    if (!started) throw new Error("Invalid download URL");
  });

  ipcMain.on("shell:show-notification", (event, value: unknown) => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      return;
    }
    if (!event.sender || event.sender === setupWindow?.webContents) return;
    const payload = parseNativeNotificationPayload(value);
    if (!payload || !Notification.isSupported()) return;

    // Record suppression in the shared gate so another window cannot retry it.
    const suppressed = foregroundWindowViewingDestination(payload, config.serverUrl);
    if (!notificationGate.shouldShow(payload.itemId, suppressed)) return;
    showNativeNotification(payload, config.serverUrl);
  });

  ipcMain.on("shell:set-unread-badge", (event, rawCount: unknown) => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      return;
    }
    if (!event.sender || event.sender === setupWindow?.webContents) return;
    unreadBadgeCounts.set(event.sender, normalizeBadgeCount(rawCount));
    applyUnreadBadge();
    broadcastBadgeSummary();
  });

  ipcMain.handle("shell:get-window-foreground", (event): boolean => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      return false;
    }
    if (isBayClawTabWebContents(event.sender)) {
      return (
        event.sender === bayclawContents() &&
        activeView === "bayclaw" &&
        windowForeground(mainWindow)
      );
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win === setupWindow || win === mainWindow) return false;
    return windowForeground(win);
  });

  ipcMain.on("shell:inbox-open-ready", (event, ready: unknown) => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      return;
    }
    if (!event.sender || event.sender === setupWindow?.webContents) return;
    if (ready === true) inboxOpenReadyContents.add(event.sender);
    else inboxOpenReadyContents.delete(event.sender);
  });

  ipcMain.on("shell:navigate-path-ready", (event, ready: unknown) => {
    const config = currentConfig;
    if (!config || !isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl)) {
      return;
    }
    if (!event.sender || event.sender === setupWindow?.webContents) return;
    if (ready === true) navigatePathReadyContents.add(event.sender);
    else navigatePathReadyContents.delete(event.sender);
  });

  ipcMain.handle("shell:get-info", (event): ShellInfo => {
    const config = currentConfig;
    const trusted =
      !!config && isTrustedWebOrigin(event.senderFrame?.url, config.serverUrl);
    return {
      name: "bayclaw-desktop-shell",
      version: app.getVersion(),
      platform: process.platform,
      serverUrl: trusted ? (config?.serverUrl ?? "") : "",
      collabSpaceHost: trusted ? effectiveCollabSpaceHost() : "",
    };
  });

  ipcMain.handle("shell:setup-get", (event): ShellConfig | null => {
    if (!isTrustedSetupSender(event)) return null;
    if (!currentConfig) return null;
    return { ...currentConfig };
  });

  ipcMain.handle(
    "shell:setup-save",
    async (event, payload: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedSetupSender(event)) {
        return { ok: false, error: "This window may not change the configuration." };
      }
      const validated = validateShellConfigPayload(payload);
      if (!validated.ok) {
        return { ok: false, error: validated.error };
      }
      try {
        const configToSave: ShellConfig =
          validated.config.star &&
          validated.config.star.capabilities === undefined &&
          currentConfig?.star?.capabilities
            ? {
                ...validated.config,
                star: {
                  ...validated.config.star,
                  capabilities: { ...currentConfig.star.capabilities },
                },
              }
            : validated.config;
        const saved = await saveShellConfig(configPath(), configToSave);
        await applyConfig(saved);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "shell:setup-detect-star",
    async (event) => {
      if (!isTrustedSetupSender(event)) {
        return {
          found: false,
          instanceDir: "",
          instanceId: null,
          version: null,
          workbenchPort: null,
          gatewayPort: null,
          running: false,
          entryUrl: null,
        };
      }
      return detectExistingHelixHelm({});
    },
  );

  ipcMain.handle("shell:setup-check-star", async (event) => {
    if (!isTrustedSetupSender(event)) {
      return { ok: false, status: "error", error: "This window may not check the runtime." };
    }
    const config = currentConfig;
    if (!config) {
      return { ok: false, status: "error", error: "No server is configured yet." };
    }
    const result = await checkConfiguredStarRuntimeUpdate(config);
    if (result.status === "error") {
      return { ok: false, status: result.status, error: result.error };
    }
    const canRollback = await canRollbackStarRuntime(starRuntimeRoot(), { dataDir: resolveManagedStarDataDir() }).catch(
      () => false,
    );
    if (result.status === "up-to-date") {
      return {
        ok: true,
        status: result.status,
        currentVersion: result.currentVersion,
        latestVersion: result.latestVersion,
        version: result.latestVersion,
        canInstall: false,
        canRollback,
      };
    }
    if (result.status === "unsupported-platform") {
      return {
        ok: true,
        status: result.status,
        latestVersion: result.latestVersion,
        targetKey: result.targetKey,
        canInstall: false,
        canRollback,
      };
    }
    if (result.status === "incompatible-shell") {
      return {
        ok: true,
        status: result.status,
        latestVersion: result.latestVersion,
        minShellVersion: result.minShellVersion,
        shellVersion: result.shellVersion,
        canInstall: false,
        canRollback,
      };
    }
    return {
      ok: true,
      status: result.status,
      currentVersion: result.currentVersion,
      latestVersion: result.version,
      version: result.version,
      notes: result.notes,
      canInstall: true,
      canRollback,
    };
  });

  ipcMain.handle("shell:setup-install-star", async (event) => {
    if (!isTrustedSetupSender(event)) {
      return { ok: false, error: "This window may not install the runtime." };
    }
    return installStarRuntimeFromStatus();
  });

  ipcMain.handle("shell:setup-rollback-star", async (event) => {
    if (!isTrustedSetupSender(event)) {
      return { ok: false, error: "This window may not roll back the runtime." };
    }
    return rollbackStarRuntimeFromStatus();
  });

  // Local Star status page: every channel is gated on the exact view.
  ipcMain.handle("star-status:get", async (event): Promise<StarStatusSnapshot | null> => {
    if (!isTrustedStarStatusSender(event)) return null;
    return buildStarStatusSnapshot();
  });

  ipcMain.handle("star-status:install", async (event) => {
    if (!isTrustedStarStatusSender(event)) {
      return { ok: false, error: "This view may not install the runtime." };
    }
    return installStarRuntimeFromStatus();
  });

  ipcMain.handle("star-status:attach", async (event) => {
    if (!isTrustedStarStatusSender(event)) {
      return { ok: false, error: "This view may not attach the runtime." };
    }
    return attachExistingStar();
  });

  ipcMain.handle("star-status:use-local", async (event) => {
    if (!isTrustedStarStatusSender(event)) {
      return { ok: false, error: "This view may not switch the runtime mode." };
    }
    return useLocalStarRuntime();
  });

  ipcMain.handle("star-status:retry", async (event) => {
    if (!isTrustedStarStatusSender(event)) {
      return { ok: false, error: "This view may not restart the runtime." };
    }
    starAutoRetryCount = 0;
    const generation = await restartStar();
    if (isQuitting || generation !== starEntryGeneration) {
      return { ok: false, error: STAR_CONFIG_CHANGED };
    }
    return starStatus.state === "running" ? { ok: true } : { ok: false, error: STAR_START_FAILED };
  });

  ipcMain.handle("star-status:rollback", async (event) => {
    if (!isTrustedStarStatusSender(event)) {
      return { ok: false, error: "This view may not roll back the runtime." };
    }
    return rollbackStarRuntimeFromStatus();
  });

  ipcMain.handle("star-status:open-bayclaw", (event): void => {
    if (!isTrustedStarStatusSender(event)) return;
    setActiveView("bayclaw");
  });

  ipcMain.handle("star-status:open-settings", (event): void => {
    if (!isTrustedStarStatusSender(event)) return;
    void showSetupWindow({ section: "star" });
  });

  ipcMain.handle(
    "star-status:get-unified-auth",
    (event): UnifiedAuthSnapshot => {
      if (!isTrustedStarStatusSender(event)) return emptyUnifiedAuthSnapshot();
      return unifiedAuthSnapshot();
    },
  );

  ipcMain.handle(
    "star-status:sync-unified-auth",
    async (event): Promise<UnifiedAuthSnapshot> => {
      if (!isTrustedStarStatusSender(event) || !unifiedAuth) {
        return emptyUnifiedAuthSnapshot();
      }
      return unifiedAuth.syncFromSession({ force: true });
    },
  );

  ipcMain.handle("star-status:open-team-login", (event): void => {
    if (!isTrustedStarStatusSender(event)) return;
    openTeamLogin();
  });

  // BayClaw multi-tab bar bridge: reachable only from the local tab bar view.
  ipcMain.handle("bayclaw-tabs:get-state", (event): BayClawTabBarState => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) {
      return {
        tabs: [],
        activeTabId: null,
        canGoBack: false,
        canGoForward: false,
        canReopenClosed: false,
      };
    }
    return getBayClawTabBarState();
  });

  ipcMain.handle("bayclaw-tabs:open-link", (event, rawInput: unknown, options?: { newTab?: unknown }) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return { ok: false };
    return openBayClawLinkInput(rawInput, { newTab: options?.newTab === true });
  });

  ipcMain.handle("bayclaw-tabs:copy-share-link", (event) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return { ok: false };
    return copyBayClawShareLink();
  });

  ipcMain.on("bayclaw-tabs:activate", (event, rawTabId: unknown) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    if (typeof rawTabId !== "string" || !rawTabId) return;
    activateBayClawTab(rawTabId);
  });

  ipcMain.on("bayclaw-tabs:close", (event, rawTabId: unknown) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    if (typeof rawTabId !== "string" || !rawTabId) return;
    closeBayClawTab(rawTabId);
  });

  ipcMain.on("bayclaw-tabs:new", (event) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    newBayClawTab();
  });

  ipcMain.on("bayclaw-tabs:move", (event, rawTabId: unknown, rawToIndex: unknown) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    if (typeof rawTabId !== "string" || !rawTabId) return;
    if (typeof rawToIndex !== "number" || !Number.isFinite(rawToIndex)) return;
    if (bayclawTabs?.moveTab(rawTabId, rawToIndex)) {
      broadcastBayClawTabBarState();
      schedulePersistBayClawTabs();
    }
  });

  ipcMain.on("bayclaw-tabs:context-menu", (event, rawTabId: unknown) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    if (typeof rawTabId !== "string" || !rawTabId) return;
    showBayClawTabContextMenu(rawTabId);
  });

  ipcMain.on("bayclaw-tabs:go-back", (event) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    const contents = bayclawContents();
    if (contents && !contents.isDestroyed()) {
      if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      contents.focus();
    }
  });

  ipcMain.on("bayclaw-tabs:go-forward", (event) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    const contents = bayclawContents();
    if (contents && !contents.isDestroyed()) {
      if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
      contents.focus();
    }
  });

  ipcMain.on("bayclaw-tabs:reload", (event) => {
    if (!senderMatchesView(event.sender, bayclawTabBarView)) return;
    const contents = bayclawContents();
    if (contents && !contents.isDestroyed()) {
      contents.reload();
      contents.focus();
    }
  });

  // Rail bridge: reachable only from the local rail view.
  ipcMain.handle("chrome:get-state", (event): ShellViewBadgeSummary => {
    if (!senderMatchesView(event.sender, railView)) {
      return {
        activeView: "bayclaw",
        starEnabled: false,
        starState: "stopped",
        bayclawUnread: 0,
        starUnread: 0,
        activeAgentCount: 0,
        blockedAgentCount: 0,
      };
    }
    return badgeSummary();
  });

  ipcMain.handle(
    "chrome:select-view",
    (event, rawView: unknown): void => {
      if (!senderMatchesView(event.sender, railView)) return;
      if (rawView === "star" || rawView === "bayclaw") {
        setActiveView(rawView);
      }
    },
  );

  ipcMain.handle("chrome:open-settings", (event, section?: unknown): void => {
    if (!senderMatchesView(event.sender, railView) || event.senderFrame !== event.sender.mainFrame) return;
    if (section === undefined) {
      void showSetupWindow();
    } else if (section === "account" || section === "star" || section === "permissions" || section === "network") {
      void showSetupWindow({ section });
    }
  });

  // The rail account entry opens login when signed out, else the Account section in Settings.
  ipcMain.handle("chrome:open-account", (event): void => {
    if (!senderMatchesView(event.sender, railView) || event.senderFrame !== event.sender.mainFrame) return;
    if (unifiedAuthSnapshot().status === "signed_in") {
      void showSetupWindow({ section: "account" });
      return;
    }
    openTeamLogin();
  });

  ipcMain.handle("setup:get-system-permissions", (event) => {
    if (!isTrustedSetupSender(event)) return null;
    return systemPermissions.getSnapshot();
  });
  ipcMain.handle("setup:request-permission", (event, id: unknown) => {
    if (!isTrustedSetupSender(event)) return null;
    return systemPermissions.requestPermission(id);
  });
  ipcMain.handle("setup:test-permission", (event, id: unknown) => {
    if (!isTrustedSetupSender(event)) return null;
    return systemPermissions.testPermission(id);
  });
  ipcMain.handle("setup:open-permission-settings", (event, id: unknown) => {
    if (!isTrustedSetupSender(event)) return null;
    return systemPermissions.openPermissionSettings(id);
  });

  // Settings: read and manage the unified account.
  ipcMain.handle(
    "setup:get-unified-auth",
    (event): UnifiedAuthSnapshot => {
      if (!isTrustedSetupSender(event)) return emptyUnifiedAuthSnapshot();
      return unifiedAuthSnapshot();
    },
  );

  ipcMain.handle(
    "setup:sync-unified-auth",
    async (event): Promise<UnifiedAuthSnapshot> => {
      if (!isTrustedSetupSender(event) || !unifiedAuth) {
        return emptyUnifiedAuthSnapshot();
      }
      return unifiedAuth.syncFromSession({ force: true });
    },
  );

  ipcMain.handle(
    "setup:unlink-unified-auth",
    async (event): Promise<UnifiedAuthSnapshot> => {
      if (!isTrustedSetupSender(event) || !unifiedAuth) {
        return emptyUnifiedAuthSnapshot();
      }
      const pat = await unifiedAuth.getActivePat().catch(() => null);
      await revokeTunnelBestEffort(pat);
      return unifiedAuth.unlinkDevice();
    },
  );

  ipcMain.handle(
    "setup:get-network-status",
    (event): NetworkTransportSnapshot => {
      if (!isTrustedSetupSender(event)) {
        return defaultNetworkTransportSnapshot({ state: "disabled" });
      }
      return currentNetworkTransportSnapshot();
    },
  );

  ipcMain.handle(
    "setup:probe-network",
    async (event): Promise<NetworkTransportSnapshot> => {
      if (!isTrustedSetupSender(event)) {
        return defaultNetworkTransportSnapshot({ state: "disabled" });
      }
      if (!netdSupervisor) {
        return currentNetworkTransportSnapshot();
      }
      return netdSupervisor.probeNow();
    },
  );

  ipcMain.handle("setup:open-team-login", (event): void => {
    if (!isTrustedSetupSender(event)) return;
    openTeamLogin();
  });

  ipcMain.handle("setup:get-star-memory", (event): StarMemorySnapshot | null => {
    if (!isTrustedSetupSender(event)) return null;
    return starMemoryMonitor?.getSnapshot() ?? null;
  });
  ipcMain.handle("setup:probe-star-memory", (event) =>
    requireStarMemoryMonitor(event).probeNow(),
  );
  ipcMain.handle("setup:rebuild-star-memory-index", (event) =>
    requireStarMemoryMonitor(event).rebuildIndex(),
  );
  ipcMain.handle("setup:install-star-memory-agents", (event, agentIds: unknown) =>
    requireStarMemoryMonitor(event).installAgents(parseStarMemoryAgentIds(agentIds)),
  );
  ipcMain.handle("setup:uninstall-star-memory-agents", (event, agentIds: unknown) =>
    requireStarMemoryMonitor(event).uninstallAgents(parseStarMemoryAgentIds(agentIds)),
  );

  // Settings: inspect, refresh, and toggle managed vs. BYOK Star capabilities.
  // Strictly scoped to setupWindow; never exposed to the remote bayclawView.
  ipcMain.handle(
    "setup:get-managed-capabilities",
    (event): ManagedCapabilitiesSnapshot => {
      if (!isTrustedSetupSender(event)) return emptyManagedCapabilitiesSnapshot();
      return managedCapabilitiesSnapshot();
    },
  );

  ipcMain.handle(
    "setup:refresh-managed-capabilities",
    async (event): Promise<ManagedCapabilitiesSnapshot> => {
      if (!isTrustedSetupSender(event)) return emptyManagedCapabilitiesSnapshot();
      if (!managedCapabilities) {
        if (currentConfig) {
          await ensureLocalAiProxyStarted();
          startManagedCapabilities();
        }
        return managedCapabilitiesSnapshot();
      }
      return managedCapabilities.refresh();
    },
  );

  ipcMain.handle(
    "setup:set-managed-capabilities",
    async (event, rawPatch: unknown): Promise<ManagedCapabilitiesSnapshot> => {
      if (!isTrustedSetupSender(event)) return emptyManagedCapabilitiesSnapshot();
      const patch: Partial<StarCapabilitiesConfig> = {};
      if (rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch)) {
        const record = rawPatch as Record<string, unknown>;
        if (record.llm === "managed" || record.llm === "byok") {
          patch.llm = record.llm;
        }
        if (record.embedding === "managed" || record.embedding === "byok") {
          patch.embedding = record.embedding;
        }
        if (record.webSearch === "managed" || record.webSearch === "byok") {
          patch.webSearch = record.webSearch;
        }
        if (record.imageGen === "managed" || record.imageGen === "byok") {
          patch.imageGen = record.imageGen;
        }
      }
      if (!managedCapabilities) {
        if (currentConfig) {
          await ensureLocalAiProxyStarted();
          startManagedCapabilities();
        }
        if (!managedCapabilities) return emptyManagedCapabilitiesSnapshot();
      }
      return managedCapabilities.setCapabilitiesMode(patch);
    },
  );

  // Star bridge: reachable only from the Star view on a trusted Star origin.
  ipcMain.handle(
    "star:open-local-path",
    async (event, rawPath: unknown): Promise<OpenLocalPathResult> => {
      const frame = event.senderFrame;
      const { workbenchPort } = starStatus;
      if (
        !frame || frame !== event.sender.mainFrame ||
        workbenchPort === null || !isTrustedStarSender(event) ||
        !isTrustedStarOrigin(frame.url, [`http://127.0.0.1:${workbenchPort}`])
      ) {
        return { ok: false, reason: "untrusted_origin" };
      }
      return openStarLocalPath(rawPath);
    },
  );
  ipcMain.handle("star:open-system-permissions", async (event) => {
    if (!isTrustedStarSender(event)) return { ok: false };
    await showSetupWindow({ section: "permissions" });
    return { ok: true };
  });
  ipcMain.handle("star:get-computer-control-permissions", (event) => {
    if (!isTrustedStarSender(event)) throw new Error("Untrusted Star sender.");
    return systemPermissions.checkComputerControlPermissions();
  });
  ipcMain.handle("star:open-system-permission", async (event, id: unknown) => {
    if (!isTrustedStarSender(event) || (id !== "accessibility" && id !== "screen_recording")) {
      return { ok: false };
    }
    const { ok } = await systemPermissions.openPermissionSettings(id).catch(() => ({ ok: false }));
    if (ok) return { ok: true };
    await showSetupWindow({ section: "permissions" });
    return { ok: true };
  });
  ipcMain.handle("star:get-wechat-disk-access-hint", (event) => {
    if (!isTrustedStarSender(event)) {
      return {
        platform: process.platform,
        wechatInstalled: false,
        readable: true,
        needsPermission: false,
        message: "",
      };
    }
    return systemPermissions.checkWechatDiskAccess();
  });
  ipcMain.handle("star:window-attention-get", (event): StarWindowAttention => ({
    attended: isTrustedStarSender(event) && activeView === "star" && windowForeground(mainWindow),
  }));
  installStarVoiceIpc({
    bridge: starVoiceBridge,
    micPermission,
    isTrustedStarSender,
    floating: starFloating,
    getAvailability: () => getStarVoiceAvailability(
      managedCapabilitiesSnapshot(),
      starVoiceBridge.hasAuthToken(),
      currentNetworkTransportState() === "offline" || !net.isOnline(),
    ),
  });

  ipcMain.handle(
    "star:open-team-url",
    (event, rawUrl: unknown): { ok: boolean } => {
      const config = currentConfig;
      if (!config || !isTrustedStarSender(event)) return { ok: false };
      if (typeof rawUrl !== "string" || !isTrustedWebOrigin(rawUrl, config.serverUrl)) {
        return { ok: false };
      }
      setActiveView("bayclaw");
      void bayclawContents()?.loadURL(rawUrl).catch(() => undefined);
      return { ok: true };
    },
  );

  ipcMain.handle(
    "star:open-team-path",
    (event, rawPath: unknown): { ok: boolean } => {
      const config = currentConfig;
      if (!config || !isTrustedStarSender(event)) return { ok: false };
      if (typeof rawPath !== "string" || !rawPath.trim()) return { ok: false };
      const cleaned = rawPath.trim().replace(/^\/+/, "");
      if (cleaned.split("/").includes("..")) return { ok: false };
      let target: string;
      try {
        target = new URL(
          cleaned,
          `${config.serverUrl.replace(/\/+$/, "")}/`,
        ).toString();
      } catch {
        return { ok: false };
      }
      if (!isTrustedWebOrigin(target, config.serverUrl)) return { ok: false };
      setActiveView("bayclaw");
      void bayclawContents()?.loadURL(target).catch(() => undefined);
      return { ok: true };
    },
  );

  ipcMain.handle("star:get-status", (event): StarRuntimeStatus => {
    if (!isTrustedStarSender(event)) {
      return {
        state: "stopped",
        mode: "local",
        entryUrl: null,
        workbenchPort: null,
        gatewayPort: null,
        instanceId: null,
        version: null,
      };
    }
    return starSupervisor?.getStatus() ?? starStatus;
  });

  ipcMain.handle("star:get-local-agents", (event) => {
    if (!isTrustedStarSender(event)) return null;
    return localAgents;
  });

  ipcMain.handle(
    "star:get-local-agent-cards",
    (event): StarLocalAgentCardSummary[] => {
      if (!isTrustedStarSender(event)) return [];
      return buildStarLocalAgentCards();
    },
  );

  ipcMain.handle(
    "star:open-local-agent-drawer",
    (event, rawAddressOrName: unknown): { ok: boolean } => {
      if (!isTrustedStarSender(event)) return { ok: false };
      if (typeof rawAddressOrName !== "string" || !rawAddressOrName.trim()) {
        return { ok: false };
      }
      const target = rawAddressOrName.trim();
      if (target.length > 128) return { ok: false };
      openDrawerForTask(target);
      return { ok: true };
    },
  );

  ipcMain.on("star:show-notification", (event, value: unknown) => {
    if (!isTrustedStarSender(event)) return;
    const payload = parseStarNotificationPayload(value);
    if (!payload || !Notification.isSupported()) return;

    const entryUrl = resolveStarUiEntryUrl();
    const currentStarUrl =
      starView && !starView.webContents.isDestroyed()
        ? starView.webContents.getURL()
        : "";
    const suppressed =
      activeView === "star" &&
      windowForeground(mainWindow) &&
      isViewingStarNotificationDestination(currentStarUrl, payload, entryUrl);
    if (!starNotificationGate.shouldShow(payload.id, suppressed)) return;

    starUnreadCount += 1;
    applyUnreadBadge();
    broadcastBadgeSummary();

    const notificationGeneration = notificationSessionGeneration;
    const notification = new Notification({
      title: payload.title,
      body: payload.body,
    });
    const release = (): void => {
      activeNotifications.delete(notification);
    };
    notification.on("close", release);
    notification.on("failed", release);
    notification.on("click", () => {
      release();
      if (notificationGeneration !== notificationSessionGeneration) return;
      focusMainWindow();
      setActiveView("star");
      starUnreadCount = 0;
      applyUnreadBadge();
      broadcastBadgeSummary();

      if (payload.todoId) {
        void openStarTodo(
          { todoId: payload.todoId, todoSource: payload.todoSource },
          notificationGeneration,
        );
        return;
      }

      if (!payload.sessionKey) return;
      const liveEntryUrl = resolveStarUiEntryUrl() ?? entryUrl;
      const fallbackPath = buildStarSessionPath(payload.sessionKey, payload.agentId);
      const targetUrl = liveEntryUrl
        ? buildStarSessionUrl(liveEntryUrl, payload.sessionKey, payload.agentId)
        : null;
      let targetPath = fallbackPath;
      if (targetUrl) {
        try {
          const parsedTarget = new URL(targetUrl);
          targetPath = `${parsedTarget.pathname}${parsedTarget.search}${parsedTarget.hash}`;
        } catch {
          targetPath = fallbackPath;
        }
      }

      if (starView && !starView.webContents.isDestroyed()) {
        const starCurrentUrl = starView.webContents.getURL();
        if (
          liveEntryUrl &&
          targetPath &&
          isSameServerOrigin(starCurrentUrl, liveEntryUrl)
        ) {
          starView.webContents.send("star:navigate-session-path", targetPath);
        } else if (targetUrl) {
          void starView.webContents.loadURL(targetUrl).catch(() => undefined);
        }
      }
    });
    rememberActiveNotification(notification);
    notification.show();

    if (process.platform === "win32" && !windowForeground(mainWindow)) {
      mainWindow?.flashFrame(true);
    }
  });

  ipcMain.on("star:set-unread-badge", (event, rawCount: unknown) => {
    if (!isTrustedStarSender(event)) return;
    starUnreadCount = normalizeBadgeCount(rawCount);
    applyUnreadBadge();
    broadcastBadgeSummary();
  });

  ipcMain.handle("star:get-cli-link-status", async (event) => {
    if (!isTrustedStarSender(event)) return null;
    const config = currentConfig;
    if (!config) return null;
    return inspectStarCliLink({
      serverUrl: config.serverUrl,
      instanceId: starStatus.instanceId,
      profileName: starProfileName(),
    });
  });

  ipcMain.handle("star:link-team-cli", async (event) => {
    if (!isTrustedStarSender(event)) {
      return { ok: false, error: "Untrusted Star origin." };
    }
    await linkStarToTeamWorkspace();
    return { ok: true };
  });

  ipcMain.handle(
    "star:get-unified-auth",
    (event): UnifiedAuthSnapshot | null => {
      if (!isTrustedStarSender(event)) return null;
      return unifiedAuthSnapshot();
    },
  );

  ipcMain.handle(
    "star:sync-unified-auth",
    async (event): Promise<UnifiedAuthSnapshot | null> => {
      if (!isTrustedStarSender(event) || !unifiedAuth) return null;
      return unifiedAuth.syncFromSession({ force: true });
    },
  );

  ipcMain.handle("star:open-team-login", (event): void => {
    if (!isTrustedStarSender(event)) return;
    openTeamLogin();
  });

  ipcMain.handle(
    "star:open-native-console",
    async (
      event,
      rawOptions?: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Native console bridge is unavailable." };
      }

      let rawRoute: unknown;
      let inView = false;
      if (typeof rawOptions === "string") {
        rawRoute = rawOptions;
      } else if (rawOptions && typeof rawOptions === "object" && !Array.isArray(rawOptions)) {
        const record = rawOptions as Record<string, unknown>;
        rawRoute = record.route;
        inView = record.inView === true;
      } else if (rawOptions !== undefined && rawOptions !== null) {
        return { ok: false, error: "Invalid native console options." };
      }

      const validated = validateNativeConsoleRoute(rawRoute);
      if (!validated.ok) {
        return { ok: false, error: validated.error };
      }

      let baseUrl = lastNativeConsoleUrl;
      const generation = starEntryGeneration;
      const token = starSupervisor?.getHostAuthToken() ?? null;
      if (token && starStatus.mode === "local" && starStatus.workbenchPort !== null) {
        const workbenchOrigin = `http://127.0.0.1:${starStatus.workbenchPort}`;
        const authSnapshot = unifiedAuth?.getSnapshot();
        const ownerIdentity: StarOwnerIdentity | undefined =
          authSnapshot?.status === "signed_in" && authSnapshot.user
            ? {
                userId: authSnapshot.user.id,
                email: authSnapshot.user.email,
                displayName: authSnapshot.user.name,
              }
            : undefined;
        const handshake = await requestHostHandshake(
          workbenchOrigin,
          token,
          undefined,
          undefined,
          ownerIdentity,
        );
        if (generation !== starEntryGeneration) return { ok: false, error: "Star runtime changed." };
        if (handshake.ok) {
          baseUrl = handshake.browserUrl;
          lastNativeConsoleUrl = handshake.browserUrl;
          if (inView) {
            const cookiesApplied = await applyStarHandshakeCookies(handshake.setCookies, workbenchOrigin);
            if (generation !== starEntryGeneration) return { ok: false, error: "Star runtime changed." };
            setStarEntry(handshake.starUiUrl, cookiesApplied);
          } else if ((handshake.starUiUrl ?? null) !== lastStarUiUrl) {
            setStarEntry(handshake.starUiUrl, false);
          }
        }
      }
      if (!baseUrl && starStatus.workbenchPort !== null) {
        baseUrl = `http://127.0.0.1:${starStatus.workbenchPort}`;
      }

      const targetUrl = baseUrl
        ? buildNativeConsoleUrl(baseUrl, validated.route)
        : null;
      if (!targetUrl) {
        return { ok: false, error: "Native console URL is unavailable." };
      }

      if (inView) {
        if (!starView || starView.webContents.isDestroyed()) {
          return { ok: false, error: "Star view is unavailable." };
        }
        try {
          await starView.webContents.loadURL(targetUrl);
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }

      const opened = await openExternalSafely(targetUrl);
      return opened
        ? { ok: true }
        : { ok: false, error: "Failed to open native console." };
    },
  );

  ipcMain.handle(
    "star:return-to-star-ui",
    async (event): Promise<{ ok: boolean }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false };
      }
      if (!lastStarUiUrl || !starView || starView.webContents.isDestroyed()) {
        return { ok: false };
      }
      try {
        await starView.webContents.loadURL(lastStarUiUrl);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
  );

  const emptyMonitorSnapshot = (): MonitorSnapshot => ({
    herdrAvailable: false,
    herdrAppAvailable: false,
    agents: [],
    terminals: [],
  });

  const emptyActivityBarSnapshot = (): ActivityBarSnapshot => ({
    visible: false,
    drawerOpen: false,
    drawerAddress: null,
    activeCount: 0,
    blockedCount: 0,
    recentCompletedCount: 0,
    primaryTask: null,
    tasks: [],
    latestLine: "",
  });

  const invalidSpecResult = (error: string): LocalRunSpecResult => ({
    ok: false,
    runId: "",
    runDir: "",
    specExists: false,
    specPath: "",
    specContent: "",
    artifacts: [],
    error,
  });

  const sanitizeLines = (rawLines: unknown): number | undefined => {
    if (typeof rawLines !== "number" || !Number.isFinite(rawLines)) return undefined;
    const clamped = Math.floor(rawLines);
    if (clamped < 10) return 10;
    if (clamped > 2000) return 2000;
    return clamped;
  };

  const revealAllowedExecutionPath = async (
    rawPath: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (typeof rawPath !== "string" || !rawPath.trim() || !path.isAbsolute(rawPath)) {
      return { ok: false, error: "Invalid target path." };
    }
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(rawPath);
    } catch {
      return { ok: false, error: "Target path does not exist." };
    }

    let allowed = isPathWithinRunsRoot(realTarget);
    if (!allowed) {
      const terminals = herdrBridge?.getTerminals() ?? [];
      for (const terminal of terminals) {
        if (!terminal.cwd || !path.isAbsolute(terminal.cwd)) continue;
        try {
          if (fs.realpathSync(terminal.cwd) === realTarget) {
            allowed = true;
            break;
          }
        } catch {
          // Ignore disappeared working directories.
        }
      }
    }
    if (!allowed) {
      return {
        ok: false,
        error: "Path is outside allowed run and workspace directories.",
      };
    }

    try {
      const stats = fs.statSync(realTarget);
      if (stats.isDirectory()) {
        const err = await shell.openPath(realTarget);
        return err ? { ok: false, error: err } : { ok: true };
      }
      shell.showItemInFolder(realTarget);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const writeManualRunSpec = (
    runId: string,
    meta: { title: string; agentId: string; cwd: string; prompt: string },
  ): void => {
    const runDir = resolveRunDir(runId);
    if (!runDir) return;
    try {
      fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
      const lines = [
        `# ${meta.title}`,
        "",
        `- Run ID: \`${runId}\``,
        `- Agent: \`${meta.agentId}\``,
        `- Working Directory: \`${meta.cwd}\``,
        `- Created At: ${new Date().toISOString()}`,
        "",
        "## Goal",
        "",
        meta.prompt,
        "",
      ];
      fs.writeFileSync(path.join(runDir, "spec.md"), lines.join("\n"), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // Best-effort spec record; never block task launch.
    }
  };

  const dispatchManualExecutionTask = async (
    rawRequest: unknown,
  ): Promise<{ ok: boolean; address?: string; error?: string }> => {
    if (!herdrBridge || !herdrBridge.isAvailable()) {
      return { ok: false, error: "herdr-core 未连接，无法发起本机任务。" };
    }
    if (!rawRequest || typeof rawRequest !== "object" || Array.isArray(rawRequest)) {
      return { ok: false, error: "Invalid dispatch request." };
    }
    const req = rawRequest as Partial<ManualDispatchRequest>;
    const agentId = typeof req.agentId === "string" ? req.agentId.trim() : "";
    if (!agentId) {
      return { ok: false, error: "请选择执行 Agent。" };
    }

    if (agentId === "self-check") {
      const runId = `self-check-${Date.now().toString(36)}`;
      const title =
        typeof req.title === "string" && req.title.trim()
          ? req.title.trim().slice(0, 120)
          : "hc 连通性自检";
      const cwd = os.homedir();
      // Static argv with zero user interpolation; stays working ~2s so all three UI layers transition visibly.
      const argv =
        process.platform === "win32"
          ? [
              "cmd.exe",
              "/c",
              "echo [BayClaw 自检] hc 通道连接正常 && ping -n 3 127.0.0.1 >nul && echo [BayClaw 自检] 本机执行监控联调通过",
            ]
          : [
              "/bin/sh",
              "-c",
              "printf '[BayClaw 自检] hc 通道连接正常\\n'; sleep 2; printf '[BayClaw 自检] 本机执行监控联调通过\\n'",
            ];
      writeManualRunSpec(runId, {
        title,
        agentId: "self-check",
        cwd,
        prompt: "运行 BayClaw 与 herdr-core (hc) 本地执行监控链路自检。",
      });
      try {
        const { address } = await herdrBridge.runTerminal({
          name: runId,
          cwd,
          argv,
          bg: true,
          labels: {
            "bayclaw.managed": "true",
            "bayclaw.source": "manual",
            "bayclaw.agent": "self-check",
            "bayclaw.title": title,
            "bayclaw.run_id": runId,
          },
        });
        void herdrBridge.listTerminals().catch(() => undefined);
        return { ok: true, address };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    const descriptor = (localAgents?.agents ?? []).find(
      (agent) => agent.id === agentId,
    );
    if (!descriptor || !descriptor.available || !descriptor.binaryPath) {
      return {
        ok: false,
        error: `本机未检测到可用的 ${agentId} 可执行文件。`,
      };
    }

    const prompt = typeof req.prompt === "string" ? req.prompt.trim() : "";
    if (!prompt) {
      return { ok: false, error: "请输入任务指令 Prompt。" };
    }

    const requestedCwd =
      typeof req.cwd === "string" && req.cwd.trim() ? req.cwd.trim() : os.homedir();
    const resolvedCwd = path.resolve(requestedCwd);
    try {
      if (!fs.statSync(resolvedCwd).isDirectory()) {
        return { ok: false, error: "工作目录必须是已存在的文件夹。" };
      }
    } catch {
      return { ok: false, error: `工作目录不存在：${resolvedCwd}` };
    }

    const title =
      typeof req.title === "string" && req.title.trim()
        ? req.title.trim().slice(0, 120)
        : prompt.slice(0, 60);
    const safeAgentSlug = descriptor.id
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "")
      .slice(0, 14);
    const runId = `manual-${safeAgentSlug || "agent"}-${Date.now().toString(36)}`.slice(0, 32);
    if (!isValidRunId(runId)) {
      return { ok: false, error: "Failed to generate a valid runId." };
    }

    const expandedArgs = buildExplicitAgentArgv(descriptor, {
      title,
      cwd: resolvedCwd,
      prompt,
    });
    writeManualRunSpec(runId, {
      title,
      agentId: descriptor.id,
      cwd: resolvedCwd,
      prompt,
    });

    try {
      const { address } = await herdrBridge.runTerminal({
        name: runId,
        cwd: resolvedCwd,
        argv: [descriptor.binaryPath, ...expandedArgs],
        bg: true,
        labels: {
          "bayclaw.managed": "true",
          "bayclaw.source": "manual",
          "bayclaw.agent": descriptor.id,
          "bayclaw.title": title,
          "bayclaw.run_id": runId,
        },
      });
      void herdrBridge.listTerminals().catch(() => undefined);
      return { ok: true, address };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runReadOutput = async (
    rawAddress: unknown,
    rawLines: unknown,
  ): Promise<{ ok: boolean; output: string; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, output: "", error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, output: "", error: "Invalid terminal address." };
    }
    try {
      const lines = sanitizeLines(rawLines);
      const output = await herdrBridge.readTerminal(
        rawAddress,
        lines !== undefined ? { lines } : undefined,
      );
      return { ok: true, output };
    } catch (error) {
      return {
        ok: false,
        output: "",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runSendInput = async (
    rawAddress: unknown,
    rawText: unknown,
    rawForce: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, error: "Invalid terminal address." };
    }
    if (typeof rawText !== "string" || rawText.length === 0 || rawText.length > 8192) {
      return { ok: false, error: "Invalid terminal input." };
    }
    try {
      await herdrBridge.sendTerminalInput(rawAddress, rawText, {
        force: rawForce === true,
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runSendKeys = async (
    rawAddress: unknown,
    rawKeys: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, error: "Invalid terminal address." };
    }
    if (
      !Array.isArray(rawKeys) ||
      rawKeys.length === 0 ||
      rawKeys.length > 16 ||
      rawKeys.some((k) => typeof k !== "string" || !k.trim() || k.length > 32)
    ) {
      return { ok: false, error: "Invalid key sequence." };
    }
    try {
      await herdrBridge.sendTerminalKeys(rawAddress, rawKeys as string[]);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runInterrupt = async (
    rawAddress: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, error: "Invalid terminal address." };
    }
    try {
      await herdrBridge.interruptTerminal(rawAddress);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runKill = async (
    rawAddress: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, error: "Invalid terminal address." };
    }
    try {
      await herdrBridge.killTerminal(rawAddress);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runRemoveTerminal = async (
    rawAddress: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, error: "Invalid terminal address." };
    }
    try {
      await herdrBridge.removeTerminal(rawAddress);
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  const runOpenInHerdr = async (
    rawAddress: unknown,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!herdrBridge) {
      return { ok: false, error: "The monitor is unavailable." };
    }
    if (typeof rawAddress !== "string" || !rawAddress) {
      return { ok: false, error: "Invalid terminal address." };
    }
    return herdrBridge.openInHerdrApp(rawAddress);
  };

  const runRefreshAgents = async (): Promise<LocalAgentRegistryFile | null> => {
    try {
      localAgents = discoverLocalAgents({
        resourcesPath: process.resourcesPath,
        env: process.env,
      });
      await writeLocalAgentRegistry(resolveLocalAgentRegistryPath(), localAgents);
    } catch {
      // Keep the previous registry when discovery cannot be persisted.
    }
    handleTerminalChanges();
    return localAgents;
  };

  // Star native local-agents plugin bridge: reachable ONLY from loopback Star
  // (`http://127.0.0.1:<workbench|gateway>`) inside `starView`.
  ipcMain.handle("star:local-agents-get-snapshot", (event): MonitorSnapshot => {
    if (!isTrustedStarLocalAgentsSender(event)) {
      return emptyMonitorSnapshot();
    }
    return buildMonitorSnapshot();
  });

  ipcMain.handle(
    "star:local-agents-read-output",
    async (
      event,
      rawAddress: unknown,
      rawLines: unknown,
    ): Promise<{ ok: boolean; output: string; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, output: "", error: "Local agents bridge is unavailable." };
      }
      return runReadOutput(rawAddress, rawLines);
    },
  );

  ipcMain.handle(
    "star:local-agents-send-input",
    async (
      event,
      rawAddress: unknown,
      rawText: unknown,
      rawForce: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return runSendInput(rawAddress, rawText, rawForce);
    },
  );

  ipcMain.handle(
    "star:local-agents-send-keys",
    async (
      event,
      rawAddress: unknown,
      rawKeys: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return runSendKeys(rawAddress, rawKeys);
    },
  );

  ipcMain.handle(
    "star:local-agents-interrupt",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return runInterrupt(rawAddress);
    },
  );

  ipcMain.handle(
    "star:local-agents-kill",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return runKill(rawAddress);
    },
  );

  ipcMain.handle(
    "star:local-agents-remove-terminal",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return runRemoveTerminal(rawAddress);
    },
  );

  ipcMain.handle(
    "star:local-agents-read-spec",
    async (event, rawRunId: unknown): Promise<LocalRunSpecResult> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return invalidSpecResult("Local agents bridge is unavailable.");
      }
      if (typeof rawRunId !== "string" || !isValidRunId(rawRunId)) {
        return invalidSpecResult("Invalid runId.");
      }
      return readLocalRunSpec(rawRunId);
    },
  );

  ipcMain.handle(
    "star:local-agents-reveal-path",
    async (event, rawPath: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return revealAllowedExecutionPath(rawPath);
    },
  );

  ipcMain.handle(
    "star:local-agents-open-in-herdr",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return runOpenInHerdr(rawAddress);
    },
  );

  ipcMain.handle(
    "star:local-agents-dispatch-task",
    async (
      event,
      rawRequest: unknown,
    ): Promise<{ ok: boolean; address?: string; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      return dispatchManualExecutionTask(rawRequest);
    },
  );

  ipcMain.handle(
    "star:local-agents-refresh-agents",
    async (event): Promise<LocalAgentRegistryFile | null> => {
      if (!isTrustedStarLocalAgentsSender(event)) return null;
      return runRefreshAgents();
    },
  );

  ipcMain.handle(
    "star:local-agents-pty-attach",
    async (event, rawReq: unknown): Promise<PtyAttachResult> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (!rawReq || typeof rawReq !== "object" || Array.isArray(rawReq)) {
        return { ok: false, error: "Invalid PTY attach request." };
      }
      const req = rawReq as Partial<PtyAttachRequest>;
      if (!isValidHerdrAddress(req.terminal)) {
        return { ok: false, error: "Invalid terminal address." };
      }
      if (
        typeof req.cols !== "number" ||
        !Number.isFinite(req.cols) ||
        typeof req.rows !== "number" ||
        !Number.isFinite(req.rows)
      ) {
        return { ok: false, error: "Invalid PTY dimensions." };
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return { ok: false, error: "hc binary is not available." };
      }
      const attachReq: PtyAttachRequest = {
        terminal: req.terminal,
        cols: req.cols,
        rows: req.rows,
        ...(typeof req.history === "number" ? { history: req.history } : {}),
        ...(typeof req.observe === "boolean" ? { observe: req.observe } : {}),
      };
      let result = await client.attach(attachReq, "star");
      if (!result.ok && isHerdrHolderStaleError(result.error ?? "")) {
        const refreshedClient = await restartHerdrServerForStaleHolder();
        if (refreshedClient && refreshedClient.getHcBinary()) {
          result = await refreshedClient.attach(attachReq, "star");
        }
      }
      return result;
    },
  );

  ipcMain.on(
    "star:local-agents-pty-write",
    (event, rawSessionId: unknown, rawData: unknown): void => {
      if (!isTrustedStarLocalAgentsSender(event)) return;
      if (
        typeof rawSessionId !== "string" ||
        rawSessionId.length === 0 ||
        rawSessionId.length > 128
      ) {
        return;
      }
      if (typeof rawData === "string") {
        if (Buffer.byteLength(rawData, "utf8") > HERDR_PTY_MAX_WRITE_BYTES) return;
        herdrPtyClient?.write(rawSessionId, rawData);
        return;
      }
      if (rawData instanceof Uint8Array) {
        if (rawData.byteLength > HERDR_PTY_MAX_WRITE_BYTES) return;
        herdrPtyClient?.write(rawSessionId, rawData);
      }
    },
  );

  ipcMain.on(
    "star:local-agents-pty-resize",
    (event, rawSessionId: unknown, rawCols: unknown, rawRows: unknown): void => {
      if (!isTrustedStarLocalAgentsSender(event)) return;
      if (
        typeof rawSessionId !== "string" ||
        rawSessionId.length === 0 ||
        rawSessionId.length > 128
      ) {
        return;
      }
      if (
        typeof rawCols !== "number" ||
        !Number.isFinite(rawCols) ||
        typeof rawRows !== "number" ||
        !Number.isFinite(rawRows)
      ) {
        return;
      }
      herdrPtyClient?.resize(rawSessionId, rawCols, rawRows);
    },
  );

  ipcMain.on(
    "star:local-agents-pty-focus",
    (event, rawSessionId: unknown, rawFocused: unknown): void => {
      if (!isTrustedStarLocalAgentsSender(event)) return;
      if (
        typeof rawSessionId !== "string" ||
        rawSessionId.length === 0 ||
        rawSessionId.length > 128
      ) {
        return;
      }
      if (typeof rawFocused !== "boolean") return;
      herdrPtyClient?.setFocus(rawSessionId, rawFocused);
    },
  );

  ipcMain.handle(
    "star:local-agents-pty-detach",
    async (
      event,
      rawSessionId: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (
        typeof rawSessionId !== "string" ||
        rawSessionId.length === 0 ||
        rawSessionId.length > 128
      ) {
        return { ok: false, error: "Invalid PTY sessionId." };
      }
      await herdrPtyClient?.detach(rawSessionId);
      return { ok: true };
    },
  );

  ipcMain.handle(
    "star:local-agents-get-workspace-doc",
    async (event): Promise<HerdrWorkspaceDoc> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return emptyWorkspaceDoc();
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return emptyWorkspaceDoc();
      }
      try {
        return await fetchAggregatedWorkspaceDoc(client);
      } catch {
        return emptyWorkspaceDoc();
      }
    },
  );

  ipcMain.handle(
    "star:local-agents-start-session",
    async (event, rawReq: unknown): Promise<StartInteractiveSessionResult> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (!rawReq || typeof rawReq !== "object" || Array.isArray(rawReq)) {
        return { ok: false, error: "Invalid session request." };
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return { ok: false, error: "hc binary is not available." };
      }
      let result = await startInteractiveSession(
        client,
        localAgents,
        rawReq as StartInteractiveSessionRequest,
      );
      if (!result.ok && isHerdrHolderStaleError(result.error ?? "")) {
        const refreshedClient = await restartHerdrServerForStaleHolder();
        if (refreshedClient && refreshedClient.getHcBinary()) {
          result = await startInteractiveSession(
            refreshedClient,
            localAgents,
            rawReq as StartInteractiveSessionRequest,
          );
        }
      }
      if (result.ok) {
        void pushStarWorkspaceDocChanged();
        void herdrBridge?.listTerminals().catch(() => undefined);
      }
      return result;
    },
  );

  ipcMain.handle(
    "star:local-agents-close-pane",
    async (
      event,
      rawReq: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (!rawReq || typeof rawReq !== "object" || Array.isArray(rawReq)) {
        return { ok: false, error: "Invalid closePane request." };
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return { ok: false, error: "hc binary is not available." };
      }
      const result = await closePane(client, rawReq as ClosePaneRequest);
      if (result.ok) {
        void pushStarWorkspaceDocChanged();
        void herdrBridge?.listTerminals().catch(() => undefined);
      }
      return result;
    },
  );

  ipcMain.handle(
    "star:local-agents-close-tab",
    async (
      event,
      rawReq: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (!rawReq || typeof rawReq !== "object" || Array.isArray(rawReq)) {
        return { ok: false, error: "Invalid closeTab request." };
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return { ok: false, error: "hc binary is not available." };
      }
      const result = await closeTab(client, rawReq as CloseTabRequest);
      if (result.ok) {
        void pushStarWorkspaceDocChanged();
        void herdrBridge?.listTerminals().catch(() => undefined);
      }
      return result;
    },
  );

  ipcMain.handle(
    "star:local-agents-rename-space",
    async (
      event,
      rawReq: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (!rawReq || typeof rawReq !== "object" || Array.isArray(rawReq)) {
        return { ok: false, error: "Invalid renameSpace request." };
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return { ok: false, error: "hc binary is not available." };
      }
      const result = await renameSpace(client, rawReq as RenameSpaceRequest);
      if (result.ok) {
        void pushStarWorkspaceDocChanged();
      }
      return result;
    },
  );

  ipcMain.handle(
    "star:local-agents-rename-tab",
    async (
      event,
      rawReq: unknown,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!isTrustedStarLocalAgentsSender(event)) {
        return { ok: false, error: "Local agents bridge is unavailable." };
      }
      if (!rawReq || typeof rawReq !== "object" || Array.isArray(rawReq)) {
        return { ok: false, error: "Invalid renameTab request." };
      }
      const client = ensureHerdrPtyClient();
      if (!client.getHcBinary()) {
        return { ok: false, error: "hc binary is not available." };
      }
      const result = await renameTab(client, rawReq as RenameTabRequest);
      if (result.ok) {
        void pushStarWorkspaceDocChanged();
      }
      return result;
    },
  );

  // Layer 1 Activity Bar bridge: reachable only from activityBarView.
  ipcMain.handle("activity-bar:get-snapshot", (event): ActivityBarSnapshot => {
    if (!senderMatchesView(event.sender, activityBarView)) {
      return emptyActivityBarSnapshot();
    }
    return buildActivityBarSnapshot();
  });

  ipcMain.handle(
    "activity-bar:toggle-drawer",
    (event, rawAddress: unknown): void => {
      if (!senderMatchesView(event.sender, activityBarView)) return;
      toggleDrawer(typeof rawAddress === "string" ? rawAddress : undefined);
    },
  );

  ipcMain.handle(
    "activity-bar:open-monitor",
    (event, rawAddress: unknown): void => {
      if (!senderMatchesView(event.sender, activityBarView)) return;
      openStarLocalAgentsForTask(typeof rawAddress === "string" ? rawAddress : undefined);
    },
  );

  ipcMain.handle("activity-bar:dismiss", (event): void => {
    if (!senderMatchesView(event.sender, activityBarView)) return;
    drawerOpen = false;
    const terminals = herdrBridge?.getTerminals() ?? [];
    activityBarDismissedKey = computeActivityBarSignature(
      terminals,
      recentCompletedMap,
      Date.now(),
    );
    layoutViews();
    pushAllExecutionViews();
  });

  // Layer 2 Live Drawer bridge: reachable only from drawerView.
  ipcMain.handle("drawer:get-snapshot", (event): MonitorSnapshot => {
    if (!senderMatchesView(event.sender, drawerView)) {
      return emptyMonitorSnapshot();
    }
    return buildMonitorSnapshot();
  });

  ipcMain.handle(
    "drawer:read-output",
    async (event, rawAddress: unknown, rawLines: unknown) => {
      if (!senderMatchesView(event.sender, drawerView)) {
        return { ok: false, output: "", error: "The drawer is unavailable." };
      }
      return runReadOutput(rawAddress, rawLines);
    },
  );

  ipcMain.handle(
    "drawer:send-input",
    async (event, rawAddress: unknown, rawText: unknown, rawForce: unknown) => {
      if (!senderMatchesView(event.sender, drawerView)) {
        return { ok: false, error: "The drawer is unavailable." };
      }
      return runSendInput(rawAddress, rawText, rawForce);
    },
  );

  ipcMain.handle(
    "drawer:send-keys",
    async (event, rawAddress: unknown, rawKeys: unknown) => {
      if (!senderMatchesView(event.sender, drawerView)) {
        return { ok: false, error: "The drawer is unavailable." };
      }
      return runSendKeys(rawAddress, rawKeys);
    },
  );

  ipcMain.handle(
    "drawer:interrupt",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!senderMatchesView(event.sender, drawerView) || !herdrBridge) {
        return { ok: false, error: "The drawer is unavailable." };
      }
      if (typeof rawAddress !== "string" || !rawAddress) {
        return { ok: false, error: "Invalid terminal address." };
      }
      try {
        await herdrBridge.interruptTerminal(rawAddress);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "drawer:kill",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!senderMatchesView(event.sender, drawerView) || !herdrBridge) {
        return { ok: false, error: "The drawer is unavailable." };
      }
      if (typeof rawAddress !== "string" || !rawAddress) {
        return { ok: false, error: "Invalid terminal address." };
      }
      try {
        await herdrBridge.killTerminal(rawAddress);
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "drawer:read-spec",
    async (event, rawRunId: unknown): Promise<LocalRunSpecResult> => {
      if (!senderMatchesView(event.sender, drawerView)) {
        return invalidSpecResult("The drawer is unavailable.");
      }
      if (typeof rawRunId !== "string" || !isValidRunId(rawRunId)) {
        return invalidSpecResult("Invalid runId.");
      }
      return readLocalRunSpec(rawRunId);
    },
  );

  ipcMain.handle(
    "drawer:reveal-path",
    async (event, rawPath: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!senderMatchesView(event.sender, drawerView)) {
        return { ok: false, error: "The drawer is unavailable." };
      }
      return revealAllowedExecutionPath(rawPath);
    },
  );

  ipcMain.handle(
    "drawer:open-in-herdr",
    async (event, rawAddress: unknown): Promise<{ ok: boolean; error?: string }> => {
      if (!senderMatchesView(event.sender, drawerView) || !herdrBridge) {
        return { ok: false, error: "The drawer is unavailable." };
      }
      if (typeof rawAddress !== "string" || !rawAddress) {
        return { ok: false, error: "Invalid terminal address." };
      }
      return herdrBridge.openInHerdrApp(rawAddress);
    },
  );

  ipcMain.handle(
    "drawer:expand-to-monitor",
    (event, rawAddress: unknown): void => {
      if (!senderMatchesView(event.sender, drawerView)) return;
      openStarLocalAgentsForTask(typeof rawAddress === "string" ? rawAddress : undefined);
    },
  );

  ipcMain.handle("drawer:close", (event): void => {
    if (!senderMatchesView(event.sender, drawerView)) return;
    drawerOpen = false;
    layoutViews();
    pushAllExecutionViews();
  });
}

/**
 * The window menu actions target the active view of the main window, or the
 * focused same-origin child window; never the local settings window.
 */
function activeContents(): WebContents | null {
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && !focused.isDestroyed() && focused !== setupWindow && focused !== mainWindow) {
    return focused.webContents;
  }
  if (activeView === "star") return starView?.webContents ?? bayclawContents();
  return bayclawContents();
}

function navigateHistory(direction: "back" | "forward"): void {
  const history = activeContents()?.navigationHistory;
  if (!history) return;
  if (direction === "back") {
    if (history.canGoBack()) history.goBack();
    return;
  }
  if (history.canGoForward()) history.goForward();
}

async function copyCurrentUrl(): Promise<void> {
  const contents = activeContents();
  const config = currentConfig;
  if (!contents || !config) return;
  const url = contents.getURL();
  if (!isTrustedWebOrigin(url, config.serverUrl)) return;
  await clipboard.writeText(url).catch(() => undefined);
}

async function openCurrentPageInBrowser(): Promise<void> {
  const contents = activeContents();
  const config = currentConfig;
  if (!contents || !config) return;
  const url = contents.getURL();
  if (!isTrustedWebOrigin(url, config.serverUrl)) return;
  await openExternalSafely(url);
}

function persistLastLegacyPromptKey(key: string): void {
  const userDataDir = app.getPath("userData");
  try {
    saveSeedState(userDataDir, {
      ...loadSeedState(userDataDir),
      lastLegacyPromptKey: key,
      updatedAt: new Date().toISOString(),
    });
  } catch {
    // Non-fatal if userData is read-only.
  }
}

function isHomebrewShadowPath(shadowedBy: string | null | undefined): shadowedBy is string {
  return (
    process.platform === "darwin" &&
    typeof shadowedBy === "string" &&
    (shadowedBy.startsWith("/opt/homebrew/") || shadowedBy.startsWith("/usr/local/"))
  );
}

/**
 * One-time startup offer to replace older unmanaged CLI/skill files and to
 * prioritize the bundled CLI over an older binary earlier in PATH. Every
 * legacy state is remembered, so the same prompt never appears twice.
 */
async function promptLegacyMigration(report: SeedRunReport): Promise<void> {
  if (process.env.BAYCLAW_NO_LEGACY_PROMPT === "1") return;
  if (!currentConfig) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const userDataDir = app.getPath("userData");
  const { show, key } = shouldShowLegacyMigrationPrompt(
    report,
    loadSeedState(userDataDir),
  );
  if (!show || !key) return;

  const prompt = formatLegacyMigrationPrompt(report, process.platform);
  const upgradeLabel = prompt.hasCustomItems
    ? prompt.hasShadowing
      ? "Upgrade & Prioritize CLI"
      : "Upgrade & Sync Now"
    : "Prioritize BayClaw CLI";
  const choice = await showMessageBox({
    type: "question",
    title: prompt.title,
    message: prompt.message,
    detail: prompt.detail,
    buttons: [upgradeLabel, "Keep Current"],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });

  // Persist after either answer so this exact legacy state never nags again.
  persistLastLegacyPromptKey(key);
  if (choice.response !== 0) return;

  let updatedReport = report;
  if (prompt.hasCustomItems) {
    updatedReport = runSeed({
      ensurePath: false,
      forceReplaceCli: true,
      forceReplaceSkills: true,
    });
  }

  let pathUpdated = false;
  let pathError: string | undefined;
  if (prompt.hasShadowing && updatedReport.cli) {
    const state = loadSeedState(userDataDir);
    const result = ensureCliOnPath({
      binDir: path.dirname(updatedReport.cli.targetPath),
      platform: process.platform,
      homeDir: os.homedir(),
      env: process.env,
      state,
      force: true,
      prioritize: true,
    });
    if (result.status === "added") {
      pathUpdated = true;
      try {
        saveSeedState(userDataDir, {
          ...state,
          pathConfiguredOnce: true,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal if userData is read-only.
      }
    } else if (result.status === "error") {
      pathError = result.error ?? "PATH update failed";
    }
  }

  // Also record any post-upgrade fingerprint (e.g. a Homebrew shadow still in
  // the current process PATH) so the next launch does not re-prompt for it.
  const postKey = computeLegacyPromptKey(updatedReport);
  if (postKey && postKey !== key) {
    persistLastLegacyPromptKey(postKey);
  }

  const hasErrors =
    updatedReport.cli?.status === "error" ||
    updatedReport.counts.errors > 0 ||
    Boolean(pathError);

  const detailLines: string[] = [];
  if (hasErrors) {
    detailLines.push(formatSeedSummary(updatedReport, process.platform).detail);
    if (pathError) detailLines.push(`PATH error: ${pathError}`);
  } else {
    if (pathUpdated) {
      detailLines.push("Open a new terminal for PATH changes to take effect.");
    }
    const shadowedBy = updatedReport.path?.shadowedBy;
    if (isHomebrewShadowPath(shadowedBy)) {
      detailLines.push(
        `A Homebrew multica at ${shadowedBy} is still earlier on this PATH. Run "brew uninstall multica" to remove it from future terminals.`,
      );
    }
  }
  await showMessageBox({
    type: hasErrors ? "warning" : "info",
    title: `${APP_NAME} — CLI & Skills Updated`,
    message: hasErrors
      ? "BayClaw CLI & skills upgrade finished with errors."
      : prompt.hasCustomItems
        ? "BayClaw CLI and agent skills were updated."
        : "BayClaw CLI was prioritized in PATH.",
    ...(detailLines.length > 0 ? { detail: detailLines.join("\n") } : {}),
    buttons: ["OK"],
  });
}

function runSeed(options: {
  ensurePath: boolean;
  forceReplaceCli?: boolean;
  forceReplaceSkills?: boolean;
}) {
  return seedBundledCliAndSkills({
    resourcesDir: process.resourcesPath,
    userDataDir: app.getPath("userData"),
    ...options,
    serverUrl: currentConfig?.serverUrl ?? null,
    forceReplaceCaCert: options.forceReplaceCli ?? false,
    extraTargets: resolveStarExtraSkillTargets(currentConfig),
  });
}

function persistStarUpgradePromptedVersion(version: string): void {
  const userDataDir = app.getPath("userData");
  try {
    saveSeedState(userDataDir, {
      ...loadSeedState(userDataDir),
      starUpgradePromptedVersion: version,
      updatedAt: new Date().toISOString(),
    });
  } catch {
    // Non-fatal if userData is read-only.
  }
}

async function flushPendingStarUpgradePrompt(): Promise<void> {
  const pending = pendingStarUpgradePrompt;
  if (!pending || starUpgradePromptOpen || updatePromptOpen || updateInProgress) {
    return;
  }
  await maybePromptEnableStarAfterUpgrade(pending);
}

/**
 * One-time post-upgrade offer to turn on the Star personal assistant when the
 * user upgrades from an older shell version while Star is still disabled.
 * Defers safely while the window is hidden in the tray so macOS never hangs
 * an orphaned modal sheet.
 */
async function maybePromptEnableStarAfterUpgrade(params: {
  currentAppVersion: string;
  previousAppVersion: string | null;
  appVersionChanged: boolean;
  upgradedFromLegacyVersion: boolean;
}): Promise<void> {
  const config = currentConfig;
  const userDataDir = app.getPath("userData");
  if (
    !shouldPromptEnableStarAfterUpgrade({
      config,
      currentAppVersion: params.currentAppVersion,
      previousAppVersion: params.previousAppVersion,
      appVersionChanged: params.appVersionChanged,
      upgradedFromLegacyVersion: params.upgradedFromLegacyVersion,
      seedState: loadSeedState(userDataDir),
      env: process.env,
    })
  ) {
    pendingStarUpgradePrompt = null;
    return;
  }

  const mainVisible =
    !!mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized();
  if (!mainVisible || starUpgradePromptOpen || updatePromptOpen || updateInProgress) {
    pendingStarUpgradePrompt = params;
    return;
  }

  starUpgradePromptOpen = true;
  pendingStarUpgradePrompt = null;
  try {
    const detected = await detectExistingHelixHelm({
      ...(config?.star?.instanceDir ? { instanceDir: config.star.instanceDir } : {}),
    }).catch(() => ({ found: false, running: false, version: null }));

    const prompt = formatStarUpgradePrompt({
      appName: APP_NAME,
      currentAppVersion: params.currentAppVersion,
      helixhelmDetected: detected.found && detected.running,
      helixhelmVersion: detected.version,
    });

    const choice = await showMessageBox({
      type: "question",
      title: prompt.title,
      message: prompt.message,
      detail: prompt.detail,
      buttons: prompt.buttons,
      defaultId: prompt.defaultId,
      cancelId: prompt.cancelId,
      noLink: true,
    });

    persistStarUpgradePromptedVersion(params.currentAppVersion);
    if (choice.response !== 0 || !currentConfig) return;

    const nextConfig = buildEnableStarConfig(currentConfig, {
      helixhelmDetected: detected.found && detected.running,
    });
    try {
      const saved = await saveShellConfig(configPath(), nextConfig);
      await applyConfig(saved);
    } catch (error) {
      await showMessageBox({
        type: "warning",
        title: `${APP_NAME} — 开启星舵失败`,
        message: "无法保存星舵配置，请稍后在「设置」中手动开启。",
        detail: error instanceof Error ? error.message : String(error),
        buttons: ["好"],
      });
    }
  } finally {
    starUpgradePromptOpen = false;
  }
}

async function maybePromptStarMemorySeeding(): Promise<void> {
  const config = currentConfig;
  const monitor = starMemoryMonitor;
  if (!config || !monitor || isQuitting) return;
  const options = starMemoryOptions(config);
  const cliBinary = resolveStarMemoryCliBinary(options);
  const star = inspectStarMemoryInOpenClawConfig({ ...options, cliBinary });
  const agents = inspectStarMemoryAgents({ ...options, cliBinary });
  const userDataDir = app.getPath("userData");
  const seedState = loadSeedState(userDataDir);
  if (!shouldPromptStarMemorySeeding({
    starEnabled: options.starEnabled, cliBinary, star, agents, seedState, env: process.env,
  })) return;

  const eligibleAgents = agents.filter((agent) => agent.detected && agent.state === "not_installed");
  const promptedAt = new Date().toISOString();
  saveSeedState(userDataDir, {
    ...seedState,
    starMemoryPrompted: true,
    starMemoryPromptedAt: promptedAt,
    updatedAt: promptedAt,
  });
  const { response } = await showMessageBox(
    formatStarMemoryPrompt({ appName: APP_NAME, eligibleAgents }),
  );
  if (monitor !== starMemoryMonitor || isQuitting) return;
  if (response !== 0) {
    void monitor.probeNow({ autoRepair: false }).catch(() => undefined);
    return;
  }

  const ids = eligibleAgents.map((agent) => agent.id);
  let installedCount = 0;
  try {
    const result = await monitor.installAgents(ids);
    installedCount = result.agents.filter((agent) => ids.includes(agent.id) && agent.state === "installed").length;
  } catch {
    // The settings panel lets the user inspect the current state and retry.
  }
  if (monitor !== starMemoryMonitor || isQuitting) return;
  const complete = installedCount === ids.length;
  await showMessageBox({
    type: complete ? "info" : "warning",
    title: "星舵共享记忆",
    message: installedCount > 0
      ? `已接入 ${installedCount} 个智能体。请重启相应智能体以应用配置。`
      : "未能接入智能体。",
    ...(complete ? {} : { detail: "请在设置中查看各智能体的接入状态。" }),
    buttons: ["确定"],
  });
}

function finishStartupSeedReady(): void {
  resolveStartupSeedReady?.();
  resolveStartupSeedReady = undefined;
}

async function runStartupAutoSeed(): Promise<void> {
  if (seedInProgress) return;
  seedInProgress = true;
  try {
    const priorSeedState = loadSeedState(app.getPath("userData"));
    const upgradedFromLegacyVersion =
      !priorSeedState.lastAppVersion &&
      (hasPriorSeedState(priorSeedState) || hadPriorUserDataAtBoot === true);
    const report = runSeed({ ensurePath: true });
    if (currentConfig) {
      const options = starMemoryOptions(currentConfig);
      const cliBinary = resolveStarMemoryCliBinary(options);
      if (cliBinary) refreshInstalledStarMemoryTargets({ ...options, cliBinary });
    }
    finishStartupSeedReady();
    if (!report.available) {
      await maybePromptStarMemorySeeding();
      return;
    }
    console.log(`[desktop-shell] ${formatSeedSummary(report).message}`);
    if (report.appVersionChanged) {
      void autoCheckAndUpdateStarRuntime("app-upgrade");
    }
    await promptLegacyMigration(report);
    await maybePromptEnableStarAfterUpgrade({
      currentAppVersion: report.appVersion || app.getVersion(),
      previousAppVersion: report.previousAppVersion,
      appVersionChanged: report.appVersionChanged,
      upgradedFromLegacyVersion,
    });
    await maybePromptStarMemorySeeding();
  } catch (error) {
    console.warn("[desktop-shell] Automatic CLI/skill seeding failed:", error);
  } finally {
    finishStartupSeedReady();
    seedInProgress = false;
  }
}

function scheduleStartupAutoSeed(): void {
  if (startupSeedScheduled) return;
  if (!app.isPackaged && process.env.BAYCLAW_AUTO_SEED !== "1") return;
  startupSeedScheduled = true;
  // The first managed Star launch must resolve the CLI after the startup seed.
  startupSeedReady = new Promise<void>((resolve) => {
    resolveStartupSeedReady = resolve;
    startupSeedTimer = setTimeout(() => {
      startupSeedTimer = null;
      void runStartupAutoSeed();
    }, 1500);
  });
}

function clearStartupSeedTimer(): void {
  if (startupSeedTimer) {
    clearTimeout(startupSeedTimer);
    startupSeedTimer = null;
  }
  finishStartupSeedReady();
}

/**
 * Menu-driven sync. Shows the seed report and offers the two follow-ups the
 * report can ask for: registering the CLI on PATH and replacing custom files.
 */
async function runManualSeedDialog(): Promise<void> {
  if (seedInProgress) {
    await showMessageBox({
      type: "info",
      title: `${APP_NAME} — Sync CLI & Agent Skills`,
      message: "A CLI and skill sync is already running.",
      buttons: ["OK"],
    });
    return;
  }

  seedInProgress = true;
  try {
    let report = runSeed({ ensurePath: false });

    while (true) {
      if (!report.available) {
        await showMessageBox({
          type: "info",
          title: `${APP_NAME} — Sync CLI & Agent Skills`,
          message: "This build does not contain the bundled CLI or skills.",
          detail:
            report.error && report.error !== "No bundle manifest"
              ? report.error
              : "Development builds have no bundled resources. Package the app to test CLI and skill distribution.",
          buttons: ["OK"],
        });
        return;
      }

      const summary = formatSeedSummary(report, process.platform);
      const buttons = ["Done"];
      const actions: Array<"path" | "prioritize" | "overwrite" | "reveal"> = [];
      if (summary.needsPathSetup) {
        buttons.push("Add CLI to PATH");
        actions.push("path");
      } else if (summary.hasShadowing) {
        buttons.push("Prioritize CLI in PATH");
        actions.push("prioritize");
      }
      if (summary.hasSkippedCustom) {
        buttons.push("Overwrite Custom…");
        actions.push("overwrite");
      }
      if (report.cli && report.cli.targetPath && fs.existsSync(report.cli.targetPath)) {
        buttons.push("Reveal CLI");
        actions.push("reveal");
      }

      const choice = await showMessageBox({
        type: "info",
        title: `${APP_NAME} — Sync CLI & Agent Skills`,
        message: summary.message,
        detail: summary.detail,
        buttons,
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });

      const action = actions[choice.response - 1];
      if (!action) return;

      if (action === "reveal" && report.cli) {
        shell.showItemInFolder(report.cli.targetPath);
        return;
      }

      if ((action === "path" || action === "prioritize") && report.cli) {
        const userDataDir = app.getPath("userData");
        const state = loadSeedState(userDataDir);
        const prioritize = action === "prioritize" || summary.hasShadowing;
        const result = ensureCliOnPath({
          binDir: path.dirname(report.cli.targetPath),
          platform: process.platform,
          homeDir: os.homedir(),
          env: process.env,
          state,
          force: true,
          ...(prioritize ? { prioritize: true } : {}),
        });
        if (result.status === "added") {
          try {
            saveSeedState(userDataDir, {
              ...state,
              pathConfiguredOnce: true,
              updatedAt: new Date().toISOString(),
            });
          } catch {
            // Non-fatal if userData is read-only.
          }
        }
        const addedMessage = prioritize
          ? process.platform === "win32"
            ? "BayClaw's multica bin directory was moved to the front of your user PATH. Open a new terminal to use it."
            : "BayClaw's multica bin directory was placed at the end of your shell profile, ahead of older entries. Open a new terminal to use it."
          : process.platform === "win32"
            ? "The multica CLI bin directory was added to your user PATH. Open a new terminal to use it."
            : "The multica CLI bin directory was added to your shell profile. Open a new terminal to use it.";
        const alreadyMessage = prioritize
          ? "Your shell profile already prioritizes BayClaw's bin directory. Open a new terminal; an older multica still on this session's PATH may keep winning."
          : "The multica CLI bin directory is already available.";
        await showMessageBox({
          type: result.status === "error" ? "error" : "info",
          title: `${APP_NAME} — ${prioritize ? "Prioritize CLI in PATH" : "Add CLI to PATH"}`,
          message:
            result.status === "added"
              ? addedMessage
              : result.status === "already_in_path" ||
                  result.status === "already_in_profile"
                ? alreadyMessage
                : "The PATH update did not complete.",
          ...(result.error ? { detail: result.error } : {}),
          buttons: ["OK"],
        });
        report = runSeed({ ensurePath: false });
        continue;
      }

      if (action === "overwrite") {
        const confirm = await showMessageBox({
          type: "warning",
          title: `${APP_NAME} — Overwrite Custom Installations`,
          message: "Replace existing non-BayClaw CLI and skill files?",
          detail:
            "Custom binaries and unmanaged skill directories will be replaced with the bundled versions. Symlinks are always preserved and never touched.",
          buttons: ["Replace", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        if (confirm.response !== 0) continue;
        report = runSeed({
          ensurePath: false,
          forceReplaceCli: true,
          forceReplaceSkills: true,
        });
        continue;
      }
    }
  } catch (error) {
    console.warn("[desktop-shell] CLI/skill sync failed:", error);
    await showMessageBox({
      type: "error",
      title: `${APP_NAME} — Sync CLI & Agent Skills`,
      message: "The CLI and skill sync could not finish.",
      detail: error instanceof Error ? error.message : String(error),
      buttons: ["OK"],
    });
  } finally {
    seedInProgress = false;
  }
}

function refreshAppMenu(): void {
  const template = buildApplicationMenuTemplate({
    platform: process.platform,
    appName: APP_NAME,
    starEnabled: starEnabled(),
    starFloating: starFloating.state,
    actions: {
      toggleStarFloating: () => starFloating.toggle(),
      openServerSettings: () => {
        void showSetupWindow();
      },
      openSystemPermissions: () => {
        void showSetupWindow({ section: "permissions" });
      },
      checkForUpdates: () => {
        void runUpdateCheck({ manual: true });
      },
      syncCliAndSkills: () => {
        void runManualSeedDialog();
      },
      syncUnifiedLogin: () => {
        void unifiedAuth?.syncFromSession({ force: true }).catch(() => undefined);
      },
      goBack: () => navigateHistory("back"),
      goForward: () => navigateHistory("forward"),
      copyCurrentUrl: () => {
        void copyCurrentUrl();
      },
      focusAddressBar: focusBayClawAddressBar,
      copyShareUrl: () => {
        void copyBayClawShareLink();
      },
      openCurrentPageInBrowser: () => {
        void openCurrentPageInBrowser();
      },
      selectView: (view) => setActiveView(view),
      newTab: () => newBayClawTab(),
      closeActiveTabOrWindow: () => closeBayClawTabOrHideWindow(),
      reopenClosedTab: () => reopenClosedBayClawTab(),
      selectNextTab: () => stepBayClawTab(1),
      selectPreviousTab: () => stepBayClawTab(-1),
    },
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function registerProtocolClient(): void {
  if (process.defaultApp && process.argv.length >= 2 && process.argv[1]) {
    app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
    return;
  }
  app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
}

async function start(): Promise<void> {
  // Windows matches the installed app identity in Action Center by AUMID.
  if (process.platform === "win32") app.setAppUserModelId(APP_USER_MODEL_ID);
  registerIpcHandlers();
  // Lock down the default session before any window (including first-run setup) opens.
  installSessionPermissionHandlers(
    session.defaultSession,
    () => currentConfig?.serverUrl ?? null,
  );
  installDownloadHandler(session.defaultSession, () => app.getPath("downloads"));
  if (hadPriorUserDataAtBoot === null) {
    const userDataDir = app.getPath("userData");
    hadPriorUserDataAtBoot =
      fs.existsSync(path.join(userDataDir, "agent-seed-state.json")) ||
      fs.existsSync(path.join(userDataDir, "window-state.json")) ||
      fs.existsSync(path.join(userDataDir, "shell-config.json"));
  }
  if (!windowStateFile) {
    windowStateFile = windowStateFilePath(app.getPath("userData"));
  }
  refreshAppMenu();
  createTray();
  if (!powerMonitorRegistered) {
    powerMonitorRegistered = true;
    powerMonitor.on("resume", onSystemResume);
    powerMonitor.on("unlock-screen", onScreenUnlock);
  }

  const loaded = await loadShellConfig({
    userConfigPath: configPath(),
    bundledDefaultsPath: bundledDefaultsPath(),
    env: process.env,
    argv: process.argv,
  });
  configSource = loaded.source;

  if (loaded.config && loaded.tunnelMigratedFrom) {
    await saveShellConfig(configPath(), loaded.config).catch((error) => {
      console.warn(
        "[desktop-shell] Could not persist bundled tunnel rollout config:",
        error,
      );
    });
    await migrateBayClawOriginCookies(
      loaded.tunnelMigratedFrom,
      loaded.config.serverUrl,
    );
  }

  // Windows delivers a cold-start deep link through argv; capture it even
  // before first-run setup so it runs automatically once settings are saved.
  const coldStartUrl = extractProtocolUrlFromArgv(process.argv);
  if (coldStartUrl) handleIncomingProtocolUrl(coldStartUrl);

  // Start the loopback AI proxy eagerly so it is ready before Star launches.
  await ensureLocalAiProxyStarted();

  if (loaded.config) {
    startupNetdReady = new Promise<void>((resolve) => {
      resolveStartupNetdReady = resolve;
    });
  }
  scheduleStartupAutoSeed();

  if (loaded.config) {
    currentConfig = loaded.config;
    refreshAppMenu();
    try {
      await startOrReconcileNetd(loaded.config);
    } finally {
      resolveStartupNetdReady?.();
      resolveStartupNetdReady = null;
    }
    startManagedCapabilities();
    startStarMemoryMonitor(loaded.config);
    const initialAuthUnlocked = await probeInitialBayClawAuth(loaded.config);
    createMainWindow(loaded.config, initialAuthUnlocked);
    refreshTray();
    void ensureCollabSpaceHost();
    flushPendingProtocolPaths();
    return;
  }

  await showSetupWindow();
  refreshTray();
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  registerProtocolClient();

  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleIncomingProtocolUrl(url);
  });

  app.on("second-instance", (_event, argv) => {
    const url = extractProtocolUrlFromArgv(argv);
    if (url) handleIncomingProtocolUrl(url);
    else showPrimaryWindow();
  });

  app.on(
    "certificate-error",
    (event, _webContents, url, _error, _certificate, callback) => {
      if (currentConfig && shouldTrustCertificateError(url, currentConfig)) {
        event.preventDefault();
        callback(true);
        return;
      }
      callback(false);
    },
  );

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("before-quit", (event) => {
    if (quitCleanupCompleted) return;
    event.preventDefault();
    if (quitCleanupPromise) return;
    isQuitting = true;
    flushWindowState();
    flushPersistBayClawTabsSync();
    stopUpdateScheduler();
    starVoiceBridge.dispose();
    stopUnifiedAuth();
    stopManagedCapabilities();
    stopStarMemoryMonitor();
    if (powerMonitorRegistered) {
      powerMonitorRegistered = false;
      powerMonitor.removeListener("resume", onSystemResume);
      powerMonitor.removeListener("unlock-screen", onScreenUnlock);
    }
    clearStartupSeedTimer();
    destroyTray();

    let quitDeadline: ReturnType<typeof setTimeout> | undefined;
    quitCleanupPromise = Promise.race([
      Promise.allSettled([stopStarAndHerdr(), stopNetd(), stopLocalAiProxy(), starFloatingPreferenceSave]),
      new Promise<void>((resolve) => {
        quitDeadline = setTimeout(resolve, 3500);
      }),
    ]).then(() => undefined).finally(() => {
      clearTimeout(quitDeadline);
      quitCleanupCompleted = true;
      app.quit();
    });
  });

  app.on("activate", () => {
    if (starFloating.ownsWindow(BrowserWindow.getFocusedWindow())) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusMainWindow();
      return;
    }
    if (setupWindow && !setupWindow.isDestroyed()) {
      setupWindow.show();
      setupWindow.focus();
      return;
    }
    void start();
  });

  void app.whenReady().then(start);
}
