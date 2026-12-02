import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, errorCode } from "@multica/core/api";
import { isMemberLimitReachedError } from "@multica/core/billing";
import { useAuthStore } from "@multica/core/auth";
import { workspaceKeys } from "@multica/core/workspace/queries";
import type { ShareLinkInfo, Workspace } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Card, CardContent } from "@multica/ui/components/ui/card";
import { ArrowLeft } from "@multica/ui/icons";
import { useT } from "@multica/views/i18n";
import { useNavigation } from "@multica/views/navigation";
import { DragStrip } from "@multica/views/platform";
import { paths } from "@multica/core/paths";

const REDIRECT_DELAY_MS = 1200;

export interface JoinShareLinkOverlayProps {
  code: string;
  /** Enter the workspace the link grants access to. */
  onJoined: (workspaceSlug: string) => void;
  /** Leave the overlay for the current workspace, when there is one. */
  onBack?: () => void;
}

/**
 * Share-link join flow (`/join?code=...`) for the desktop window overlay.
 * The web route and this view share the same endpoints and copy; the desktop
 * version refreshes the session and the workspace list before entering so an
 * un-onboarded account is not bounced back to onboarding.
 */
export function JoinShareLinkOverlay({
  code,
  onJoined,
  onBack,
}: JoinShareLinkOverlayProps) {
  const { t } = useT("invite");
  const { push } = useNavigation();
  const queryClient = useQueryClient();
  const user = useAuthStore((s) => s.user);

  const [info, setInfo] = useState<ShareLinkInfo | null>(null);
  const [infoError, setInfoError] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joinedSlug, setJoinedSlug] = useState<string | null>(null);
  // The workspace has no free member slot; the link works again once it
  // upgrades, so the join stays one click away.
  const [workspaceFull, setWorkspaceFull] = useState(false);

  const onJoinedRef = useRef(onJoined);
  useEffect(() => {
    onJoinedRef.current = onJoined;
  }, [onJoined]);

  useEffect(() => {
    if (!joinedSlug) return;
    const timer = setTimeout(
      () => onJoinedRef.current(joinedSlug),
      REDIRECT_DELAY_MS,
    );
    return () => clearTimeout(timer);
  }, [joinedSlug]);

  // The preview endpoint needs no auth: it exposes only the workspace
  // name/slug and the inviter.
  useEffect(() => {
    if (!code) {
      setInfoError(t(($) => $.join.no_code));
      return;
    }
    let cancelled = false;
    setInfo(null);
    setInfoError(null);
    api
      .getShareLinkInfo(code)
      .then((data) => {
        if (!cancelled) setInfo(data);
      })
      .catch(() => {
        if (!cancelled) setInfoError(t(($) => $.join.invalid));
      });
    return () => {
      cancelled = true;
    };
  }, [code, t]);

  const enterWorkspace = async (workspaceSlug: string) => {
    // Joining does not run onboarding; refresh the local user before the
    // redirect so the workspace layout doesn't bounce an un-onboarded account
    // back to onboarding.
    await useAuthStore.getState().refreshMe().catch(() => undefined);
    const list = await api.listWorkspaces().catch(() => [] as Workspace[]);
    queryClient.setQueryData(workspaceKeys.list(), list);
    const slug = workspaceSlug || list[0]?.slug;
    if (slug) {
      setJoinedSlug(slug);
      return;
    }
    // Nothing joined and no membership to enter: fall back to discovery.
    push(paths.discoverWorkspaces());
  };

  const handleJoin = async () => {
    if (!code || !user || joining) return;
    setJoining(true);
    setJoinError(null);
    setWorkspaceFull(false);
    try {
      const result = await api.joinByShareLink(code);
      await enterWorkspace(result.workspace_slug || result.workspace_id);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.includes("already a member")) {
        await enterWorkspace(info?.workspace_slug ?? "");
        return;
      }
      setJoining(false);
      if (isMemberLimitReachedError(error)) {
        setWorkspaceFull(true);
        return;
      }
      const failureCode = errorCode(error);
      if (failureCode === "seat_capacity_full") {
        setJoinError(t(($) => $.join.seats_full));
        return;
      }
      if (failureCode === "seat_capacity_unavailable") {
        setJoinError(t(($) => $.join.seats_unavailable));
        return;
      }
      setJoinError(message || t(($) => $.join.join_failed));
    }
  };

  return (
    <div className="relative flex min-h-svh flex-col bg-background">
      <DragStrip />
      {onBack ? (
        <Button
          variant="ghost"
          size="sm"
          className="absolute top-16 left-12 text-muted-foreground"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          onClick={onBack}
        >
          <ArrowLeft />
          {t(($) => $.header.back)}
        </Button>
      ) : null}
      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-12">
        <Card className="w-full max-w-md">
          <CardContent className="space-y-4 pt-6">
            {joinedSlug ? (
              <>
                <h1 className="text-center text-title-lg font-semibold">
                  {t(($) => $.join.joined_title)}
                </h1>
                <p className="text-center text-muted-foreground">
                  {t(($) => $.join.redirecting)}
                </p>
              </>
            ) : infoError ? (
              <>
                <h1 className="text-center text-title-lg font-semibold">
                  {t(($) => $.join.error_title)}
                </h1>
                <p className="text-center text-muted-foreground">{infoError}</p>
                <div className="flex justify-center pt-2">
                  <Button
                    variant="outline"
                    onClick={() => push(paths.discoverWorkspaces())}
                  >
                    {t(($) => $.join.go_home)}
                  </Button>
                </div>
              </>
            ) : !info ? (
              <div className="py-6 text-center text-muted-foreground">
                {t(($) => $.join.loading)}
              </div>
            ) : workspaceFull ? (
              <>
                <h1 className="text-center text-title-lg font-semibold">
                  {t(($) => $.join.full_title, {
                    workspace: info.workspace_name,
                  })}
                </h1>
                <p className="text-center text-muted-foreground">
                  {t(($) => $.join.full_description)}
                </p>
                <div className="flex justify-center pt-2">
                  <Button
                    variant="outline"
                    onClick={() => void handleJoin()}
                    disabled={joining}
                  >
                    {joining ? t(($) => $.join.joining) : t(($) => $.join.retry)}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <h1 className="text-center text-title-lg font-semibold">
                  {t(($) => $.join.title, { workspace: info.workspace_name })}
                </h1>
                {info.creator_name ? (
                  <p className="text-center text-muted-foreground">
                    {t(($) => $.join.invited_by, { name: info.creator_name })}
                  </p>
                ) : null}
                <p className="flex items-center justify-center gap-2 text-center text-body text-muted-foreground">
                  <span>{t(($) => $.join.join_as)}</span>
                  <Badge variant="outline">
                    {info.role === "admin"
                      ? t(($) => $.join.role_admin)
                      : info.role === "guest"
                        ? t(($) => $.join.role_guest)
                        : t(($) => $.join.role_member)}
                  </Badge>
                </p>
                {!user ? (
                  <p className="text-center text-body text-muted-foreground">
                    {t(($) => $.join.login_required)}
                  </p>
                ) : null}
                {joinError ? (
                  <p className="text-center text-body text-destructive">
                    {joinError}
                  </p>
                ) : null}
                <div className="flex justify-center gap-2 pt-2">
                  <Button
                    onClick={() => void handleJoin()}
                    disabled={joining || !user}
                    aria-busy={joining || undefined}
                  >
                    {joining
                      ? t(($) => $.join.joining)
                      : user
                        ? t(($) => $.join.join)
                        : t(($) => $.join.log_in_to_join)}
                  </Button>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
