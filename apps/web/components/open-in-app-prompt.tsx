"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { SupportedLocale } from "@multica/core/i18n";
import { Button } from "@multica/ui/components/ui/button";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import {
  AppWindow,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  XIcon,
} from "@multica/ui/icons";
import {
  BAYCLAW_SHELL_DOWNLOAD_PATH,
  buildBayclawAppNavigateUrl,
  isDesktopBrowserUserAgent,
  isOpenInAppSessionDismissed,
  isRunningInsideDesktopApp,
  launchBayclawAppHandoff,
  markOpenInAppSessionDismissed,
  readOpenInAppPreference,
  resolveOpenInAppTargetPath,
  writeOpenInAppPreference,
} from "@/platform/open-in-app";

type HandoffStatus = "idle" | "launching" | "opened" | "timeout";

interface OpenInAppCopy {
  title: string;
  description: string;
  rememberLabel: string;
  openInApp: string;
  stayInBrowser: string;
  dontAskAgain: string;
  launchingText: string;
  openedTitle: string;
  timeoutTitle: string;
  timeoutHint: string;
  openAgain: string;
  retry: string;
  downloadApp: string;
  disableAutoOpen: string;
  closeLabel: string;
}

function copyForLocale(locale: SupportedLocale): OpenInAppCopy {
  if (locale === "zh-Hans") {
    return {
      title: "在 BayClaw 客户端中打开？",
      description: "可在 BayClaw 桌面客户端中直接打开当前页面。",
      rememberLabel: "后续自动在 BayClaw 客户端中打开",
      openInApp: "在客户端中打开",
      stayInBrowser: "留在浏览器",
      dontAskAgain: "不再提示",
      launchingText: "正在唤起 BayClaw 客户端…",
      openedTitle: "已在 BayClaw 客户端中打开",
      timeoutTitle: "未检测到 BayClaw 客户端",
      timeoutHint: "已保留当前浏览器页面，可重试或下载客户端。",
      openAgain: "再次打开",
      retry: "重试",
      downloadApp: "下载客户端",
      disableAutoOpen: "取消自动打开",
      closeLabel: "关闭提示",
    };
  }
  if (locale === "zh-Hant") {
    return {
      title: "在 BayClaw 用戶端中開啟？",
      description: "可在 BayClaw 桌面用戶端中直接開啟目前頁面。",
      rememberLabel: "後續自動在 BayClaw 用戶端中開啟",
      openInApp: "在用戶端中開啟",
      stayInBrowser: "留在瀏覽器",
      dontAskAgain: "不再提示",
      launchingText: "正在喚起 BayClaw 用戶端…",
      openedTitle: "已在 BayClaw 用戶端中開啟",
      timeoutTitle: "未偵測到 BayClaw 用戶端",
      timeoutHint: "已保留目前瀏覽器頁面，可重試或下載用戶端。",
      openAgain: "再次開啟",
      retry: "重試",
      downloadApp: "下載用戶端",
      disableAutoOpen: "取消自動開啟",
      closeLabel: "關閉提示",
    };
  }
  return {
    title: "Open in BayClaw App?",
    description: "Open this page directly in the BayClaw desktop app.",
    rememberLabel: "Always open BayClaw links in the app",
    openInApp: "Open in App",
    stayInBrowser: "Stay in Browser",
    dontAskAgain: "Don't ask again",
    launchingText: "Opening BayClaw App…",
    openedTitle: "Opened in BayClaw App",
    timeoutTitle: "BayClaw App was not detected",
    timeoutHint: "You can stay in the browser, retry, or install the desktop app.",
    openAgain: "Open again",
    retry: "Retry",
    downloadApp: "Download App",
    disableAutoOpen: "Turn off auto-open",
    closeLabel: "Dismiss",
  };
}

export interface OpenInAppPromptProps {
  locale: SupportedLocale;
  /** Test hook overriding the custom-protocol launcher. */
  launchHandoff?: typeof launchBayclawAppHandoff;
}

/**
 * Prompts regular desktop-browser visitors once on initial arrival to hand off
 * any BayClaw link to the installed desktop client (`bayclaw-open://navigate`),
 * with an optional "always open in app" preference stored in `localStorage`.
 *
 * Strictly a no-op inside Electron desktop shells (`window.desktopAPI`), on
 * mobile browsers, and on browser-only routes (CLI/OAuth/downloads).
 */
