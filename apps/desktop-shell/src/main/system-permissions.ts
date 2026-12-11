import { execFile } from "node:child_process";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  ComputerControlPermissionsHint,
  NetworkTransportSnapshot,
  StarMode,
  SystemPermissionActionResult,
  SystemPermissionId,
  SystemPermissionItemSnapshot,
  SystemPermissionStatus,
  SystemPermissionsSnapshot,
  WechatDiskAccessHint,
} from "../shared/types";
import type { createMicPermission } from "./mic-permission";

type PathReadability = "ok" | "denied" | "missing" | "error";
type PathExistence = "exists" | "denied" | "missing";
type AutomationCheck = { ok: boolean; denied?: boolean; message: string };
type ActionFeedback = Omit<SystemPermissionActionResult, "snapshot">;
type StatusDisplay = Pick<SystemPermissionItemSnapshot, "statusLabel" | "tone">;

export interface SystemPermissionsDependencies {
  platform: NodeJS.Platform;
  homeDir: string;
  micPermission: ReturnType<typeof createMicPermission>;
  systemPreferences: {
    getMediaAccessStatus?: (mediaType: "screen" | "microphone") => string;
    isTrustedAccessibilityClient?: (prompt: boolean) => boolean;
  };
  openExternal: (url: string) => Promise<void>;
  getNetworkSnapshot: () => NetworkTransportSnapshot;
  probeNetwork: () => Promise<NetworkTransportSnapshot>;
  getStarMode: () => StarMode | null;
  getHerdrHostHint: () => string | null;
  detectIsAdHocSigned?: () => Promise<boolean | null>;
  sendTestNotification: () => Promise<{ ok: boolean; message?: string }>;
  isNotificationSupported: () => boolean;
  probePathReadable: (targetPath: string, kind: "file" | "dir") => Promise<PathReadability>;
  pathExists: (targetPath: string) => Promise<PathExistence>;
  runAutomationCheck: () => Promise<AutomationCheck>;
  now?: () => Date;
}

const statusDisplay: Record<SystemPermissionStatus, StatusDisplay> = {
  granted: { statusLabel: "已授予", tone: "ok" },
  denied: { statusLabel: "已拒绝", tone: "danger" },
  "not-determined": { statusLabel: "未授权", tone: "idle" },
  restricted: { statusLabel: "受系统限制", tone: "warn" },
  manual: { statusLabel: "手动检查", tone: "idle" },
  "needs-check": { statusLabel: "待检查", tone: "warn" },
  unsupported: { statusLabel: "不可用", tone: "idle" },
};

const permissionInfo = {
  local_network: { tier: "core", title: "本地网络", description: "用于直连公司内网服务端与内网共享盘。" },
  microphone: { tier: "core", title: "麦克风", description: "用于星舵语音输入与实时语音转写，音频仅用于当前转写。" },
  full_disk_access: { tier: "core", title: "完全磁盘访问权限", description: "用于星舵自动理解微信新增文件，并减少读取本地目录时的反复系统提示。" },
  automation: { tier: "core", title: "自动化", description: "用于通过 Finder 自动挂载 SMB 共享盘，以及按需通过 Safari 协助处理日程。" },
  notifications: { tier: "core", title: "系统通知", description: "用于团队收件箱、聊天回复、星舵回复完成、待办提醒与更新提示。" },
  screen_recording: { tier: "advanced", title: "屏幕录制", description: "星舵内置的电脑控制和本机桌面自动化智能体需要此权限，才能截取屏幕并识别界面内容。" },
  accessibility: { tier: "advanced", title: "辅助功能", description: "星舵内置的电脑控制和本机桌面自动化智能体需要此权限，才能操作键盘、鼠标和窗口。" },
} satisfies Record<SystemPermissionId, Pick<SystemPermissionItemSnapshot, "tier" | "title" | "description">>;

const macPrivacySettings = "x-apple.systempreferences:com.apple.preference.security?";
const macSettings: Partial<Record<SystemPermissionId, string>> = {
  local_network: `${macPrivacySettings}Privacy_LocalNetwork`,
  full_disk_access: `${macPrivacySettings}Privacy_AllFiles`,
  automation: `${macPrivacySettings}Privacy_Automation`,
  notifications: "x-apple.systempreferences:com.apple.preference.notifications",
  screen_recording: `${macPrivacySettings}Privacy_ScreenCapture`,
  accessibility: `${macPrivacySettings}Privacy_Accessibility`,
};
const openSettings = { canOpenSettings: true, openSettingsLabel: "打开设置" };
const unavailableAction = { ok: false, tone: "warn", message: "当前无法执行此权限操作。" } as const;

function isPermissionId(id: unknown): id is SystemPermissionId {
  return typeof id === "string" && Object.hasOwn(permissionInfo, id);
}

