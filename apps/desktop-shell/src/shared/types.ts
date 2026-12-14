/** The three destinations the unified shell can activate. */
export type DesktopViewId = "star" | "bayclaw";

/** Effective visual appearance mirrored across shell chrome surfaces. */
export type ShellChromeTheme = "light" | "dark";

/**
 * How the Star (HelixHelm) runtime is hosted: managed by this shell, attached
 * to an already running external instance, or pointed at a remote deployment.
 */
export type StarMode = "local" | "attached" | "remote";

export type SettingsSectionId = "account" | "star" | "permissions" | "network";
export type SystemPermissionId =
  | "local_network"
  | "microphone"
  | "full_disk_access"
  | "automation"
  | "notifications"
  | "screen_recording"
  | "accessibility";
export type SystemPermissionStatus =
  | "granted"
  | "denied"
  | "not-determined"
  | "restricted"
  | "manual"
  | "needs-check"
  | "unsupported";
export type SystemPermissionTier = "core" | "advanced";

export interface WechatDiskAccessHint {
  platform: NodeJS.Platform;
  wechatInstalled: boolean;
  readable: boolean;
  needsPermission: boolean;
  message: string;
}

export interface SystemPermissionItemSnapshot {
  id: SystemPermissionId;
  tier: SystemPermissionTier;
  title: string;
  description: string;
  status: SystemPermissionStatus;
  statusLabel: string;
  tone: "ok" | "warn" | "danger" | "idle";
  detail?: string;
  canRequest: boolean;
  requestLabel?: string;
  canOpenSettings: boolean;
  openSettingsLabel?: string;
  canTest?: boolean;
  testLabel?: string;
  needsRestartHint?: boolean;
}

export interface SystemPermissionActionResult {
  ok: boolean;
  message?: string;
  tone?: SystemPermissionItemSnapshot["tone"];
  snapshot: SystemPermissionsSnapshot;
}

export interface SystemPermissionsSnapshot {
  platform: NodeJS.Platform;
  checkedAt: string;
  starMode: StarMode | null;
  herdrHostHint: string | null;
  isAdHocSigned: boolean | null;
  wechatDiskAccess: WechatDiskAccessHint;
  attentionCount: number;
  items: SystemPermissionItemSnapshot[];
}

export interface StarDesktopPermissionsAPI {
  openSystemPermissions(): Promise<{ ok: boolean }>;
  getWechatDiskAccessHint(): Promise<WechatDiskAccessHint>;
  getComputerControlPermissions(): Promise<ComputerControlPermissionsHint>;
  openSystemPermission(id: "accessibility" | "screen_recording"): Promise<{ ok: boolean }>;
}

export type ComputerControlPermissionState = "granted" | "denied" | "not-determined" | "manual" | "unsupported";

export interface ComputerControlPermissionsHint {
  platform: "darwin" | "win32" | "linux" | "unsupported";
  supported: boolean;
  ready: boolean;
  accessibility: ComputerControlPermissionState;
  screenRecording: ComputerControlPermissionState;
  adHocSigned: boolean;
}

/** Which view the shell shows after launch when Star is enabled. */
export type StarLandingPreference = "star" | "bayclaw" | "last";

/** Whether a Star AI capability routes through the team gateway or uses BYOK. */
export type StarCapabilityMode = "managed" | "byok";

export type StarMemoryHealthStatus =
  | "healthy"
  | "repaired"
  | "degraded"
  | "unavailable"
  | "error"
  | "checking";

export type StarMemoryAgentId =
  | "claude-code"
  | "codex"
  | "opencode"
  | "antigravity"
  | "gemini-cli"
  | "cursor"
  | "pi";

export type StarMemoryAgentInstallState =
  | "installed"
  | "partial"
  | "not_installed"
  | "skipped_existing_memory"
  | "skipped_symlink"
  | "error";

export interface StarMemoryAgentStatus {
  id: StarMemoryAgentId;
  label: string;
  detected: boolean;
  state: StarMemoryAgentInstallState;
  mcpConfigPath: string;
  mcpConfigured: boolean;
  existingMemoryMcpNames: string[];
  shellFilePath: string | null;
  shellConfigured: boolean;
  existingMemoryShellDetected: boolean;
  symlinkSkipped: boolean;
  needsAgentRestart: boolean;
  detail: string;
}

