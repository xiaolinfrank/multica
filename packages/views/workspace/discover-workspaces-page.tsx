"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowLeft,
  Clock,
  Globe,
  LogOut,
  Plus,
  Search,
  Users,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import { Badge } from "@multica/ui/components/ui/badge";
import { BayClawBrand } from "@multica/ui/components/common/bayclaw-brand";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { useAuthStore } from "@multica/core/auth";
import { useConfigStore } from "@multica/core/config";
import {
  discoverWorkspacesOptions,
  myInvitationListOptions,
  myJoinRequestsOptions,
  workspaceListOptions,
} from "@multica/core/workspace/queries";
import {
  useCancelJoinRequest,
  useCreateJoinRequest,
} from "@multica/core/workspace/mutations";
import type {
  DiscoverableWorkspace,
  MyWorkspaceJoinRequest,
  Workspace,
} from "@multica/core/types";
import { AppLink, useNavigation } from "../navigation";
import { paths } from "@multica/core/paths";
import { useLogout } from "../auth";
import { DragStrip } from "../platform";
import { useT } from "../i18n";
import { WorkspaceAvatar } from "./workspace-avatar";
import { useInvitationActions } from "../invitations/use-invitation-actions";

const SEARCH_DEBOUNCE_MS = 300;
const APPROVAL_POLL_MS = 5000;
const EMPTY_WORKSPACES: Workspace[] = [];
const EMPTY_REQUESTS: MyWorkspaceJoinRequest[] = [];

export interface DiscoverWorkspacesPageProps {
  /** Enter a workspace the caller already belongs to. */
  onSelectWorkspace: (slug: string) => void;
  /** Open the create-workspace flow. Defaults to the `/workspaces/new` link. */
  onCreateWorkspace?: () => void;
  /** Leave discovery for the current workspace (desktop overlay). */
  onClose?: () => void;
  /** Show the back control even when the caller supplies `onClose`. */
  showBackToWorkspace?: boolean;
}

/**
 * Workspace discovery for web (`/workspaces/discover`) and the desktop
 * overlay. It is the landing page for zero-workspace users: pending
 * invitations and the caller's own join requests sit above a searchable
 * directory of discoverable workspaces.
 */
