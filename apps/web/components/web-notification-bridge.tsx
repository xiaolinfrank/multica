"use client";

import { useEffect, useRef } from "react";
import {
  registerSystemNotificationClickHandler,
  systemNotificationPath,
  type SystemNotificationPayload,
} from "@multica/core/platform";
import { useCurrentWorkspace } from "@multica/core/paths";
import { useDesktopUnreadBadge } from "@multica/views/platform";
import { useNavigation } from "@multica/views/navigation";

/**
 * Payload the thin desktop shell (`@bayclaw/desktop-shell`) sends when a native
 * notification is clicked. Mirrors the browser bridge payload, minus the
 * rendered title/body the OS banner already showed.
 */
type DesktopInboxOpenPayload = Pick<
  SystemNotificationPayload,
  "slug" | "itemId" | "issueKey" | "chatSessionId"
>;

type InboxOpenSubscription = (
  handler: (payload: DesktopInboxOpenPayload) => void,
) => (() => void) | void | undefined;

function getDesktopInboxOpen(): InboxOpenSubscription | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window as unknown as { desktopAPI?: { onInboxOpen?: InboxOpenSubscription } }
  ).desktopAPI?.onInboxOpen;
}

/**
 * Routes notification clicks to the source workspace's inbox or chat. Two
 * sources share one route: browser notifications (`Notification.onclick`,
 * registered into the core singleton) and native OS banners from the thin
 * desktop shell (`window.desktopAPI.onInboxOpen`). The desktop `DesktopInboxBridge`
 * covers the full Electron app; this covers web and the thin shell.
 *
 * The route uses the `slug` the notification was emitted with — the SOURCE
 * workspace — not the active one, so a click always opens the right target even
 * after the user switches workspaces (#3766). An empty slug (unresolved
 * source) is ignored. The destination handles its own mark-read behavior.
 *
 * Also mirrors unread counts onto the OS dock/taskbar badge; the hook is a
 * no-op in a plain browser where `desktopAPI.setUnreadBadge` is absent.
 */
export function WebNotificationBridge() {
  const { push } = useNavigation();
  const workspace = useCurrentWorkspace();
  useDesktopUnreadBadge(workspace?.id ?? null);

  // The adapter identity changes with the current route; the ref keeps the
  // registered click handler stable while always calling the latest push.
  const pushRef = useRef(push);
  useEffect(() => {
    pushRef.current = push;
  }, [push]);

  useEffect(() => {
    const handleOpen = (payload: DesktopInboxOpenPayload) => {
      const path = systemNotificationPath(payload);
      if (path) pushRef.current(path);
    };
    registerSystemNotificationClickHandler(handleOpen);
    const unsubscribeNative = getDesktopInboxOpen()?.(handleOpen);
    return () => {
      registerSystemNotificationClickHandler(null);
      unsubscribeNative?.();
    };
  }, []);

  return null;
}
