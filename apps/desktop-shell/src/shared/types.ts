/** The persisted runtime configuration of the desktop shell. */
export interface ShellConfig {
  /** https origin, or http only for loopback hosts; normalized without a trailing slash. */
  serverUrl: string;
  /**
   * Trust a self-signed certificate for this server. Scoped strictly to the
   * exact host of `serverUrl`; every other host is still rejected.
   */
  allowSelfSignedCert: boolean;
  /** Optional manual override; normally discovered from `${serverUrl}/api/config`. */
  collabSpaceHostOverride?: string;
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
