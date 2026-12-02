"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { paths, preferredWorkspacePath } from "@multica/core/paths";
import { useAuthStore } from "@multica/core/auth";
import { workspaceListOptions } from "@multica/core/workspace/queries";
import { DiscoverWorkspacesPage } from "@multica/views/workspace/discover-workspaces-page";

/**
 * Web shell for workspace discovery. Zero-workspace users land here after
 * login; the page also lists pending invitations and the caller's join
 * requests. Members reach it from the workspace switcher.
 */
export default function DiscoverWorkspacesRoutePage() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);
  const { data: wsList = [] } = useQuery({
    ...workspaceListOptions(),
    enabled: !!user,
  });

  useEffect(() => {
    if (!isLoading && !user) {
      router.replace(
        `${paths.login()}?next=${encodeURIComponent(paths.discoverWorkspaces())}`,
      );
    }
  }, [isLoading, user, router]);

  if (isLoading || !user) return null;

  const onClose =
    wsList.length > 0 ? () => router.push(preferredWorkspacePath(wsList[0]!.slug)) : undefined;

  return (
    <div className="h-full overflow-y-auto bg-background">
      <DiscoverWorkspacesPage
        onSelectWorkspace={(slug) => router.push(preferredWorkspacePath(slug))}
        onClose={onClose}
        showBackToWorkspace={wsList.length > 0}
      />
    </div>
  );
}
