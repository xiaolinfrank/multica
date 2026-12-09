import { contextBridge, ipcRenderer } from "electron";
import type {
  DetectedHelixHelm,
  ManagedCapabilitiesSnapshot,
  NetworkTransportSnapshot,
  SettingsSectionId,
  ShellConfig,
  SystemPermissionActionResult,
  SystemPermissionId,
  SystemPermissionsSnapshot,
  StarCapabilitiesConfig,
  StarMemoryAgentId,
  StarMemorySnapshot,
  StarRuntimeInstallProgress,
  UnifiedAuthSnapshot,
} from "../shared/types";

export interface SetupSaveResult {
  ok: boolean;
  error?: string;
}

export interface StarRuntimeCheckSummary {
  ok: boolean;
  status: string;
  currentVersion?: string | null;
  latestVersion?: string;
  version?: string;
  notes?: string;
  targetKey?: string;
  minShellVersion?: string;
  shellVersion?: string;
  canInstall?: boolean;
  canRollback?: boolean;
  error?: string;
}

export interface StarRuntimeActionResult {
  ok: boolean;
  error?: string;
}

const STAR_PROGRESS_CHANNEL = "shell:star-install-progress";
const UNIFIED_AUTH_CHANGED_CHANNEL = "shell:unified-auth-changed";
const MANAGED_CAPABILITIES_CHANGED_CHANNEL = "shell:managed-capabilities-changed";
const NETWORK_STATUS_CHANGED_CHANNEL = "shell:network-status-changed";
const STAR_MEMORY_CHANGED_CHANNEL = "shell:star-memory-changed";

/**
 * Attached ONLY to the local settings BrowserWindow. The remote web window
 * never receives `shellSetupAPI`, so a served page cannot rewrite the server
 * URL or enable certificate trust.
 */
