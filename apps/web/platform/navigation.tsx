"use client";

import { Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { PrefetchKind } from "next/dist/client/components/router-reducer/router-reducer-types";
import {
  NavigationProvider,
  type NavigationAdapter,
} from "@multica/views/navigation";
import { canGoBackInApp } from "./in-app-history";
import {
  buildBayclawAppNavigateUrl,
  normalizeAppNavigatePath,
} from "./open-in-app";

type DesktopOpenTabFn = (
  targetPath: string,
  tabOptions?: { title?: string; activate?: boolean; dedupe?: boolean },
) => void;

function getDesktopOpenTab(): DesktopOpenTabFn | undefined {
  if (typeof window === "undefined") return undefined;
  const candidate = (
    window as unknown as {
      desktopAPI?: {
        openTab?: unknown;
      };
    }
  ).desktopAPI?.openTab;
  return typeof candidate === "function"
    ? (candidate as DesktopOpenTabFn)
    : undefined;
}

/**
 * Web half of the `multica:navigate` bridge — the event shared content
 * (comments, chat, issue descriptions) fires when a link resolves to an in-app
 * destination. A plain click ("push") is a router push in place. A modifier
 * click normally never reaches here on web — real anchors leave it to the
 * browser — but the editor must intercept every click (contenteditable
 * anchors don't navigate natively), and for those `window.open` is the
 * closest the web can get: JS cannot open a background tab, so both tab
 * dispositions land as a foreground browser tab. When hosted inside the
 * BayClaw desktop shell with tab support, tab dispositions delegate directly
 * to `desktopAPI.openTab`.
 */
function useInternalLinkHandler(router: ReturnType<typeof useRouter>) {
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (
        e as CustomEvent<{ path?: string; disposition?: string }>
      ).detail;
      const path = detail?.path;
      if (!path) return;
      if (
        detail?.disposition === "background-tab" ||
        detail?.disposition === "foreground-tab"
      ) {
        const openTab = getDesktopOpenTab();
        if (openTab) {
          const safePath = normalizeAppNavigatePath(path);
          if (safePath) {
            openTab(safePath, {
              activate: detail.disposition === "foreground-tab",
            });
          }
          return;
        }
        window.open(
          window.location.origin + path,
          "_blank",
          "noopener,noreferrer",
        );
        return;
      }
      router.push(path);
    };
    window.addEventListener("multica:navigate", handler);
    return () => window.removeEventListener("multica:navigate", handler);
  }, [router]);
}

/**
 * The fragment is client-only state Next.js never surfaces: `usePathname()`
 * drops it, and a `router.replace("/x#y")` mutates `window.location` without
 * a render of its own. Reading it through an external store re-reads the URL
 * on every render and re-renders on the events that change it behind React's
 * back, so `adapter.hash` is never a stale copy.
 */
function subscribeToHash(onStoreChange: () => void): () => void {
  window.addEventListener("hashchange", onStoreChange);
  window.addEventListener("popstate", onStoreChange);
  return () => {
    window.removeEventListener("hashchange", onStoreChange);
    window.removeEventListener("popstate", onStoreChange);
  };
}

function NavigationProviderInner({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const hash = useSyncExternalStore(
    subscribeToHash,
    () => window.location.hash,
    () => "",
  );
  useInternalLinkHandler(router);

  const [hasDesktopTabs, setHasDesktopTabs] = useState(false);
  useEffect(() => {
    if (getDesktopOpenTab()) {
      setHasDesktopTabs(true);
    }
  }, []);

  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  useEffect(() => {
    const onNavigatePath = (
      window as unknown as {
        desktopAPI?: {
          onNavigatePath?: (
            handler: (path: string) => void,
          ) => (() => void) | void | undefined;
        };
      }
    ).desktopAPI?.onNavigatePath;
    if (!onNavigatePath) return;
    const unsubscribe = onNavigatePath((targetPath) => {
      const safePath = normalizeAppNavigatePath(targetPath);
      if (safePath) routerRef.current.push(safePath);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  const adapter: NavigationAdapter = {
    push: router.push,
    replace: router.replace,
    back: router.back,
    forward: router.forward,
    canGoBack: canGoBackInApp,
    pathname,
    searchParams: new URLSearchParams(searchParams.toString()),
    hash,
    ...(hasDesktopTabs
      ? {
          openInNewTab: (
            path: string,
            title?: string,
            options?: { activate?: boolean },
          ) => {
            const safePath = normalizeAppNavigatePath(path);
            if (!safePath) return;
            getDesktopOpenTab()?.(safePath, {
              ...(title ? { title } : {}),
              activate: options?.activate === true,
            });
          },
        }
      : {}),
    getShareableUrl: (path: string) =>
      typeof window === "undefined" ? path : window.location.origin + path,
    openInDesktop: (path: string) => {
      const bayclawUrl = buildBayclawAppNavigateUrl(path);
      if (bayclawUrl) {
        window.location.href = bayclawUrl;
        return;
      }
      const url = window.location.origin + path;
      window.location.href = `multica://open/issue?url=${encodeURIComponent(url)}`;
    },
    // router.prefetch is a no-op in dev mode by Next.js design; in production
    // it warms the RSC payload + route chunk so the next push() commits with
    // no network round-trip. Safe to call repeatedly — Next dedupes internally.
    // FULL: workspace routes are dynamic, and the default prefetch stops at
    // their loading boundary, leaving the click to fetch the rest. Their
    // payload is a small client-component shell, so take all of it (MUL-9538).
    prefetch: (path: string) => {
      router.prefetch(path, { kind: PrefetchKind.FULL });
    },
  };

  return <NavigationProvider value={adapter}>{children}</NavigationProvider>;
}

export function WebNavigationProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Suspense>
      <NavigationProviderInner>{children}</NavigationProviderInner>
    </Suspense>
  );
}