export interface StarMemoryStarStatus {
  enabled: boolean;
  state:
    | "configured"
    | "skipped_existing_memory"
    | "not_configured"
    | "unavailable"
    | "error";
  existingMemoryMcpNames: string[];
  detail: string;
}

export interface StarMemorySnapshot {
  healthStatus: StarMemoryHealthStatus;
  healthMessage: string;
  rootDir: string;
  cliBinary: string | null;
  profileCount: number;
  conceptCount: number;
  lastCheckedAt: string | null;
  lastRepairedAt: string | null;
  consecutiveFailures: number;
  star: StarMemoryStarStatus;
  agents: StarMemoryAgentStatus[];
  promptAnswered: boolean;
  eligibleAgentIds: StarMemoryAgentId[];
}

export interface StarCapabilitiesConfig {
  llm: StarCapabilityMode;
  embedding: StarCapabilityMode;
  webSearch: StarCapabilityMode;
  imageGen: StarCapabilityMode;
}

export interface ManagedAiModelDescriptor {
  id: string;
  name: string;
  api?: string;
  contextWindow?: number;
  contextTokens?: number;
  reasoning?: boolean;
  input?: string[];
}

export interface ManagedImageModelDescriptor {
  id: string;
  name: string;
  default?: boolean;
  supportsEdit?: boolean;
  sizes?: string[];
  qualities?: string[];
  outputFormats?: string[];
  maxCount?: number;
}

export interface ManagedImageDefaults {
  size: string;
  quality: string;
  outputFormat: string;
}

export interface ManagedAiQuotaSummary {
  dailyTokenLimit: number;
  usedTokensToday: number;
  dailySearchLimit: number;
  usedSearchesToday: number;
  dailyImageLimit?: number;
  usedImagesToday?: number;
}

export type StarMicPermission =
  | "granted" | "denied" | "not-determined" | "restricted" | "unsupported";

export type StarVoiceErrorCode =
  | "unauthenticated" | "policy_disabled" | "ai_gateway_disabled" | "asr_not_configured"
  | "quota_exceeded" | "too_many_sessions" | "bad_request" | "session_too_long"
  | "idle_timeout" | "upstream_unavailable" | "upstream_error" | "internal"
  | "signed_out" | "network" | "busy";

export interface StarVoiceAvailability {
  enabled: boolean;
  reason?: "signed_out" | "asr_not_configured" | "ai_gateway_disabled"
    | "policy_disabled" | "offline" | "unknown";
  maxSessionSeconds?: number;
}

export interface StarVoiceHotword {
  word: string;
  weight?: number;
}

export type StarVoiceStartResult =
  | { ok: true; sessionId: string; maxSessionMs: number }
  | { ok: false; code: StarVoiceErrorCode; message: string; retryable: boolean };

export type StarVoiceEvent =
  | { sessionId: string; type: "partial"; index: number; text: string }
  | { sessionId: string; type: "segment"; index: number; text: string; startMs: number; endMs: number }
  | { sessionId: string; type: "end"; audioMs: number }
  | { sessionId: string; type: "error"; code: StarVoiceErrorCode; message: string; retryable: boolean };

export interface StarDesktopVoiceAPI {
  getAvailability(): Promise<StarVoiceAvailability>;
  getMicPermission(): Promise<StarMicPermission>;
  requestMicPermission(): Promise<StarMicPermission>;
  openMicSettings(): Promise<{ ok: boolean }>;
  start(options?: { hotwords?: StarVoiceHotword[] }): Promise<StarVoiceStartResult>;
  sendAudio(sessionId: string, pcm: ArrayBuffer): void;
  stop(sessionId: string): Promise<{ ok: boolean }>;
  cancel(sessionId: string): void;
  onEvent(callback: (event: StarVoiceEvent) => void): () => void;
}

export interface StarWindowAttention {
  attended: boolean;
}

export interface StarDesktopWindowAPI {
  getAttention(): Promise<StarWindowAttention>;
  onAttentionChanged(callback: (state: StarWindowAttention) => void): () => void;
}

