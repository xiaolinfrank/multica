import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type {
  ClosePaneRequest,
  CloseTabRequest,
  HerdrMachineInfo,
  HerdrPaneNode,
  HerdrSpaceLayout,
  HerdrTabLayout,
  HerdrWorkspaceDoc,
  LocalAgentRegistryFile,
  RenameSpaceRequest,
  RenameTabRequest,
  StartInteractiveSessionRequest,
  StartInteractiveSessionResult,
} from "../shared/types";
import type { HerdrPtyClient } from "./herdr-pty-client";

export type HerdrWorkspaceRpcClient = Pick<HerdrPtyClient, "callRpc">;

export const HERDR_APP_DOC_NAME = "herdr-app";
export const DEFAULT_REMOTE_DOC_TIMEOUT_MS = 2_500;

export const ALLOWED_INTERACTIVE_PROGRAMS = [
  "shell",
  "opencode",
  "codex",
  "claude-code",
  "kimi-cli",
  "gemini-cli",
  "antigravity",
] as const;

export type AllowedInteractiveProgram =
  (typeof ALLOWED_INTERACTIVE_PROGRAMS)[number];

const ALLOWED_PROGRAM_SET = new Set<string>(ALLOWED_INTERACTIVE_PROGRAMS);

const REMOTE_PROGRAM_COMMANDS: Readonly<Record<string, string>> = {
  opencode: "opencode",
  codex: "codex",
  "claude-code": "claude",
  "kimi-cli": "kimi",
  "gemini-cli": "gemini",
  antigravity: "agy",
};

const SAFE_ID_RE = /^[A-Za-z0-9._:-]+$/;
const SAFE_MACHINE_RE = /^[A-Za-z0-9._:-]+$/;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 128;
const MAX_CWD_LENGTH = 1024;
const MAX_PROMPT_LENGTH = 32_768;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function isValidHerdrId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  if (value.includes("..")) return false;
  return SAFE_ID_RE.test(value);
}

export function isValidHerdrMachineName(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  if (value.includes("..")) return false;
  return SAFE_MACHINE_RE.test(value);
}

/** Generates random 32-hex IDs matching Herdr's format (`sp...`, `tb...`, `p...`). */
export function generateHerdrId(prefix: "sp" | "tb" | "p"): string {
  return `${prefix}${randomBytes(16).toString("hex")}`;
}

export function qualifyTerminalAddress(
  address: string,
  machineName?: string | null,
): string {
  if (!machineName || !address) return address;
  if (address.includes("/")) return address;
  return `${machineName}/${address}`;
}