function permissionItem(
  id: SystemPermissionId,
  status: SystemPermissionStatus,
  overrides: Partial<Omit<SystemPermissionItemSnapshot, "id" | "tier" | "title" | "description" | "status">> = {},
): SystemPermissionItemSnapshot {
  return { id, ...permissionInfo[id], status, ...statusDisplay[status], canRequest: false, canOpenSettings: false, ...overrides };
}

function networkItem(network: NetworkTransportSnapshot): SystemPermissionItemSnapshot {
  const actions = { ...openSettings, canTest: true, testLabel: "测试连接" };
  if (network.lanBlockedByOSPermission) {
    return permissionItem("local_network", "denied", {
      ...actions,
      statusLabel: "已拦截",
      detail: "系统当前拦截了对公司内网地址的访问，请在「系统设置 › 隐私与安全性 › 本地网络」中允许 BayClaw。",
    });
  }
  if (network.state === "lan") {
    const rttDetail =
      typeof network.rttMs === "number" && Number.isFinite(network.rttMs)
        ? `当前办公内网直连延迟 ${Math.round(network.rttMs)} ms。`
        : "已成功直连公司内网服务。";
    return permissionItem("local_network", "granted", {
      ...actions,
      statusLabel: "内网直连正常",
      detail: rttDetail,
    });
  }
  return permissionItem("local_network", "manual", {
    ...actions,
    statusLabel: "由 macOS 管理",
    detail: "macOS 不提供本地网络权限查询接口，可点击「测试连接」验证办公内网直连。",
  });
}

function screenStatus(status: string | undefined): "granted" | "denied" | "restricted" | "not-determined" | "manual" {
  switch (status) {
    case "granted":
    case "denied":
    case "restricted":
    case "not-determined":
      return status;
    default:
      return "manual";
  }
}

function pathErrorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

export async function pathExists(targetPath: string): Promise<PathExistence> {
  try {
    await lstat(targetPath);
    return "exists";
  } catch (error) {
    const code = pathErrorCode(error);
    return code === "EPERM" || code === "EACCES" ? "denied" : "missing";
  }
}

export async function probePathReadable(targetPath: string, kind: "file" | "dir"): Promise<PathReadability> {
  try {
    if (kind === "file") {
      const handle = await open(targetPath, "r");
      await handle.close();
    } else {
      await readdir(targetPath);
    }
    return "ok";
  } catch (error) {
    switch (pathErrorCode(error)) {
      case "EPERM":
      case "EACCES":
        return "denied";
      case "ENOENT":
      case "ENOTDIR":
        return "missing";
      default:
        return "error";
    }
  }
}

export function runAutomationCheck(): Promise<AutomationCheck> {
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", 'tell application "Finder" to get name'], { timeout: 10_000 }, (error, _stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, message: "Finder 自动化测试通过。" });
      } else if (/-1743|not authorized/i.test(`${stderr}\n${error.message}`)) {
        resolve({ ok: false, denied: true, message: "系统已拒绝自动化控制，请在「系统设置 › 隐私与安全性 › 自动化」中允许 BayClaw 控制 Finder。" });
      } else {
        resolve({ ok: false, message: "未能完成自动化测试，可前往系统设置手动核对。" });
      }
    });
  });
}

export function detectAdHocSignature(execPath: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile("/usr/bin/codesign", ["-dv", execPath], { timeout: 10_000 }, (error, _stdout, stderr) => {
      resolve(error ? null : stderr.includes("Signature=adhoc"));
    });
  });
}

type ComputerControlPermissionsDependencies = Partial<Pick<
  SystemPermissionsDependencies, "platform" | "systemPreferences" | "detectIsAdHocSigned"
>>;

export async function checkComputerControlPermissions(
  deps: ComputerControlPermissionsDependencies = {},
): Promise<ComputerControlPermissionsHint> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    const supported = platform === "win32" || platform === "linux";
    return {
      platform: supported ? platform : "unsupported",
      supported,
      ready: supported,
      accessibility: "unsupported",
      screenRecording: "unsupported",
      adHocSigned: false,
    };
  }

  const preferences = deps.systemPreferences ?? (await import("electron")).systemPreferences;
  const trusted = preferences?.isTrustedAccessibilityClient?.(false);
  const accessibility = trusted === undefined ? "manual" : trusted ? "granted" : "not-determined";
  const status = screenStatus(preferences?.getMediaAccessStatus?.("screen"));
  const screenRecording = status === "restricted" ? "denied" : status;
  const detectSignature = deps.detectIsAdHocSigned ?? (() => detectAdHocSignature(process.execPath));
  const adHocSigned = await Promise.resolve().then(detectSignature).catch(() => null);
  return {
    platform,
    supported: true,
    ready: accessibility === "granted" && screenRecording === "granted",
    accessibility,
    screenRecording,
    adHocSigned: adHocSigned === true,
  };
}

