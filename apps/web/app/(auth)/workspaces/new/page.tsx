"use client";

import { preferredWorkspacePath } from "@multica/core/paths";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuthStore } from "@multica/core/auth";
import { paths } from "@multica/core/paths";
import { workspaceListOptions } from "@multica/core/workspace/queries";
import { CliInstallInstructions, OnboardingFlow } from "@multica/views/onboarding";

/**
 * Creating a workspace runs the onboarding flow, entered at the workspace
 * step. A second workspace needs everything the first one needed — a runtime
 * connected to it, and its own Mika — so the only honest difference is that
 * this member has already met the product. Running one flow is what keeps the
 * two paths from drifting apart.
 *
 * `/onboarding` keeps its own guard and stays first-run only; this route is
 * the explicit already-onboarded entry point, so nothing has to bypass that
 * guard.
 */
export default function Page() {
  const router = useRouter();
  const user = useAuthStore((s) => s.user);
  const isLoading = useAuthStore((s) => s.isLoading);
  const { data: wsList = [] } = useQuery({
    ...workspaceListOptions(),
    enabled: !!user,
  });

  useEffect(() => {
    if (!isLoading && !user) router.replace(paths.login());
  }, [isLoading, user, router]);

  if (isLoading || !user) return null;

  // Cancel returns to the default workspace, or to discovery when the user
  // has none; a zero-workspace user can always step back to discovery.
  const onCancel = () =>
    router.push(
      wsList.length > 0 ? paths.root() : paths.discoverWorkspaces(),
    );

  return (
    <div className="h-full overflow-y-auto bg-background">
      <OnboardingFlow
        mode="new_workspace"
        onCancel={onCancel}
        onComplete={(ws, destination) => {
          if (ws && destination?.kind === "chat") {
            router.push(
              paths.workspace(ws.slug).chatSession(destination.sessionId),
            );
          } else if (ws && destination?.kind === "issue") {
            router.push(
              paths.workspace(ws.slug).issueDetail(destination.issueRef),
            );
          } else if (ws) {
            router.push(preferredWorkspacePath(ws.slug));
          } else {
            router.push(paths.root());
          }
        }}
        runtimeInstructions={<CliInstallInstructions />}
      />
    </div>
  );
}