export interface ManagedCapabilitiesServerConfig {
  schemaVersion: 1;
  enabled: boolean;
  userEnabled: boolean;
  policyRevision: string;
  usageMetering?: {
    enabled: boolean;
    idempotency: boolean;
    retryWindowSeconds: number;
  };
  endpoints: {
    llmBasePath: string;
    embeddingBasePath: string;
    searchPath: string;
    imageBasePath: string;
    usagePath: string;
  };
  llm: {
    enabled: boolean;
    defaultModel: string;
    models: ManagedAiModelDescriptor[];
  };
  embedding: {
    enabled: boolean;
    model: string;
    dimensions: number;
  };
  webSearch: {
    enabled: boolean;
    provider: string;
    upstream?: string;
    fallbackConfigured?: boolean;
  };
  imageGen: {
    enabled: boolean;
    defaultModel: string;
    models: ManagedImageModelDescriptor[];
    defaults: ManagedImageDefaults;
    fallbackConfigured: boolean;
    fallbackModel?: string;
    dailyLimit: number;
    usedToday: number;
  };
  asr: {
    enabled: boolean;
    maxSessionSeconds?: number;
    dailySeconds?: number;
    usedSecondsToday?: number;
  };
  quota: ManagedAiQuotaSummary;
}

export interface ManagedCapabilitiesSnapshot {
  status: "ready" | "disabled" | "signed_out" | "offline" | "error";
  /** Loopback base URL (`http://127.0.0.1:<port>`) only; never carries any token. */
  localProxyUrl: string | null;
  modes: StarCapabilitiesConfig;
  server: ManagedCapabilitiesServerConfig | null;
  lastSyncedAt: string | null;
  embeddingReindexNotice: string | null;
  error?: string;
}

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
  /**
   * Automatically update the managed Star runtime (and re-seed its skills) when
   * a newer release is published. Defaults to `true` when omitted.
   */
  autoUpdate?: boolean;
  /** Show the Star floating orb by default. Defaults to `true` when omitted. */
  floatingEnabled?: boolean;
  /** Per-capability managed vs. BYOK routing preferences. */
  capabilities?: StarCapabilitiesConfig;
}

export interface HerdrConfig {
  enabled: boolean;
  autoDiscoverAgents: boolean;
}

export interface TunnelConfig {
  /** Enable app-scoped LAN-direct + tsnet seamless tunnel via bayclaw-netd. */
  enabled: boolean;
  /** Canonical hostname routed through bayclaw-netd (e.g. "bayclaw.example.com"). */
  canonicalHost?: string;
  /** Office LAN direct host:port (e.g. "10.0.0.10:13000"). */
  lanAddr?: string;
  /** Optional public bootstrap login URL for first-time off-site sign-in. */
  bootstrapAuthUrl?: string;
}

export type NetworkTransportState =
  | "disabled"
  | "starting"
  | "lan"
  | "tsnet_p2p"
  | "tsnet_derp"
  | "offline"
  | "error";

export interface NetworkTransportSnapshot {
  state: NetworkTransportState;
  enrolled: boolean;
  tunnelReady: boolean;
  relay: string | null;
  lanBlockedByOSPermission: boolean;
  canonicalHost: string | null;
  proxyPort: number | null;
  rttMs: number | null;
  lastCheckedAt: string | null;
  error?: string;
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
  /** App-scoped LAN-direct + tsnet seamless tunnel configuration. */
  tunnel?: TunnelConfig;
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
  managedInstalled?: boolean;
  managedVersion?: string | null;
  latestVersion: string | null;
  availableVersion: string | null;
  canInstall: boolean;
  canRollback: boolean;
  reason?: string;
}

/**
 * Coarse lifecycle of the one-time BayClaw login that the shell mirrors into
 * the local CLI profile and the managed Star runtime.
 */
export type UnifiedAuthStatus =
  | "signed_in"
  | "signed_out"
  | "syncing"
  | "unlinked"
  | "error";

/** The signed-in person, as reported by the BayClaw server. */
export interface UnifiedAuthUser {
  id: string;
  name: string;
  email: string;
  avatarUrl?: string | null;
}

/** One workspace the signed-in person belongs to. */
export interface UnifiedAuthWorkspace {
  id: string;
  name: string;
  slug: string;
}

/** How the managed Star runtime accepted the mirrored identity. */
export type UnifiedAuthStarHandshake = "pending" | "ok" | "fallback" | "skipped";

/** Safe categories only. Never forward host errors or session details to Settings. */
export type UnifiedAuthStarHandshakeReason =
  | "unavailable"
  | "missing_token"
  | "unauthorized"
  | "unsupported"
  | "invalid_identity"
  | "busy"
  | "gateway"
  | "timeout"
  | "network"
  | "invalid_response"
  | "identity"
  | "cookies"
  | "session"
  | "unknown";