export function createSystemPermissionsController(deps: SystemPermissionsDependencies) {
  const { platform, homeDir, micPermission, systemPreferences } = deps;
  const isMac = platform === "darwin";
  const hasMicrophone = isMac || platform === "win32";
  let signatureCheck: Promise<boolean | null> | undefined;
  const readSignature = (): Promise<boolean | null> => {
    const detectSignature = deps.detectIsAdHocSigned;
    return signatureCheck ??= detectSignature ? Promise.resolve().then(detectSignature).catch(() => null) : Promise.resolve(null);
  };

  async function checkWechatDiskAccess(): Promise<WechatDiskAccessHint> {
    const hint = { platform, wechatInstalled: false, readable: !isMac, needsPermission: false, message: "" };
    if (!isMac) return hint;

    const container = join(homeDir, "Library/Containers/com.tencent.xinWeChat");
    const [app, containerExists] = await Promise.all([
      deps.pathExists("/Applications/WeChat.app"),
      deps.pathExists(container),
    ]);
    const data = join(container, "Data");
    const candidates = [
      join(data, "Documents/xwechat_files"),
      join(data, "Library/Application Support/com.tencent.xinWeChat"),
      data,
    ];
    let denied = containerExists === "denied";
    for (const path of candidates) {
      const result = await deps.probePathReadable(path, "dir");
      if (result === "ok") {
        return { ...hint, wechatInstalled: true, readable: true, message: "已可只读访问本机微信文件目录。" };
      }
      denied ||= result === "denied";
    }
    if (denied) {
      return {
        ...hint,
        wechatInstalled: true,
        needsPermission: deps.getStarMode() !== "remote",
        message: "检测到本机已安装微信，但 BayClaw 尚未获得读取微信文件目录的权限，「微信新增文件理解」任务将被系统拦截。请开启「完全磁盘访问权限」并重启 BayClaw。",
      };
    }
    if (app === "exists") {
      return { ...hint, wechatInstalled: true, message: "已检测到微信应用，但尚未发现本地微信文件目录。" };
    }
    return hint;
  }

  async function fullDiskItem(wechat: WechatDiskAccessHint): Promise<SystemPermissionItemSnapshot> {
    let readability = await deps.probePathReadable(join(homeDir, "Library/Application Support/com.apple.TCC/TCC.db"), "file");
    if (readability === "missing") {
      readability = await deps.probePathReadable(join(homeDir, "Library/Safari"), "dir");
    }
    if (readability === "ok") {
      return permissionItem("full_disk_access", "granted", {
        ...openSettings,
        ...(wechat.wechatInstalled && wechat.readable ? { detail: wechat.message } : {}),
      });
    }
    const actions = { ...openSettings, needsRestartHint: true };
    if (wechat.needsPermission) {
      return permissionItem("full_disk_access", "needs-check", {
        ...actions,
        statusLabel: "未授予（影响微信文件理解）",
        detail: wechat.message,
      });
    }
    if (readability === "denied") {
      return permissionItem("full_disk_access", "not-determined", {
        ...actions,
        statusLabel: "未授予（推荐）",
        detail: "允许星舵读取微信新增文件，并减少本机 Agent 读取桌面、文稿与其他应用目录时的反复系统提示。授权后请退出并重新打开 BayClaw。",
      });
    }
    return permissionItem("full_disk_access", "manual", actions);
  }

  async function readSnapshot(network?: NetworkTransportSnapshot): Promise<SystemPermissionsSnapshot> {
    const signature = isMac ? readSignature() : null;
    const wechatDiskAccess = await checkWechatDiskAccess();
    const items: SystemPermissionItemSnapshot[] = [];
    if (isMac) items.push(networkItem(network ?? deps.getNetworkSnapshot()));
    if (hasMicrophone) {
      const status = micPermission.getMicPermission();
      const canRequest = isMac && status === "not-determined";
      items.push(permissionItem("microphone", status, {
        ...openSettings,
        canRequest,
        ...(canRequest ? { requestLabel: "请求" } : {}),
        ...(status === "restricted" ? { detail: "该设备由企业管理员策略管控，请联系 IT 处理。" } : {}),
      }));
    }
    if (isMac) {
      items.push(
        await fullDiskItem(wechatDiskAccess),
        permissionItem("automation", "manual", { ...openSettings, statusLabel: "按需触发", canRequest: true, requestLabel: "触发检查" }),
      );
    }
    const canTest = deps.isNotificationSupported();
    items.push(permissionItem("notifications", canTest ? "manual" : "unsupported", {
      ...(hasMicrophone ? openSettings : {}),
      canTest,
      ...(canTest ? { testLabel: "发送测试通知" } : {}),
    }));
    if (isMac) {
      const trusted = systemPreferences.isTrustedAccessibilityClient?.(false);
      items.push(
        permissionItem("screen_recording", screenStatus(systemPreferences.getMediaAccessStatus?.("screen")), { ...openSettings, needsRestartHint: true }),
        permissionItem("accessibility", trusted === undefined ? "manual" : trusted ? "granted" : "not-determined", {
          ...openSettings,
          canRequest: trusted === false,
          ...(trusted === false ? { requestLabel: "请求" } : {}),
        }),
      );
    }
    return {
      platform,
      checkedAt: (deps.now?.() ?? new Date()).toISOString(),
      starMode: deps.getStarMode(),
      herdrHostHint: deps.getHerdrHostHint(),
      isAdHocSigned: await signature,
      wechatDiskAccess,
      attentionCount: items.filter(({ tier, status }) => tier === "core" && (status === "denied" || status === "needs-check" || status === "restricted")).length,
      items,
    };
  }

  async function actionResult(feedback: ActionFeedback, network?: NetworkTransportSnapshot): Promise<SystemPermissionActionResult> {
    return { ...feedback, snapshot: await readSnapshot(network) };
  }

  async function requestPermission(id: unknown): Promise<SystemPermissionActionResult> {
    if (!isPermissionId(id) || !isMac) return actionResult(unavailableAction);
    let feedback: ActionFeedback = unavailableAction;
    try {
      if (id === "microphone") {
        const status = await micPermission.requestMicPermission();
        feedback = status === "granted"
          ? { ok: true, tone: "ok", message: "已获得麦克风权限。" }
          : { ok: false, tone: "warn", message: "麦克风尚未授权，请在系统设置中核对。" };
      } else if (id === "automation") {
        const result = await deps.runAutomationCheck();
        feedback = { ok: result.ok, message: result.message, tone: result.ok ? "ok" : result.denied ? "danger" : "warn" };
      } else if (id === "accessibility" && systemPreferences.isTrustedAccessibilityClient) {
        const trusted = systemPreferences.isTrustedAccessibilityClient(false) || systemPreferences.isTrustedAccessibilityClient(true);
        feedback = trusted
          ? { ok: true, tone: "ok", message: "已获得辅助功能权限。" }
          : { ok: false, tone: "warn", message: "请在系统设置中允许 BayClaw 使用辅助功能。" };
      }
    } catch {
      feedback = { ok: false, tone: "warn", message: "未能完成权限请求，请在系统设置中核对。" };
    }
    return actionResult(feedback);
  }

  async function testPermission(id: unknown): Promise<SystemPermissionActionResult> {
    if (!isPermissionId(id)) return actionResult(unavailableAction);
    let feedback: ActionFeedback = unavailableAction;
    let network: NetworkTransportSnapshot | undefined;
    try {
      if (id === "local_network" && isMac) {
        network = await deps.probeNetwork();
        if (network.lanBlockedByOSPermission) {
          feedback = { ok: false, tone: "danger", message: "内网直连被系统拦截，请在系统设置中允许 BayClaw 访问本地网络。" };
        } else if (network.state === "lan") {
          feedback = { ok: true, tone: "ok", message: "内网直连正常。" };
        } else {
          feedback = { ok: false, tone: "warn", message: "当前未建立内网直连。" };
        }
      } else if (id === "notifications" && deps.isNotificationSupported()) {
        const result = await deps.sendTestNotification();
        feedback = {
          ok: result.ok,
          tone: result.ok ? "ok" : "warn",
          message: result.message ?? (result.ok ? "已发送测试通知。" : "未能发送测试通知。"),
        };
      }
    } catch {
      feedback = { ok: false, tone: "warn", message: "未能完成权限测试。" };
    }
    return actionResult(feedback, network);
  }

  async function openPermissionSettings(id: unknown): Promise<SystemPermissionActionResult> {
    if (!isPermissionId(id)) return actionResult(unavailableAction);
    let ok: boolean;
    try {
      if (id === "microphone" && hasMicrophone) {
        ({ ok } = await micPermission.openMicSettings());
      } else {
        const url = isMac ? macSettings[id] : platform === "win32" && id === "notifications" ? "ms-settings:notifications" : undefined;
        if (!url) return actionResult(unavailableAction);
        await deps.openExternal(url);
        ok = true;
      }
    } catch {
      ok = false;
    }
    return actionResult(ok ? { ok } : { ok, tone: "warn", message: "未能打开系统设置。" });
  }

  return {
    getSnapshot: () => readSnapshot(),
    checkWechatDiskAccess,
    checkComputerControlPermissions: () => checkComputerControlPermissions({ platform, systemPreferences, detectIsAdHocSigned: readSignature }),
    requestPermission,
    testPermission,
    openPermissionSettings,
  };
}