export function OpenInAppPrompt({
  locale,
  launchHandoff = launchBayclawAppHandoff,
}: OpenInAppPromptProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [alwaysOpenChecked, setAlwaysOpenChecked] = useState(false);
  const [targetPath, setTargetPath] = useState<string | null>(null);
  const [handoffStatus, setHandoffStatus] = useState<HandoffStatus>("idle");
  const [autoOpenActive, setAutoOpenActive] = useState(false);

  const evaluatedRef = useRef(false);
  const cancelHandoffRef = useRef<(() => void) | null>(null);

  const triggerAppHandoff = useCallback(
    (pathToOpen: string) => {
      const deepLinkUrl = buildBayclawAppNavigateUrl(pathToOpen);
      if (!deepLinkUrl) return;
      cancelHandoffRef.current?.();
      setHandoffStatus("launching");
      cancelHandoffRef.current = launchHandoff(deepLinkUrl, {
        onOpened: () => setHandoffStatus("opened"),
        onTimeout: () => setHandoffStatus("timeout"),
      });
    },
    [launchHandoff],
  );

  useEffect(() => {
    if (evaluatedRef.current) return;
    evaluatedRef.current = true;

    if (typeof window === "undefined") return;
    if (isRunningInsideDesktopApp(window)) return;
    if (!isDesktopBrowserUserAgent(window.navigator?.userAgent ?? "")) return;

    const resolved = resolveOpenInAppTargetPath({
      pathname: window.location.pathname,
      search: window.location.search,
      hash: window.location.hash,
    });
    if (!resolved) return;

    const preference = readOpenInAppPreference();
    setTargetPath(resolved.targetPath);

    if (resolved.forcePrompt) {
      setAutoOpenActive(preference === "always");
      setAlwaysOpenChecked(preference === "always");
      setDialogOpen(true);
      return;
    }

    if (preference === "browser") return;

    if (preference === "always") {
      setAutoOpenActive(true);
      triggerAppHandoff(resolved.targetPath);
      return;
    }

    if (isOpenInAppSessionDismissed()) return;
    setDialogOpen(true);
  }, [triggerAppHandoff]);

  useEffect(() => {
    return () => {
      cancelHandoffRef.current?.();
      cancelHandoffRef.current = null;
    };
  }, []);

  const handleOpenInApp = () => {
    if (!targetPath) return;
    if (alwaysOpenChecked) {
      writeOpenInAppPreference("always");
      setAutoOpenActive(true);
    }
    setDialogOpen(false);
    triggerAppHandoff(targetPath);
  };

  const handleStayInBrowser = () => {
    markOpenInAppSessionDismissed();
    setDialogOpen(false);
  };

  const handleDontAskAgain = () => {
    writeOpenInAppPreference("browser");
    markOpenInAppSessionDismissed();
    setAutoOpenActive(false);
    setDialogOpen(false);
  };

  const handleDisableAutoOpen = () => {
    cancelHandoffRef.current?.();
    cancelHandoffRef.current = null;
    writeOpenInAppPreference("ask");
    markOpenInAppSessionDismissed();
    setAutoOpenActive(false);
    setHandoffStatus("idle");
  };

  const handleDismissStatus = () => {
    cancelHandoffRef.current?.();
    cancelHandoffRef.current = null;
    markOpenInAppSessionDismissed();
    setHandoffStatus("idle");
  };

  const copy = copyForLocale(locale);

  return (
    <>
      <Dialog
        open={dialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) handleStayInBrowser();
        }}
      >
        <DialogContent className="sm:max-w-md" showCloseButton>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <AppWindow className="size-4 shrink-0 text-primary" />
              <span>{copy.title}</span>
            </DialogTitle>
            <DialogDescription>{copy.description}</DialogDescription>
          </DialogHeader>

          {targetPath && targetPath !== "/" && (
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 font-mono text-caption text-muted-foreground break-all">
              {targetPath}
            </div>
          )}

          <label className="flex cursor-pointer items-center gap-2.5 select-none text-label text-foreground">
            <Checkbox
              checked={alwaysOpenChecked}
              onCheckedChange={(checked) => setAlwaysOpenChecked(checked === true)}
            />
            <span>{copy.rememberLabel}</span>
          </label>

          <DialogFooter className="sm:justify-between">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleDontAskAgain}
            >
              {copy.dontAskAgain}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleStayInBrowser}
              >
                {copy.stayInBrowser}
              </Button>
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={handleOpenInApp}
              >
                <ExternalLink className="size-3.5" />
                {copy.openInApp}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {handoffStatus !== "idle" && targetPath && (
        <div
          role="status"
          aria-live="polite"
          className="fixed right-4 bottom-4 z-50 w-[min(360px,calc(100vw-2rem))] rounded-xl border border-border bg-popover p-3.5 text-popover-foreground shadow-floating"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2.5 min-w-0">
              {handoffStatus === "opened" ? (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" />
              ) : (
                <AppWindow className="mt-0.5 size-4 shrink-0 text-primary" />
              )}
              <div className="min-w-0">
                <p className="text-label font-medium">
                  {handoffStatus === "launching"
                    ? copy.launchingText
                    : handoffStatus === "opened"
                      ? copy.openedTitle
                      : copy.timeoutTitle}
                </p>
                {handoffStatus === "timeout" && (
                  <p className="mt-0.5 text-caption text-muted-foreground">
                    {copy.timeoutHint}
                  </p>
                )}
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={copy.closeLabel}
              onClick={handleDismissStatus}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            {handoffStatus !== "launching" && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => triggerAppHandoff(targetPath)}
              >
                <RefreshCw className="size-3" />
                {handoffStatus === "opened" ? copy.openAgain : copy.retry}
              </Button>
            )}
            {handoffStatus === "timeout" && (
              <a
                href={BAYCLAW_SHELL_DOWNLOAD_PATH}
                className="inline-flex h-6 items-center gap-1 rounded-md border border-border bg-background px-2 text-caption font-medium text-foreground transition-colors hover:bg-accent"
              >
                <Download className="size-3" />
                {copy.downloadApp}
              </a>
            )}
            {autoOpenActive && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleDisableAutoOpen}
              >
                {copy.disableAutoOpen}
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