/**
 * Everything the shell renders for unified auth. Deliberately metadata-only:
 * raw PATs and browser cookies never cross this boundary.
 */
export interface UnifiedAuthSnapshot {
  status: UnifiedAuthStatus;
  user: UnifiedAuthUser | null;
  workspaces: UnifiedAuthWorkspace[];
  activeWorkspaceId: string | null;
  profileName: string | null;
  profileLinked: boolean;
  globalSeeded: boolean;
  starHandshake: UnifiedAuthStarHandshake;
  starHandshakeReason?: UnifiedAuthStarHandshakeReason;
  tokenExpiresAt: string | null;
  lastSyncedAt: string | null;
  serverUrl: string | null;
  error?: string;
}

/** The identity shape the managed Star runtime accepts from the host shell. */
export interface StarOwnerIdentity {
  userId: string;
  email: string;
  displayName: string;
}

/** Everything the local Star status page needs to render itself. */
export interface StarStatusSnapshot {
  status: StarRuntimeStatus;
  install: StarInstallSnapshot;
  helixhelmDetected: boolean;
  cli: StarCliLinkStatus;
  progress: StarRuntimeInstallProgress | null;
  /** Read-only unified account state; omitted when the shell has none yet. */
  unifiedAuth?: UnifiedAuthSnapshot;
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
  title?: string;
  runId?: string;
  source?: string;
  turn?: number;
  exitCode?: number | null;
  reason?: string;
  where?: string;
  createdAt?: string;
  finishedAt?: string;
  labels?: Record<string, string>;
  machine?: string;
  keep?: boolean;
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
  binaryPath?: string | null;
  capabilities?: string[];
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
  title?: string;
  runId?: string;
  source?: string;
  parent?: string;
  turn?: number;
  exitCode?: number | null;
  reason?: string;
  where?: string;
  createdAt?: string;
  updatedAt?: string;
  finishedAt?: string;
  labels?: Record<string, string>;
  machine?: string;
  keep?: boolean;
}

/**
 * Local execution snapshot shared by the Star page and shell drawer.
 */
export interface MonitorSnapshot {
  theme?: ShellChromeTheme;
  herdrAvailable: boolean;
  herdrAppAvailable: boolean;
  hcBinary?: string | null;
  hcVersion?: string | null;
  managedActiveCount?: number;
  managedBlockedCount?: number;
  recentCompletedCount?: number;
  drawerOpen?: boolean;
  drawerAddress?: string | null;
  agents: MonitorAgentPill[];
  terminals: MonitorTerminalView[];
}

/** Payload sent to the Layer 1 global bottom activity bar. */
export interface ActivityBarSnapshot {
  theme?: ShellChromeTheme;
  visible: boolean;
  drawerOpen: boolean;
  drawerAddress: string | null;
  activeCount: number;
  blockedCount: number;
  recentCompletedCount: number;
  primaryTask: MonitorTerminalView | null;
  tasks: MonitorTerminalView[];
  latestLine: string;
}

export interface LocalRunArtifactEntry {
  name: string;
  path: string;
  size: number;
  isDirectory: boolean;
  updatedAt: string;
}

export interface LocalRunSpecResult {
  ok: boolean;
  runId: string;
  runDir: string;
  specExists: boolean;
  specPath: string;
  specContent: string;
  truncated?: boolean;
  artifacts: LocalRunArtifactEntry[];
  error?: string;
}