export function stripMachinePrefix(
  value: string,
  machineName?: string | null,
): string {
  if (!machineName || !value) return value;
  const prefix = `${machineName}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

function resolveMachineAndBareId(
  rawId: string,
  explicitMachine?: string,
): { machine?: string; bareId: string } | null {
  if (typeof rawId !== "string" || !rawId) return null;
  if (explicitMachine !== undefined && explicitMachine !== "") {
    if (!isValidHerdrMachineName(explicitMachine)) return null;
    const bareId = stripMachinePrefix(rawId, explicitMachine);
    if (!isValidHerdrId(bareId)) return null;
    return { machine: explicitMachine, bareId };
  }
  const slashIndex = rawId.indexOf("/");
  if (slashIndex !== -1) {
    const machine = rawId.slice(0, slashIndex);
    const bareId = rawId.slice(slashIndex + 1);
    if (!isValidHerdrMachineName(machine) || !isValidHerdrId(bareId)) return null;
    return { machine, bareId };
  }
  if (!isValidHerdrId(rawId)) return null;
  return { bareId: rawId };
}

function normalizePaneNode(
  raw: unknown,
  machineName?: string,
  stripPrefix?: string,
): HerdrPaneNode | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (typeof record.id !== "string" || !record.id) return null;

  const rawType = record.type;
  let type: HerdrPaneNode["type"];
  if (rawType === "block" || rawType === "row" || rawType === "column") {
    type = rawType;
  } else if (Array.isArray(record.children)) {
    type = "row";
  } else {
    type = "block";
  }

  // Spread the raw record first so unknown native Herdr fields survive round-trips.
  const normalized: Record<string, unknown> = {
    ...record,
    id: record.id,
    type,
  };

  const rawContent = asRecord(record.content);
  if (rawContent) {
    const contentCopy: Record<string, unknown> = { ...rawContent };
    if (typeof rawContent.terminal === "string" && rawContent.terminal) {
      let terminal = rawContent.terminal;
      if (stripPrefix) {
        terminal = stripMachinePrefix(terminal, stripPrefix);
      }
      if (machineName) {
        terminal = qualifyTerminalAddress(terminal, machineName);
      }
      contentCopy.terminal = terminal;
    }
    if (asRecord(rawContent.props)) {
      contentCopy.props = { ...(rawContent.props as Record<string, unknown>) };
    }
    normalized.content = contentCopy;
  }

  if (Array.isArray(record.children)) {
    const children = record.children
      .map((child) => normalizePaneNode(child, machineName, stripPrefix))
      .filter((child): child is HerdrPaneNode => child !== null);
    normalized.children = children;
  }

  if (Array.isArray(record.weights)) {
    const weights = record.weights.filter(
      (weight): weight is number => typeof weight === "number" && Number.isFinite(weight),
    );
    if (weights.length > 0) {
      normalized.weights = weights;
    }
  }

  return normalized as unknown as HerdrPaneNode;
}

function normalizeTab(
  raw: unknown,
  machineName?: string,
  stripPrefix?: string,
): HerdrTabLayout | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (typeof record.id !== "string" || !record.id) return null;
  const root = normalizePaneNode(record.root, machineName, stripPrefix);
  if (!root) return null;

  const normalized: Record<string, unknown> = {
    ...record,
    id: record.id,
    name: typeof record.name === "string" ? record.name : "",
    root,
  };
  return normalized as unknown as HerdrTabLayout;
}

/**
 * Safely parses `doc.get("herdr-app")` into `HerdrSpaceLayout[]`, preserving
 * unknown fields on spaces, tabs, and pane nodes so `doc.set` round-trips
 * never strip state owned by native `herdr-app`.
 */
export function normalizeHerdrWorkspaceDoc(
  rawValue: unknown,
  machineName?: string,
): HerdrSpaceLayout[] {
  let rawSpaces: unknown[] = [];
  if (Array.isArray(rawValue)) {
    rawSpaces = rawValue;
  } else {
    const record = asRecord(rawValue);
    if (Array.isArray(record?.spaces)) {
      rawSpaces = record.spaces;
    }
  }

  const spaces: HerdrSpaceLayout[] = [];
  for (const item of rawSpaces) {
    const record = asRecord(item);
    if (!record) continue;
    if (typeof record.id !== "string" || !record.id) continue;

    const rawTabs = Array.isArray(record.tabs) ? record.tabs : [];
    const tabs = rawTabs
      .map((tab) => normalizeTab(tab, machineName))
      .filter((tab): tab is HerdrTabLayout => tab !== null);

    const normalized: Record<string, unknown> = {
      ...record,
      id: record.id,
      name: typeof record.name === "string" ? record.name : "",
      folder: typeof record.folder === "string" ? record.folder : "",
      tabs,
    };

    if (machineName) {
      normalized.machine = machineName;
    } else if (typeof record.machine === "string" || record.machine === null) {
      normalized.machine = record.machine;
    }

    spaces.push(normalized as unknown as HerdrSpaceLayout);
  }

  return spaces;
}

function stripMachineForWrite(
  spaces: HerdrSpaceLayout[],
  machineName?: string,
): HerdrSpaceLayout[] {
  if (!machineName) return spaces;
  return spaces.map((space) => {
    const record = { ...(space as unknown as Record<string, unknown>) };
    delete record.machine;
    record.tabs = space.tabs.map((tab) => {
      const root = normalizePaneNode(tab.root, undefined, machineName) ?? tab.root;
      return {
        ...tab,
        root,
      };
    });
    return record as unknown as HerdrSpaceLayout;
  });
}

function normalizeMachineInfo(raw: unknown): HerdrMachineInfo | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (typeof record.name !== "string" || !record.name.trim()) return null;
  const info: HerdrMachineInfo = {
    name: record.name.trim(),
    state: typeof record.state === "string" ? record.state : "unknown",
  };
  if (typeof record.host === "string" && record.host) info.host = record.host;
  if (typeof record.temporary === "boolean") info.temporary = record.temporary;
  if (typeof record.version === "string" && record.version) info.version = record.version;
  return info;
}

export async function fetchAggregatedWorkspaceDoc(
  client: HerdrWorkspaceRpcClient,
  options: { remoteTimeoutMs?: number } = {},
): Promise<HerdrWorkspaceDoc> {
  const remoteTimeoutMs = options.remoteTimeoutMs ?? DEFAULT_REMOTE_DOC_TIMEOUT_MS;

  const [localDocSettled, machinesSettled] = await Promise.allSettled([
    client.callRpc<{ version?: unknown; value?: unknown }>("doc.get", {
      name: HERDR_APP_DOC_NAME,
    }),
    client.callRpc<{ machines?: unknown }>("machine.list", {}),
  ]);

  let version = 0;
  let spaces: HerdrSpaceLayout[] = [];
  if (localDocSettled.status === "fulfilled") {
    const localDoc = asRecord(localDocSettled.value);
    if (typeof localDoc?.version === "number" && Number.isFinite(localDoc.version)) {
      version = localDoc.version;
    }
    spaces = normalizeHerdrWorkspaceDoc(localDoc?.value);
  }

  const machines: HerdrMachineInfo[] = [];
  if (machinesSettled.status === "fulfilled") {
    const listRecord = asRecord(machinesSettled.value);
    const rawMachines = Array.isArray(listRecord?.machines)
      ? listRecord.machines
      : Array.isArray(machinesSettled.value)
        ? machinesSettled.value
        : [];
    for (const rawMachine of rawMachines) {
      const normalized = normalizeMachineInfo(rawMachine);
      if (normalized) machines.push(normalized);
    }
  }

  const remoteTargets = machines.filter(
    (machine) =>
      machine.temporary !== true &&
      machine.state.trim().toLowerCase() === "connected",
  );

  const machineVersions: Record<string, number> = {};
  if (remoteTargets.length > 0) {
    const remoteSettled = await Promise.allSettled(
      remoteTargets.map(async (machine) => {
        const remoteDoc = await client.callRpc<{ version?: unknown; value?: unknown }>(
          "doc.get",
          { name: HERDR_APP_DOC_NAME, on: machine.name },
          remoteTimeoutMs,
        );
        return { machine: machine.name, remoteDoc };
      }),
    );

    for (const settled of remoteSettled) {
      if (settled.status !== "fulfilled") continue;
      const { machine, remoteDoc } = settled.value;
      const docRecord = asRecord(remoteDoc);
      const remoteVersion =
        typeof docRecord?.version === "number" && Number.isFinite(docRecord.version)
          ? docRecord.version
          : 0;
      machineVersions[machine] = remoteVersion;
      const remoteSpaces = normalizeHerdrWorkspaceDoc(docRecord?.value, machine);
      spaces = [...spaces, ...remoteSpaces];
    }
  }

  return {
    version,
    spaces,
    machines,
    ...(Object.keys(machineVersions).length > 0 ? { machineVersions } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Pure Pane Tree Helpers                                                     */
/* -------------------------------------------------------------------------- */

function splitWeightsAt(weights: number[] | undefined, index: number, childCount: number): number[] | undefined {
  if (!weights || weights.length !== childCount) return undefined;
  const targetWeight = weights[index];
  if (typeof targetWeight !== "number" || !Number.isFinite(targetWeight)) return undefined;
  const half = targetWeight / 2;
  return [
    ...weights.slice(0, index),
    half,
    half,
    ...weights.slice(index + 1),
  ];
}

function rebalanceRemainingWeights(
  weights: number[] | undefined,
  survivingIndices: number[],
  originalLength: number,
): number[] | undefined {
  if (!weights || weights.length !== originalLength) return undefined;
  const kept = survivingIndices.map((idx) => weights[idx] ?? 0);
  const sum = kept.reduce((acc, value) => acc + value, 0);
  if (sum <= 0) return undefined;
  return kept.map((value) => value / sum);
}

/**
 * Pure split insertion: replaces `targetPaneId` with a `row` (`right`) or
 * `column` (`down`) container holding `[targetNode, newPane]`, or inserts
 * `newPane` right after `targetPaneId` inside an existing same-direction
 * container.
 */
export function insertPaneSplit(
  root: HerdrPaneNode,
  targetPaneId: string,
  newPane: HerdrPaneNode,
  direction: "right" | "down",
): HerdrPaneNode {
  const containerType: "row" | "column" = direction === "right" ? "row" : "column";

  const visit = (node: HerdrPaneNode): { node: HerdrPaneNode; inserted: boolean } => {
    if (node.type === containerType && Array.isArray(node.children)) {
      const directIndex = node.children.findIndex((child) => child.id === targetPaneId);
      if (directIndex !== -1) {
        const nextChildren = [
          ...node.children.slice(0, directIndex + 1),
          newPane,
          ...node.children.slice(directIndex + 1),
        ];
        const nextWeights = splitWeightsAt(
          node.weights,
          directIndex,
          node.children.length,
        );
        return {
          node: {
            ...node,
            children: nextChildren,
            ...(nextWeights ? { weights: nextWeights } : {}),
          },
          inserted: true,
        };
      }
    }

    if (node.id === targetPaneId) {
      return {
        node: {
          id: generateHerdrId("p"),
          type: containerType,
          children: [node, newPane],
          weights: [0.5, 0.5],
        },
        inserted: true,
      };
    }

    if (Array.isArray(node.children)) {
      let inserted = false;
      const nextChildren = node.children.map((child) => {
        if (inserted) return child;
        const result = visit(child);
        if (result.inserted) {
          inserted = true;
          return result.node;
        }
        return child;
      });
      if (inserted) {
        return {
          node: {
            ...node,
            children: nextChildren,
          },
          inserted: true,
        };
      }
    }

    return { node, inserted: false };
  };

  return visit(root).node;
}

/**
 * Pure pane removal: removes `paneId`, collapses single-child `row`/`column`
 * wrappers, and returns `null` when the tree becomes empty.
 */
export function removePaneFromTree(
  root: HerdrPaneNode,
  paneId: string,
): HerdrPaneNode | null {
  if (root.id === paneId) return null;
  if (!Array.isArray(root.children)) return root;

  let changed = false;
  const surviving: HerdrPaneNode[] = [];
  const survivingIndices: number[] = [];

  for (let i = 0; i < root.children.length; i += 1) {
    const child = root.children[i] as HerdrPaneNode;
    const next = removePaneFromTree(child, paneId);
    if (next !== child) changed = true;
    if (next !== null) {
      surviving.push(next);
      survivingIndices.push(i);
    }
  }

  if (!changed) return root;
  if (surviving.length === 0) return null;
  if (surviving.length === 1) return surviving[0] as HerdrPaneNode;

  const nextWeights = rebalanceRemainingWeights(
    root.weights,
    survivingIndices,
    root.children.length,
  );
  const nextNode: HerdrPaneNode = {
    ...root,
    children: surviving,
  };
  if (nextWeights) {
    nextNode.weights = nextWeights;
  } else {
    delete nextNode.weights;
  }
  return nextNode;
}

/** Returns all non-empty `content.terminal` addresses in a pane subtree. */
export function collectTerminalsInNode(
  root: HerdrPaneNode | null | undefined,
): string[] {
  if (!root) return [];
  const result: string[] = [];
  const walk = (node: HerdrPaneNode): void => {
    if (typeof node.content?.terminal === "string" && node.content.terminal) {
      result.push(node.content.terminal);
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(root);
  return result;
}

function findPaneById(
  root: HerdrPaneNode | null | undefined,
  paneId: string,
): HerdrPaneNode | null {
  if (!root) return null;
  if (root.id === paneId) return root;
  if (Array.isArray(root.children)) {
    for (const child of root.children) {
      const found = findPaneById(child, paneId);
      if (found) return found;
    }
  }
  return null;
}

function findFirstLeafPaneId(root: HerdrPaneNode): string {
  if (root.type === "block" || !Array.isArray(root.children) || root.children.length === 0) {
    return root.id;
  }
  return findFirstLeafPaneId(root.children[0] as HerdrPaneNode);
}

/* -------------------------------------------------------------------------- */
/* Optimistic `doc.get` + `doc.set` with automatic conflict retry             */
/* -------------------------------------------------------------------------- */

function isDocConflictError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (/conflict/i.test(error.message)) return true;
  const withData = error as { data?: unknown; code?: unknown };
  if (typeof withData.code === "string" && /conflict/i.test(withData.code)) {
    return true;
  }
  const data = asRecord(withData.data);
  if (data?.conflict === true) return true;
  if (typeof data?.reason === "string" && /conflict/i.test(data.reason)) {
    return true;
  }
  return false;
}

interface DocMutationOutcome<T = void> {
  spaces: HerdrSpaceLayout[];
  changed: boolean;
  result?: T;
  error?: string;
}

async function updateHerdrAppDoc<T = void>(
  client: HerdrWorkspaceRpcClient,
  machine: string | undefined,
  mutate: (spaces: HerdrSpaceLayout[]) => DocMutationOutcome<T>,
): Promise<{ ok: true; version: number; result?: T } | { ok: false; error: string }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const rawDocRes = await client.callRpc<{ version?: unknown; value?: unknown }>(
      "doc.get",
      {
        name: HERDR_APP_DOC_NAME,
        ...(machine ? { on: machine } : {}),
      },
    );
    const docRecord = asRecord(rawDocRes);
    const version =
      typeof docRecord?.version === "number" && Number.isFinite(docRecord.version)
        ? docRecord.version
        : 0;
    const rawValue = asRecord(docRecord?.value) ?? {};
    const spaces = normalizeHerdrWorkspaceDoc(rawValue);
    const outcome = mutate(spaces);

    if (outcome.error) {
      return { ok: false, error: outcome.error };
    }
    if (!outcome.changed) {
      return { ok: true, version, result: outcome.result };
    }

    const cleanedSpaces = stripMachineForWrite(outcome.spaces, machine);
    try {
      const setRes = await client.callRpc<{ version?: unknown }>("doc.set", {
        name: HERDR_APP_DOC_NAME,
        value: {
          ...rawValue,
          spaces: cleanedSpaces,
        },
        version,
        ...(machine ? { on: machine } : {}),
      });
      const setRecord = asRecord(setRes);
      const nextVersion =
        typeof setRecord?.version === "number" && Number.isFinite(setRecord.version)
          ? setRecord.version
          : version + 1;
      return { ok: true, version: nextVersion, result: outcome.result };
    } catch (error) {
      if (attempt === 0 && isDocConflictError(error)) {
        continue;
      }
      throw error;
    }
  }

  return { ok: false, error: "Conflict updating herdr-app workspace document." };
}

/* -------------------------------------------------------------------------- */
/* High-level Interactive Session & Layout Mutations                          */
/* -------------------------------------------------------------------------- */

function resolveInteractiveArgv(
  program: string,
  localAgents: LocalAgentRegistryFile | null,
  machine?: string,
): { ok: true; argv: string[] } | { ok: false; error: string } {
  if (!ALLOWED_PROGRAM_SET.has(program)) {
    return { ok: false, error: `Program "${program}" is not in the interactive allowlist.` };
  }
  if (program === "shell") {
    return { ok: true, argv: [] };
  }
  if (machine) {
    const command = REMOTE_PROGRAM_COMMANDS[program] ?? program;
    return { ok: true, argv: [command] };
  }
  const agent = localAgents?.agents.find((entry) => entry.id === program);
  if (!agent || !agent.available || !agent.binaryPath) {
    return {
      ok: false,
      error: `Agent "${program}" is not installed or unavailable on this machine.`,
    };
  }
  return { ok: true, argv: [agent.binaryPath] };
}

export async function startInteractiveSession(
  client: HerdrWorkspaceRpcClient,
  localAgents: LocalAgentRegistryFile | null,
  req: StartInteractiveSessionRequest,
  options: { homeDir?: string } = {},
): Promise<StartInteractiveSessionResult> {
  if (!req || typeof req !== "object") {
    return { ok: false, error: "Invalid session request." };
  }

  const program = typeof req.program === "string" ? req.program.trim() : "";
  const resolvedArgv = resolveInteractiveArgv(
    program,
    localAgents,
    typeof req.machine === "string" && req.machine.trim()
      ? req.machine.trim()
      : undefined,
  );
  if (!resolvedArgv.ok) {
    return { ok: false, error: resolvedArgv.error };
  }

  let machine: string | undefined;
  if (req.machine !== undefined && req.machine !== "") {
    if (!isValidHerdrMachineName(req.machine.trim())) {
      return { ok: false, error: "Invalid machine name." };
    }
    machine = req.machine.trim();
  }

  let bareSpaceId: string | undefined;
  if (req.spaceId !== undefined && req.spaceId !== "") {
    const parsedSpace = resolveMachineAndBareId(req.spaceId, machine);
    if (!parsedSpace) {
      return { ok: false, error: "Invalid spaceId." };
    }
    machine = machine ?? parsedSpace.machine;
    bareSpaceId = parsedSpace.bareId;
  }

  let bareTabId: string | undefined;
  if (req.tabId !== undefined && req.tabId !== "") {
    const parsedTab = resolveMachineAndBareId(req.tabId, machine);
    if (!parsedTab) {
      return { ok: false, error: "Invalid tabId." };
    }
    bareTabId = parsedTab.bareId;
  }

  let splitDirection: "right" | "down" | undefined;
  if (req.splitDirection !== undefined) {
    if (req.splitDirection !== "right" && req.splitDirection !== "down") {
      return { ok: false, error: "Invalid splitDirection." };
    }
    splitDirection = req.splitDirection;
  }

  let splitTargetPaneId: string | undefined;
  if (req.splitTargetPaneId !== undefined && req.splitTargetPaneId !== "") {
    if (!isValidHerdrId(req.splitTargetPaneId)) {
      return { ok: false, error: "Invalid splitTargetPaneId." };
    }
    splitTargetPaneId = req.splitTargetPaneId;
  }

  let cwd: string | undefined;
  if (req.cwd !== undefined && req.cwd !== "") {
    if (
      typeof req.cwd !== "string" ||
      req.cwd.length > MAX_CWD_LENGTH ||
      req.cwd.includes("\0")
    ) {
      return { ok: false, error: "Invalid cwd." };
    }
    cwd = req.cwd;
  }

  let name = "";
  if (req.name !== undefined) {
    if (typeof req.name !== "string" || req.name.length > MAX_NAME_LENGTH) {
      return { ok: false, error: "Invalid session name." };
    }
    name = req.name.trim();
  }

  let prompt: string | undefined;
  if (req.prompt !== undefined && req.prompt !== "") {
    if (typeof req.prompt !== "string" || req.prompt.length > MAX_PROMPT_LENGTH) {
      return { ok: false, error: "Invalid prompt." };
    }
    prompt = req.prompt;
  }

  const isSplit = Boolean(splitDirection && bareSpaceId && bareTabId);
  const isNewTabInSpace = !isSplit && Boolean(bareSpaceId);
  const targetSpaceId = bareSpaceId ?? generateHerdrId("sp");
  const targetTabId = isSplit ? (bareTabId as string) : generateHerdrId("tb");
  const paneId = generateHerdrId("p");
  const defaultFolder = cwd ?? (!machine ? (options.homeDir ?? homedir()) : "~");

  const labels: Record<string, string> = {
    "herdr.space": targetSpaceId,
    "herdr.tab": targetTabId,
  };
  if (program !== "shell") {
    labels["bayclaw.managed"] = "1";
    labels["bayclaw.source"] = "manual";
    labels["bayclaw.agent"] = program;
  }

  const runParams: Record<string, unknown> = {
    keep: true,
    no_parent: true,
    labels,
    ...(resolvedArgv.argv.length > 0 ? { argv: resolvedArgv.argv } : {}),
    ...(cwd ? { cwd } : !bareSpaceId && !machine ? { cwd: defaultFolder } : {}),
    ...(machine ? { on: machine } : {}),
  };

  try {
    const runResult = await client.callRpc<Record<string, unknown>>(
      "terminal.run",
      runParams,
    );
    const runRecord = asRecord(runResult);
    const rawAddress =
      typeof runRecord?.address === "string" && runRecord.address
        ? runRecord.address
        : typeof runRecord?.id === "string" && runRecord.id
          ? runRecord.id
          : typeof runRecord?.terminalId === "string" && runRecord.terminalId
            ? runRecord.terminalId
            : "";

    if (!rawAddress) {
      return { ok: false, error: "terminal.run did not return a terminal address." };
    }

    const bareAddress = stripMachinePrefix(rawAddress, machine);
    const qualifiedAddress = qualifyTerminalAddress(bareAddress, machine);
    const newPane: HerdrPaneNode = {
      id: paneId,
      type: "block",
      content: { terminal: bareAddress },
    };

    if (program !== "shell" && prompt && prompt.trim().length > 0) {
      void client
        .callRpc("terminal.send", {
          terminal: qualifiedAddress,
          text: prompt,
          wait: false,
        })
        .catch(() => undefined);
    }

    const docUpdate = await updateHerdrAppDoc(client, machine, (spaces) => {
      if (isSplit && splitDirection) {
        const spaceIdx = spaces.findIndex((space) => space.id === targetSpaceId);
        if (spaceIdx !== -1) {
          const space = spaces[spaceIdx] as HerdrSpaceLayout;
          const tabIdx = space.tabs.findIndex((tab) => tab.id === targetTabId);
          if (tabIdx !== -1) {
            const tab = space.tabs[tabIdx] as HerdrTabLayout;
            const resolvedTarget =
              splitTargetPaneId && findPaneById(tab.root, splitTargetPaneId)
                ? splitTargetPaneId
                : findFirstLeafPaneId(tab.root);
            const nextRoot = insertPaneSplit(
              tab.root,
              resolvedTarget,
              newPane,
              splitDirection,
            );
            const nextTabs = space.tabs.map((item, idx) =>
              idx === tabIdx ? { ...item, root: nextRoot } : item,
            );
            const nextSpaces = spaces.map((item, idx) =>
              idx === spaceIdx ? { ...item, tabs: nextTabs } : item,
            );
            return { spaces: nextSpaces, changed: true };
          }
        }
      }

      if (isNewTabInSpace) {
        const spaceIdx = spaces.findIndex((space) => space.id === targetSpaceId);
        const newTab: HerdrTabLayout = {
          id: targetTabId,
          name,
          root: {
            id: targetTabId,
            type: "row",
            children: [newPane],
          },
        };
        if (spaceIdx !== -1) {
          const space = spaces[spaceIdx] as HerdrSpaceLayout;
          const nextSpaces = spaces.map((item, idx) =>
            idx === spaceIdx ? { ...space, tabs: [...space.tabs, newTab] } : item,
          );
          return { spaces: nextSpaces, changed: true };
        }
        const fallbackSpace: HerdrSpaceLayout = {
          id: targetSpaceId,
          name: "",
          folder: defaultFolder,
          tabs: [newTab],
        };
        return { spaces: [...spaces, fallbackSpace], changed: true };
      }

      const newSpace: HerdrSpaceLayout = {
        id: targetSpaceId,
        name,
        folder: defaultFolder,
        tabs: [
          {
            id: targetTabId,
            name: "",
            root: {
              id: targetTabId,
              type: "row",
              children: [newPane],
            },
          },
        ],
      };
      return { spaces: [...spaces, newSpace], changed: true };
    });

    if (!docUpdate.ok) {
      return { ok: false, error: docUpdate.error };
    }

    return {
      ok: true,
      address: qualifiedAddress,
      spaceId: targetSpaceId,
      tabId: targetTabId,
      paneId,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function killTerminalsBestEffort(
  client: HerdrWorkspaceRpcClient,
  addresses: string[],
  machine?: string,
): Promise<void> {
  const unique = [...new Set(addresses.filter(Boolean))];
  if (unique.length === 0) return;
  await Promise.allSettled(
    unique.map((address) =>
      client.callRpc("terminal.kill", {
        terminal: qualifyTerminalAddress(address, machine),
      }),
    ),
  );
}

export async function closePane(
  client: HerdrWorkspaceRpcClient,
  req: ClosePaneRequest,
): Promise<{ ok: boolean; error?: string }> {
  if (!req || typeof req !== "object") {
    return { ok: false, error: "Invalid closePane request." };
  }
  const parsedSpace = resolveMachineAndBareId(req.spaceId, req.machine);
  if (!parsedSpace) return { ok: false, error: "Invalid spaceId." };
  const parsedTab = resolveMachineAndBareId(req.tabId, parsedSpace.machine);
  if (!parsedTab) return { ok: false, error: "Invalid tabId." };
  if (!isValidHerdrId(req.paneId)) return { ok: false, error: "Invalid paneId." };

  const machine = parsedSpace.machine;
  try {
    const update = await updateHerdrAppDoc<string[]>(client, machine, (spaces) => {
      const spaceIdx = spaces.findIndex((space) => space.id === parsedSpace.bareId);
      if (spaceIdx === -1) {
        return { spaces, changed: false, error: "Space not found." };
      }
      const space = spaces[spaceIdx] as HerdrSpaceLayout;
      const tabIdx = space.tabs.findIndex((tab) => tab.id === parsedTab.bareId);
      if (tabIdx === -1) {
        return { spaces, changed: false, error: "Tab not found." };
      }
      const tab = space.tabs[tabIdx] as HerdrTabLayout;
      const targetPane = findPaneById(tab.root, req.paneId);
      if (!targetPane) {
        return { spaces, changed: false, error: "Pane not found." };
      }

      const terminals = collectTerminalsInNode(targetPane);
      const nextRoot = removePaneFromTree(tab.root, req.paneId);

      let nextSpaces: HerdrSpaceLayout[];
      if (nextRoot === null) {
        const nextTabs = space.tabs.filter((_, idx) => idx !== tabIdx);
        if (nextTabs.length === 0) {
          nextSpaces = spaces.filter((_, idx) => idx !== spaceIdx);
        } else {
          nextSpaces = spaces.map((item, idx) =>
            idx === spaceIdx ? { ...item, tabs: nextTabs } : item,
          );
        }
      } else {
        const nextTabs = space.tabs.map((item, idx) =>
          idx === tabIdx ? { ...item, root: nextRoot } : item,
        );
        nextSpaces = spaces.map((item, idx) =>
          idx === spaceIdx ? { ...item, tabs: nextTabs } : item,
        );
      }

      return { spaces: nextSpaces, changed: true, result: terminals };
    });

    if (!update.ok) {
      return { ok: false, error: update.error };
    }

    await killTerminalsBestEffort(client, update.result ?? [], machine);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function closeTab(
  client: HerdrWorkspaceRpcClient,
  req: CloseTabRequest,
): Promise<{ ok: boolean; error?: string }> {
  if (!req || typeof req !== "object") {
    return { ok: false, error: "Invalid closeTab request." };
  }
  const parsedSpace = resolveMachineAndBareId(req.spaceId, req.machine);
  if (!parsedSpace) return { ok: false, error: "Invalid spaceId." };
  const parsedTab = resolveMachineAndBareId(req.tabId, parsedSpace.machine);
  if (!parsedTab) return { ok: false, error: "Invalid tabId." };

  const machine = parsedSpace.machine;
  try {
    const update = await updateHerdrAppDoc<string[]>(client, machine, (spaces) => {
      const spaceIdx = spaces.findIndex((space) => space.id === parsedSpace.bareId);
      if (spaceIdx === -1) {
        return { spaces, changed: false, error: "Space not found." };
      }
      const space = spaces[spaceIdx] as HerdrSpaceLayout;
      const tabIdx = space.tabs.findIndex((tab) => tab.id === parsedTab.bareId);
      if (tabIdx === -1) {
        return { spaces, changed: false, error: "Tab not found." };
      }
      const tab = space.tabs[tabIdx] as HerdrTabLayout;
      const terminals = collectTerminalsInNode(tab.root);
      const nextTabs = space.tabs.filter((_, idx) => idx !== tabIdx);
      const nextSpaces =
        nextTabs.length === 0
          ? spaces.filter((_, idx) => idx !== spaceIdx)
          : spaces.map((item, idx) =>
              idx === spaceIdx ? { ...item, tabs: nextTabs } : item,
            );
      return { spaces: nextSpaces, changed: true, result: terminals };
    });

    if (!update.ok) {
      return { ok: false, error: update.error };
    }

    await killTerminalsBestEffort(client, update.result ?? [], machine);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function renameSpace(
  client: HerdrWorkspaceRpcClient,
  req: RenameSpaceRequest,
): Promise<{ ok: boolean; error?: string }> {
  if (!req || typeof req !== "object") {
    return { ok: false, error: "Invalid renameSpace request." };
  }
  const parsedSpace = resolveMachineAndBareId(req.spaceId, req.machine);
  if (!parsedSpace) return { ok: false, error: "Invalid spaceId." };
  if (typeof req.name !== "string" || req.name.length > MAX_NAME_LENGTH) {
    return { ok: false, error: "Invalid space name." };
  }
  const trimmedName = req.name.trim();

  try {
    const update = await updateHerdrAppDoc(client, parsedSpace.machine, (spaces) => {
      const spaceIdx = spaces.findIndex((space) => space.id === parsedSpace.bareId);
      if (spaceIdx === -1) {
        return { spaces, changed: false, error: "Space not found." };
      }
      const nextSpaces = spaces.map((item, idx) =>
        idx === spaceIdx ? { ...item, name: trimmedName } : item,
      );
      return { spaces: nextSpaces, changed: true };
    });
    if (!update.ok) return { ok: false, error: update.error };
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function renameTab(
  client: HerdrWorkspaceRpcClient,
  req: RenameTabRequest,
): Promise<{ ok: boolean; error?: string }> {
  if (!req || typeof req !== "object") {
    return { ok: false, error: "Invalid renameTab request." };
  }
  const parsedSpace = resolveMachineAndBareId(req.spaceId, req.machine);
  if (!parsedSpace) return { ok: false, error: "Invalid spaceId." };
  const parsedTab = resolveMachineAndBareId(req.tabId, parsedSpace.machine);
  if (!parsedTab) return { ok: false, error: "Invalid tabId." };
  if (typeof req.name !== "string" || req.name.length > MAX_NAME_LENGTH) {
    return { ok: false, error: "Invalid tab name." };
  }
  const trimmedName = req.name.trim();

  try {
    const update = await updateHerdrAppDoc(client, parsedSpace.machine, (spaces) => {
      const spaceIdx = spaces.findIndex((space) => space.id === parsedSpace.bareId);
      if (spaceIdx === -1) {
        return { spaces, changed: false, error: "Space not found." };
      }
      const space = spaces[spaceIdx] as HerdrSpaceLayout;
      const tabIdx = space.tabs.findIndex((tab) => tab.id === parsedTab.bareId);
      if (tabIdx === -1) {
        return { spaces, changed: false, error: "Tab not found." };
      }
      const nextTabs = space.tabs.map((item, idx) =>
        idx === tabIdx ? { ...item, name: trimmedName } : item,
      );
      const nextSpaces = spaces.map((item, idx) =>
        idx === spaceIdx ? { ...item, tabs: nextTabs } : item,
      );
      return { spaces: nextSpaces, changed: true };
    });
    if (!update.ok) return { ok: false, error: update.error };
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