export function DiscoverWorkspacesPage({
  onSelectWorkspace,
  onCreateWorkspace,
  onClose,
  showBackToWorkspace,
}: DiscoverWorkspacesPageProps) {
  const { t } = useT("workspace");
  const { t: tInvite } = useT("invite");
  const { t: tCommon } = useT("common");
  const user = useAuthStore((s) => s.user);
  const workspaceCreationDisabled = useConfigStore(
    (s) => s.workspaceCreationDisabled,
  );
  const logout = useLogout();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [requestTarget, setRequestTarget] =
    useState<DiscoverableWorkspace | null>(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const timer = setTimeout(
      () => setQuery(search.trim()),
      SEARCH_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [search]);

  // Poll lightly only while a zero-workspace user is actively waiting on a
  // pending join request: pre-workspace routes have no workspace WebSocket
  // room, so polling detects approval without requiring a manual refresh.
  const myRequestsQuery = useQuery({
    ...myJoinRequestsOptions(),
    refetchInterval: (q) =>
      (q.state.data ?? []).some((r) => r.status === "pending")
        ? APPROVAL_POLL_MS
        : false,
  });
  const myRequests = myRequestsQuery.data ?? EMPTY_REQUESTS;
  const hasPendingRequest = myRequests.some((r) => r.status === "pending");
  const hasApprovedRequest = myRequests.some((r) => r.status === "approved");

  const workspaceQuery = useQuery({
    ...workspaceListOptions(),
    refetchInterval: (q) =>
      (hasPendingRequest || hasApprovedRequest) && (q.state.data ?? []).length === 0
        ? APPROVAL_POLL_MS
        : false,
  });
  const workspaces = workspaceQuery.data ?? EMPTY_WORKSPACES;
  const { refetch: refetchWorkspaces } = workspaceQuery;
  useEffect(() => {
    if (hasApprovedRequest && workspaceQuery.isFetched && workspaces.length === 0) {
      void refetchWorkspaces();
    }
  }, [hasApprovedRequest, workspaceQuery.isFetched, workspaces.length, refetchWorkspaces]);
  const { data: invitations = [] } = useQuery(myInvitationListOptions());
  const discover = useQuery(discoverWorkspacesOptions({ q: query }));
  const createRequest = useCreateJoinRequest();
  const cancelRequest = useCancelJoinRequest();
  const { accept, decline } = useInvitationActions();
  const { push } = useNavigation();

  // A caller who arrives with no workspace and gains one through an approved
  // request enters it automatically. Refresh `/api/me` before navigating so
  // `onboarded_at` (set by the server on approval) is fresh before the
  // workspace layout guard checks it.
  const startedEmpty = useRef<boolean | null>(null);
  const enteredRequest = useRef<string | null>(null);
  useEffect(() => {
    if (!workspaceQuery.isFetched) return;
    if (startedEmpty.current === null) {
      startedEmpty.current = workspaces.length === 0;
      return;
    }
    if (!startedEmpty.current || workspaces.length === 0) return;
    for (const request of myRequests) {
      if (request.status !== "approved") continue;
      if (enteredRequest.current === request.id) continue;
      if (!workspaces.some((ws) => ws.slug === request.workspace_slug)) continue;
      enteredRequest.current = request.id;
      toast.success(
        t(($) => $.discover.approved_toast, {
          workspace: request.workspace_name,
        }),
      );
      void useAuthStore
        .getState()
        .refreshMe()
        .catch(() => undefined)
        .finally(() => onSelectWorkspace(request.workspace_slug));
      return;
    }
  }, [
    myRequests,
    onSelectWorkspace,
    t,
    workspaceQuery.isFetched,
    workspaces,
  ]);

  const pendingRequests = myRequests.filter(
    (request) => request.status === "pending" || request.status === "rejected",
  );
  const items = discover.data?.items ?? [];
  const zeroWorkspaces = workspaces.length === 0;
  const canGoBack =
    !zeroWorkspaces && (showBackToWorkspace ?? onClose !== undefined);

  const openCreate = () => {
    if (onCreateWorkspace) onCreateWorkspace();
    else push(paths.newWorkspace());
  };

  const submitRequest = async () => {
    if (!requestTarget) return;
    try {
      await createRequest.mutateAsync({
        workspaceId: requestTarget.id,
        message: message.trim() || undefined,
      });
      toast.success(t(($) => $.discover.request_sent));
      setRequestTarget(null);
      setMessage("");
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t(($) => $.discover.request_failed),
      );
    }
  };

  const withdrawRequest = async (requestId: string) => {
    try {
      await cancelRequest.mutateAsync(requestId);
      toast.success(t(($) => $.discover.withdraw_success));
    } catch (error) {
      toast.error(
        error instanceof Error && error.message
          ? error.message
          : t(($) => $.discover.withdraw_failed),
      );
    }
  };

  const invitationSection =
    invitations.length > 0 ? (
      <section className="space-y-3">
        <h2 className="text-title-sm font-semibold">
          {t(($) => $.discover.invitations_title)}
        </h2>
        <ul className="space-y-2">
          {invitations.map((invitation) => {
            const name =
              invitation.workspace_name ??
              tInvite(($) => $.list.workspace_fallback);
            const inviter =
              invitation.inviter_name ||
              invitation.inviter_email ||
              tInvite(($) => $.list.inviter_fallback);
            return (
              <li
                key={invitation.id}
                className="flex items-center gap-3 rounded-lg border border-brand/40 bg-brand/5 p-4"
              >
                <WorkspaceAvatar name={name} size="lg" radius="md" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{name}</div>
                  <div className="truncate text-caption text-muted-foreground">
                    {invitation.role === "guest"
                      ? tInvite(($) => $.list.invited_guest, { inviter })
                      : invitation.role === "admin"
                        ? tInvite(($) => $.list.invited_admin, { inviter })
                        : tInvite(($) => $.list.invited_member, { inviter })}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={accept.isPending || decline.isPending}
                  onClick={() =>
                    decline.mutate(invitation, {
                      onError: (error) =>
                        toast.error(
                          error instanceof Error
                            ? error.message
                            : tInvite(($) => $.errors.decline_failed),
                        ),
                    })
                  }
                >
                  {tInvite(($) => $.list.decline)}
                </Button>
                <Button
                  size="sm"
                  disabled={accept.isPending || decline.isPending}
                  aria-busy={accept.isPending || undefined}
                  onClick={() =>
                    accept.mutate(invitation, {
                      onError: (error) =>
                        toast.error(
                          error instanceof Error
                            ? error.message
                            : tInvite(($) => $.errors.accept_failed),
                        ),
                    })
                  }
                >
                  {tInvite(($) => $.list.accept)}
                </Button>
              </li>
            );
          })}
        </ul>
      </section>
    ) : null;

  const requestSection =
    pendingRequests.length > 0 ? (
      <section className="space-y-3">
        <h2 className="text-title-sm font-semibold">
          {t(($) => $.discover.requests_title)}
        </h2>
        <ul className="space-y-2">
          {pendingRequests.map((request) => (
            <li
              key={request.id}
              className="space-y-2 rounded-lg border border-border bg-card p-4"
            >
              <div className="flex items-start gap-3">
                <WorkspaceAvatar
                  name={request.workspace_name}
                  avatarUrl={request.workspace_avatar_url}
                  size="lg"
                  radius="md"
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">
                    {request.workspace_name}
                  </div>
                  {request.admin_names.length > 0 ? (
                    <div className="truncate text-caption text-muted-foreground">
                      {t(($) => $.discover.admins, {
                        names: request.admin_names.join(", "),
                      })}
                    </div>
                  ) : null}
                </div>
                {request.status === "pending" ? (
                  <Badge variant="secondary" className="shrink-0 gap-1">
                    <Clock className="size-3" aria-hidden="true" />
                    {t(($) => $.discover.waiting)}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="shrink-0">
                    {t(($) => $.discover.rejected)}
                  </Badge>
                )}
              </div>
              {request.message ? (
                <p className="line-clamp-3 text-body text-muted-foreground">
                  {request.message}
                </p>
              ) : null}
              {request.review_note ? (
                <p className="text-caption text-muted-foreground">
                  {t(($) => $.discover.rejected_note, {
                    note: request.review_note,
                  })}
                </p>
              ) : null}
              <div className="flex justify-end gap-2">
                {request.status === "pending" ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={cancelRequest.isPending}
                    aria-busy={cancelRequest.isPending || undefined}
                    onClick={() => void withdrawRequest(request.id)}
                  >
                    {cancelRequest.isPending
                      ? t(($) => $.discover.withdrawing)
                      : t(($) => $.discover.withdraw)}
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      const workspace =
                        items.find(
                          (item) => item.slug === request.workspace_slug,
                        ) ?? {
                          id: request.workspace_id,
                          name: request.workspace_name,
                          slug: request.workspace_slug,
                          description: request.workspace_description,
                          avatar_url: request.workspace_avatar_url,
                          member_count: 0,
                          admin_names: request.admin_names,
                          membership_status: "none" as const,
                          pending_request_id: null,
                          has_pending_invitation: false,
                        };
                      setRequestTarget(workspace);
                      setMessage("");
                    }}
                  >
                    {t(($) => $.discover.reapply)}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>
    ) : null;

  return (
    <div className="relative flex min-h-svh flex-col bg-background">
      <DragStrip />
      <header
        className="flex items-start justify-between gap-4 border-b border-surface-border px-6 py-5 sm:px-10"
        style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
      >
        <div className="min-w-0">
          {canGoBack ? (
            <Button
              variant="ghost"
              size="sm"
              className="-ml-2 mb-1 text-muted-foreground"
              onClick={() => {
                if (onClose) onClose();
                else if (workspaces[0]) onSelectWorkspace(workspaces[0].slug);
              }}
            >
              <ArrowLeft />
              {t(($) => $.discover.back)}
            </Button>
          ) : null}
          {zeroWorkspaces ? (
            <BayClawBrand className="mb-2 text-title-lg" />
          ) : null}
          <h1 className="text-title-lg font-semibold">
            {t(($) => $.discover.title)}
          </h1>
          <p className="mt-1 text-body text-muted-foreground">
            {t(($) => $.discover.subtitle)}
          </p>
        </div>
        {zeroWorkspaces ? (
          <div className="flex shrink-0 items-center gap-2">
            {user?.email ? (
              <span className="hidden max-w-40 truncate text-caption text-muted-foreground sm:block">
                {user.email}
              </span>
            ) : null}
            <Button variant="ghost" size="sm" onClick={logout}>
              <LogOut />
              {t(($) => $.discover.log_out)}
            </Button>
          </div>
        ) : null}
      </header>

      <div className="mx-auto w-full max-w-3xl flex-1 space-y-8 px-6 py-8 sm:px-10">
        {invitationSection}
        {requestSection}

        <section className="space-y-3">
          <div className="relative">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={t(($) => $.discover.search_placeholder)}
              aria-label={t(($) => $.discover.search_placeholder)}
              className="pl-9"
            />
          </div>

          {discover.isLoading ? (
            <div className="space-y-2" aria-hidden="true">
              {[0, 1, 2].map((index) => (
                <div
                  key={index}
                  className="flex items-center gap-3 rounded-lg border border-border p-4"
                >
                  <Skeleton className="size-9 rounded-lg" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-3 w-64" />
                  </div>
                </div>
              ))}
            </div>
          ) : items.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border px-6 py-12 text-center">
              <Globe
                className="size-8 text-muted-foreground"
                aria-hidden="true"
              />
              <p className="text-body text-muted-foreground">
                {query ? t(($) => $.discover.no_results) : t(($) => $.discover.empty)}
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-surface-border rounded-lg border border-border bg-card">
              {items.map((workspace) => (
                <li
                  key={workspace.id}
                  className="flex items-center gap-3 p-4"
                >
                  <WorkspaceAvatar
                    name={workspace.name}
                    avatarUrl={workspace.avatar_url}
                    size="lg"
                    radius="md"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium">
                        {workspace.name}
                      </span>
                      <span className="flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
                        <Users className="size-3" aria-hidden="true" />
                        {t(($) => $.discover.members, {
                          count: workspace.member_count,
                        })}
                      </span>
                    </div>
                    {workspace.description ? (
                      <p className="line-clamp-2 text-caption text-muted-foreground">
                        {workspace.description}
                      </p>
                    ) : null}
                    {workspace.admin_names.length > 0 ? (
                      <p className="truncate text-caption text-muted-foreground">
                        {t(($) => $.discover.admins, {
                          names: workspace.admin_names.join(", "),
                        })}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {workspace.membership_status === "member" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => onSelectWorkspace(workspace.slug)}
                      >
                        {t(($) => $.discover.open)}
                      </Button>
                    ) : workspace.membership_status === "pending" ? (
                      <Badge variant="secondary" className="gap-1">
                        <Clock className="size-3" aria-hidden="true" />
                        {t(($) => $.discover.pending)}
                      </Badge>
                    ) : workspace.has_pending_invitation ? (
                      <Badge variant="outline">
                        {t(($) => $.discover.accept_invite)}
                      </Badge>
                    ) : (
                      <Button
                        size="sm"
                        onClick={() => {
                          setRequestTarget(workspace);
                          setMessage("");
                        }}
                      >
                        {t(($) => $.discover.request)}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {!workspaceCreationDisabled ? (
          <div className="flex justify-center border-t border-surface-border pt-6">
            {onCreateWorkspace ? (
              <Button variant="outline" onClick={openCreate}>
                <Plus />
                {t(($) => $.discover.create_workspace)}
              </Button>
            ) : (
              <Button
                variant="outline"
                render={<AppLink href={paths.newWorkspace()} />}
                nativeButton={false}
              >
                <Plus />
                {t(($) => $.discover.create_workspace)}
              </Button>
            )}
          </div>
        ) : null}
      </div>

      <Dialog
        open={requestTarget !== null}
        onOpenChange={(open) => {
          if (!open && !createRequest.isPending) setRequestTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t(($) => $.discover.request_dialog_title, {
                workspace: requestTarget?.name ?? "",
              })}
            </DialogTitle>
            <DialogDescription>
              {t(($) => $.discover.request_dialog_description)}
            </DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitRequest();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="join-request-message">
                {t(($) => $.discover.message_label)}
              </Label>
              <Textarea
                id="join-request-message"
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                placeholder={t(($) => $.discover.message_placeholder)}
                rows={4}
                maxLength={500}
                className="resize-none"
              />
              <p className="text-caption text-muted-foreground">
                {t(($) => $.discover.message_hint)}
              </p>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setRequestTarget(null)}
                disabled={createRequest.isPending}
              >
                {tCommon(($) => $.cancel)}
              </Button>
              <Button
                type="submit"
                disabled={createRequest.isPending}
                aria-busy={createRequest.isPending || undefined}
              >
                {createRequest.isPending
                  ? t(($) => $.discover.sending)
                  : t(($) => $.discover.send)}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}