/** Narrow read-only task metadata pushed to Star chat view; never carries paths or commands. */
export interface StarLocalAgentCardSummary {
  address: string;
  name: string;
  title?: string;
  runId?: string;
  agentId?: string;
  source?: string;
  status: HerdrAgentStatus;
  alive: boolean;
  managedByBayclaw: boolean;
  exitCode?: number | null;
  turn?: number;
  createdAt?: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface ManualDispatchRequest {
  agentId: string;
  name?: string;
  title?: string;
  cwd?: string;
  prompt?: string;
}

export interface HerdrPaneNode {
  id: string;
  type: "block" | "row" | "column";
  content?: { terminal?: string; mod?: string; props?: Record<string, unknown> };
  children?: HerdrPaneNode[];
  weights?: number[];
}

export interface HerdrTabLayout {
  id: string;
  name: string;
  root: HerdrPaneNode;
}

export interface HerdrSpaceLayout {
  id: string;
  name: string;
  folder: string;
  machine?: string | null;
  tabs: HerdrTabLayout[];
}

export interface HerdrMachineInfo {
  name: string;
  host?: string;
  state: string;
  temporary?: boolean;
  version?: string;
}

export interface HerdrWorkspaceDoc {
  version: number;
  spaces: HerdrSpaceLayout[];
  machines: HerdrMachineInfo[];
  machineVersions?: Record<string, number>;
}

export interface PtyAttachRequest {
  terminal: string;
  cols: number;
  rows: number;
  history?: number;
  observe?: boolean;
}

export interface PtyAttachResult {
  ok: boolean;
  sessionId?: string;
  cols?: number;
  rows?: number;
  error?: string;
}

export interface PtyDataEvent {
  sessionId: string;
  data: Uint8Array;
}

export interface PtyClosedEvent {
  sessionId: string;
  reason?: string;
}

export interface StartInteractiveSessionRequest {
  program: string;
  cwd?: string;
  name?: string;
  spaceId?: string;
  tabId?: string;
  splitDirection?: "right" | "down";
  splitTargetPaneId?: string;
  machine?: string;
  prompt?: string;
}

export interface StartInteractiveSessionResult {
  ok: boolean;
  address?: string;
  spaceId?: string;
  tabId?: string;
  paneId?: string;
  error?: string;
}

export interface ClosePaneRequest {
  spaceId: string;
  tabId: string;
  paneId: string;
  machine?: string;
}

export interface CloseTabRequest {
  spaceId: string;
  tabId: string;
  machine?: string;
}

export interface RenameSpaceRequest {
  spaceId: string;
  name: string;
  machine?: string;
}

export interface RenameTabRequest {
  spaceId: string;
  tabId: string;
  name: string;
  machine?: string;
}

export type NotificationSource = "bayclaw" | "star" | "herdr";

export interface ShellViewBadgeSummary {
  theme?: ShellChromeTheme;
  platform?: NodeJS.Platform;
  isFullScreen?: boolean;
  activeView: DesktopViewId;
  starEnabled: boolean;
  starState: StarLifecycleState;
  bayclawUnread: number;
  starUnread: number;
  activeAgentCount: number;
  blockedAgentCount: number;
  /** Drives the rail account indicator; never carries a token or cookie. */
  unifiedAuthStatus?: UnifiedAuthStatus;
  unifiedUserName?: string | null;
  unifiedUserEmail?: string | null;
  /** Drives the minimal 8px rail network dot when tunnel mode is enabled. */
  tunnelEnabled?: boolean;
  networkTransport?: NetworkTransportSnapshot;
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

/**
 * A native OS banner requested by the Star (HelixHelm / OpenClaw) view for
 * an agent reply, run error, or todo reminder.
 */
export interface StarNotificationPayload {
  id: string;
  title: string;
  body: string;
  sessionKey?: string;
  agentId?: string;
  runId?: string;
  todoId?: string;
  todoSource?: "local" | "bayclaw";
  tone?: "reply" | "error" | "reminder";
}

export interface StarOpenTodoPayload {
  todoId: string;
  todoSource?: "local" | "bayclaw";
}

export type BayClawTabRouteKind =
  | "home"
  | "inbox"
  | "issues"
  | "projects"
  | "cockpit"
  | "chat"
  | "agents"
  | "settings"
  | "docs"
  | "other";

export interface BayClawTabSummary {
  id: string;
  url: string;
  path: string;
  title: string;
  pinned: boolean;
  loading: boolean;
  active: boolean;
  hibernated: boolean;
  routeKind: BayClawTabRouteKind;
  workspaceSlug: string | null;
}

export interface BayClawTabBarState {
  theme?: ShellChromeTheme;
  /** Clears the macOS traffic lights while the rail is hidden outside fullscreen. */
  trafficLightInset?: boolean;
  activePath?: string;
  canCopyShareLink?: boolean;
  tabs: BayClawTabSummary[];
  activeTabId: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
  canReopenClosed: boolean;
}

export interface OpenTabOptions {
  title?: string;
  activate?: boolean;
  dedupe?: boolean;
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