const shellSetupAPI = {
  platform: process.platform,
  getSystemPermissions: (): Promise<SystemPermissionsSnapshot> =>
    ipcRenderer.invoke("setup:get-system-permissions"),
  requestPermission: (id: SystemPermissionId): Promise<SystemPermissionActionResult> =>
    ipcRenderer.invoke("setup:request-permission", id),
  testPermission: (id: SystemPermissionId): Promise<SystemPermissionActionResult> =>
    ipcRenderer.invoke("setup:test-permission", id),
  openPermissionSettings: (id: SystemPermissionId): Promise<SystemPermissionActionResult> =>
    ipcRenderer.invoke("setup:open-permission-settings", id),
  onSelectSection: (callback: (section: SettingsSectionId) => void): (() => void) => {
    const channel = "shell:setup-select-section";
    const handler = (_event: Electron.IpcRendererEvent, section: unknown): void => {
      if (section === "account" || section === "star" || section === "permissions" || section === "network") {
        callback(section);
      }
    };
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  onWindowFocused: (callback: () => void): (() => void) => {
    const channel = "shell:setup-window-focused";
    const handler = (): void => callback();
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  getConfig: (): Promise<ShellConfig | null> => ipcRenderer.invoke("shell:setup-get"),
  saveConfig: (config: Partial<ShellConfig>): Promise<SetupSaveResult> =>
    ipcRenderer.invoke("shell:setup-save", config),
  detectStar: (): Promise<DetectedHelixHelm> =>
    ipcRenderer.invoke("shell:setup-detect-star"),
  checkStarRuntime: (): Promise<StarRuntimeCheckSummary> =>
    ipcRenderer.invoke("shell:setup-check-star"),
  installStarRuntime: (): Promise<StarRuntimeActionResult> =>
    ipcRenderer.invoke("shell:setup-install-star"),
  rollbackStarRuntime: (): Promise<StarRuntimeActionResult> =>
    ipcRenderer.invoke("shell:setup-rollback-star"),
  getUnifiedAuthStatus: (): Promise<UnifiedAuthSnapshot> =>
    ipcRenderer.invoke("setup:get-unified-auth"),
  syncUnifiedAuth: (): Promise<UnifiedAuthSnapshot> =>
    ipcRenderer.invoke("setup:sync-unified-auth"),
  unlinkUnifiedAuth: (): Promise<UnifiedAuthSnapshot> =>
    ipcRenderer.invoke("setup:unlink-unified-auth"),
  openTeamLogin: (): Promise<void> =>
    ipcRenderer.invoke("setup:open-team-login"),
  getManagedCapabilities: (): Promise<ManagedCapabilitiesSnapshot> =>
    ipcRenderer.invoke("setup:get-managed-capabilities"),
  refreshManagedCapabilities: (): Promise<ManagedCapabilitiesSnapshot> =>
    ipcRenderer.invoke("setup:refresh-managed-capabilities"),
  setManagedCapabilities: (
    patch: Partial<StarCapabilitiesConfig>,
  ): Promise<ManagedCapabilitiesSnapshot> =>
    ipcRenderer.invoke("setup:set-managed-capabilities", patch),
  getStarMemoryStatus: (): Promise<StarMemorySnapshot | null> =>
    ipcRenderer.invoke("setup:get-star-memory"),
  probeStarMemory: (): Promise<StarMemorySnapshot> =>
    ipcRenderer.invoke("setup:probe-star-memory"),
  rebuildStarMemoryIndex: (): Promise<StarMemorySnapshot> =>
    ipcRenderer.invoke("setup:rebuild-star-memory-index"),
  installStarMemoryAgents: (agentIds: StarMemoryAgentId[]): Promise<StarMemorySnapshot> =>
    ipcRenderer.invoke("setup:install-star-memory-agents", agentIds),
  uninstallStarMemoryAgents: (agentIds: StarMemoryAgentId[]): Promise<StarMemorySnapshot> =>
    ipcRenderer.invoke("setup:uninstall-star-memory-agents", agentIds),
  onStarMemoryChanged: (callback: (snapshot: StarMemorySnapshot) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (snapshot && typeof snapshot === "object") callback(snapshot as StarMemorySnapshot);
    };
    ipcRenderer.on(STAR_MEMORY_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(STAR_MEMORY_CHANGED_CHANNEL, handler);
    };
  },
  getNetworkStatus: (): Promise<NetworkTransportSnapshot> =>
    ipcRenderer.invoke("setup:get-network-status"),
  probeNetwork: (): Promise<NetworkTransportSnapshot> =>
    ipcRenderer.invoke("setup:probe-network"),
  onNetworkStatusChanged: (
    callback: (snapshot: NetworkTransportSnapshot) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (snapshot && typeof snapshot === "object") {
        callback(snapshot as NetworkTransportSnapshot);
      }
    };
    ipcRenderer.on(NETWORK_STATUS_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(NETWORK_STATUS_CHANGED_CHANNEL, handler);
    };
  },
  onManagedCapabilitiesChanged: (
    callback: (snapshot: ManagedCapabilitiesSnapshot) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (snapshot && typeof snapshot === "object") {
        callback(snapshot as ManagedCapabilitiesSnapshot);
      }
    };
    ipcRenderer.on(MANAGED_CAPABILITIES_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(MANAGED_CAPABILITIES_CHANGED_CHANNEL, handler);
    };
  },
  onUnifiedAuthChanged: (
    callback: (snapshot: UnifiedAuthSnapshot) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: unknown): void => {
      if (snapshot && typeof snapshot === "object") {
        callback(snapshot as UnifiedAuthSnapshot);
      }
    };
    ipcRenderer.on(UNIFIED_AUTH_CHANGED_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(UNIFIED_AUTH_CHANGED_CHANNEL, handler);
    };
  },
  onStarInstallProgress: (
    callback: (progress: StarRuntimeInstallProgress) => void,
  ): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: unknown): void => {
      if (progress && typeof progress === "object") {
        callback(progress as StarRuntimeInstallProgress);
      }
    };
    ipcRenderer.on(STAR_PROGRESS_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(STAR_PROGRESS_CHANNEL, handler);
    };
  },
};

contextBridge.exposeInMainWorld("shellSetupAPI", shellSetupAPI);
