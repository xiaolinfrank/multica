/** The three destinations the unified shell can activate. */
export type DesktopViewId = "star" | "bayclaw" | "monitor";

/**
 * How the Star (HelixHelm) runtime is hosted: managed by this shell, attached
 * to an already running external instance, or pointed at a remote deployment.
 */
export type StarMode = "local" | "attached" | "remote";

/** Which view the shell shows after launch when Star is enabled. */
export type StarLandingPreference = "star" | "bayclaw" | "last";

export interface StarConfig {
  enabled: boolean;
  mode: StarMode;
  defaultLanding: StarLandingPreference;
  /** Managed runtime and data root; empty uses the platform default. */
  instanceDir?: string;
  /** Remote Star HTTPS URL, used only when `mode` is `"remote"`. */
  remoteUrl?: string;
  /** Optional runtime manifest path under the configured server origin. */
  runtimeManifestPath?: string;
}

export interface HerdrConfig {
  enabled: boolean;
  autoDiscoverAgents: boolean;
}

/** The persisted runtime configuration of the desktop shell. */
export interface ShellConfig {
  /**
   * https origin, or http only for loopback hosts; normalized without a
   * trailing slash.
   */
  serverUrl: string;
  /**
   * Trust a self-signed certificate for this server. Scoped strictly to the
   * exact host of `serverUrl`; every other host is still rejected.
   */
  allowSelfSignedCert: boolean;
  /** Optional manual override; normally discovered from `${serverUrl}/api/config`. */
  collabSpaceHostOverride?: string;
  /** Present only for configs that opt into the unified desktop layout. */
  schemaVersion?: 2;
  /** Star personal-assistant configuration; omitted keeps the lean team shell. */
  star?: StarConfig;
  /** Herdr local-agent orchestration configuration. */
  herdr?: HerdrConfig;
}

/** Lifecycle of the Star runtime as observed by the shell supervisor. */
export type StarLifecycleState =
  | "not_installed"
  | "installing"
  | "stopped"
  | "starting"
  | "running"
  | "degraded"
  | "stopping"
  | "error";

export interface StarRuntimeStatus {
  state: StarLifecycleState;
  mode: StarMode;
  entryUrl: string | null;
  workbenchPort: number | null;
  gatewayPort: number | null;
  instanceId: string | null;
  version: string | null;
  error?: string;
}

/** One-click team-login state of the bundled Star (multica) CLI profile. */
export interface StarCliLinkStatus {
  profileName: string;
  profileConfigPath: string;
  cliBinary: string | null;
  linked: boolean;
  serverMatches: boolean;
  caConfigured: boolean;
  serverUrl?: string;
  workspaceId?: string;
}

/** Progress reported while installing the managed Star runtime. */
export interface StarRuntimeInstallProgress {
  stage:
    | "checking"
    | "downloading"
    | "verifying"
    | "extracting"
    | "switching"
    | "ready"
    | "error";
  percent: number | null;
  message: string;
  version?: string;
}

/** Install/update availability rendered by the Star status page. */
export interface StarInstallSnapshot {
  installedVersion: string | null;
  latestVersion: string | null;
  availableVersion: string | null;
  canInstall: boolean;
  canRollback: boolean;
  reason?: string;
}

/** Everything the local Star status page needs to render itself. */
export interface StarStatusSnapshot {
  status: StarRuntimeStatus;
  install: StarInstallSnapshot;
  helixhelmDetected: boolean;
  cli: StarCliLinkStatus;
  progress: StarRuntimeInstallProgress | null;
}

/** A local HelixHelm installation detected by the settings page. */export interface DetectedHelixHelm {
  found: boolean;
  instanceDir: string;
  instanceId: string | null;
  version: string | null;
  workbenchPort: number | null;
  gatewayPort: number | null;
  running: boolean;
  entryUrl: string | null;
}

/** Agent execution status reported by `hc` (OSC 7501 and labels). */
export type HerdrAgentStatus =
  | "working"
  | "blocked"
  | "done"
  | "idle"
  | "exited"
  | "unknown";

export interface HerdrTerminalSummary {
  address: string;
  name: string;
  status: HerdrAgentStatus;
  cwd: string;
  command: string;
  managedByBayclaw: boolean;
  agentId?: string;
  parent?: string;
  alive: boolean;
  updatedAt: string;
}

export interface LocalAgentDescriptor {
  id: string;
  label: string;
  available: boolean;
  binaryPath: string | null;
  version?: string;
  capabilities: string[];
  nonInteractiveArgs: string[];
  stripProxyEnv?: boolean;
  hint?: string;
}

export interface LocalAgentRegistryFile {
  schemaVersion: 1;
  updatedAt: string;
  platform: string;
  hcBinary: string | null;
  herdrAppAvailable: boolean;
  agents: LocalAgentDescriptor[];
}

/** One agent pill rendered by the local Agent monitor. */
export interface MonitorAgentPill {
  id: string;
  label: string;
  available: boolean;
  hint?: string;
}

/** One terminal row rendered by the local Agent monitor. */
export interface MonitorTerminalView {
  address: string;
  name: string;
  status: string;
  cwd: string;
  command: string;
  agentId?: string;
  alive?: boolean;
  managedByBayclaw?: boolean;
}

/**
 * The exact payload `monitor:get-snapshot` and `monitor:snapshot-changed` send
 * to the monitor view. Every field is present so the renderer never has to
 * guard the shape.
 */
export interface MonitorSnapshot {
  herdrAvailable: boolean;
  herdrAppAvailable: boolean;
  agents: MonitorAgentPill[];
  terminals: MonitorTerminalView[];
}

export type NotificationSource = "bayclaw" | "star" | "herdr";

export interface ShellViewBadgeSummary {
  activeView: DesktopViewId;
  starEnabled: boolean;
  starState: StarLifecycleState;
  bayclawUnread: number;
  starUnread: number;
  activeAgentCount: number;
  blockedAgentCount: number;
}

/**
 * `allowNasMount: false` keeps the shell away from the deployment's NAS host:
 * the web UI sets it for workspaces whose shared directory is not a NAS share,
 * so a `/Volumes/*` or `/Users/*` path opens on this machine as-is.
 */
export interface OpenLocalPathOptions {
  allowNasMount?: boolean;
}

export type OpenLocalPathResult =
  | { ok: true; action: "opened" | "revealed" }
  | {
      ok: false;
      reason:
        | "invalid"
        | "not_found"
        | "error"
        | "unsupported"
        | "untrusted_host"
        | "untrusted_origin";
      error?: string;
    };

/**
 * A native OS banner requested by the trusted web UI. `slug` is empty when the
 * source workspace could not be resolved, in which case a click only focuses
 * the app instead of navigating.
 */
export interface NativeNotificationPayload {
  slug: string;
  itemId: string;
  issueKey?: string;
  chatSessionId?: string;
  title: string;
  body: string;
}

/** What the main process forwards to a listening renderer on notification click. */
export interface InboxOpenPayload {
  slug: string;
  itemId: string;
  issueKey?: string;
  chatSessionId?: string;
}

export interface ShellInfo {
  name: "bayclaw-desktop-shell";
  version: string;
  platform: string;
  serverUrl: string;
  collabSpaceHost: string;
}

/** Where an open request originated: the trusted web UI or an external deep link. */
export type OpenPathSource = "ipc" | "protocol";
