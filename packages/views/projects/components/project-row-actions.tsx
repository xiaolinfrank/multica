"use client";

import { useRef, useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Archive, ArchiveRestore, ExternalLink, Link2, Pencil, Pin, PinOff, Trash2, Type } from "@multica/ui/icons";
import { copyText, copyTextAndHtml } from "@multica/ui/lib/clipboard";
import { Button } from "@multica/ui/components/ui/button";
import { Spinner } from "@multica/ui/components/ui/spinner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@multica/ui/components/ui/dropdown-menu";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { containerOperationAllowed, containerOperationBasisOptions } from "@multica/core/issues";
import { useModalStore } from "@multica/core/modals";
import { useWorkspacePaths } from "@multica/core/paths";
import { pinListOptions, useCreatePin, useDeletePin } from "@multica/core/pins";
import { ProjectDeletionOfflineError, useDeleteProject } from "@multica/core/projects";
import { canDeleteProject } from "@multica/core/projects/deletion-permissions";
import type { Project } from "@multica/core/types";
import { agentListOptions, memberListOptions } from "@multica/core/workspace/queries";
import { useCockpitCommandContext } from "../../cockpit/components/use-cockpit-command-context";
import { useT } from "../../i18n";
import { ContainerOperationRestriction } from "../../issues/components/issue-operation-restriction";
import { useIntentNavigate, useNavigation } from "../../navigation";
import { CollectionRowMenu } from "../../layout/collection-list";
import { titleLinkPayload } from "../../common/title-link";
import { useArchiveProjects, useRestoreProjects } from "./project-archive";
import { getProjectFoldersExtension } from "../../extensions";

export function DeleteProjectsDialog({
  rows,
  open,
  onOpenChange,
  onOpenChangeComplete,
  onDeleted,
  onApplied,
  onArchiveInstead,
}: {
  rows: Project[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenChangeComplete: (open: boolean) => void;
  onDeleted?: () => void;
  onApplied?: (id: string) => void;
  /** Offers archiving as the reversible alternative; omitted when every row is already archived. */
  onArchiveInstead?: () => void;
}) {
  const { t } = useT("projects");
  const wsId = useWorkspaceId();
  const capture = useCockpitCommandContext(JSON.stringify([wsId, open]));
  const canArchiveInstead = !!onArchiveInstead && rows.some((p) => !p.archived_at);
  const deleteProject = useDeleteProject();
  const lock = useRef(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const queries = useQueries({
    queries: rows.map((row) => containerOperationBasisOptions(wsId, "project", row.id)),
  });
  const allowed = rows.length > 0 && queries.every((query) =>
    !query.isError && containerOperationAllowed(query.data, "delete"),
  );

  const changeOpen = (nextOpen: boolean) => {
    if (lock.current) return;
    onOpenChange(nextOpen);
  };

  const handleDelete = async () => {
    if (!open || lock.current || !allowed) return;
    const isCurrent = capture();
    lock.current = true;
    setDeleting(true);
    setError("");
    try {
      for (const project of rows) {
        await deleteProject.mutateAsync(project.id);
        if (!isCurrent()) return;
        onApplied?.(project.id);
      }
      onOpenChange(false);
      onDeleted?.();
    } catch (err) {
      const message = err instanceof ProjectDeletionOfflineError
        ? t(($) => $.delete_dialog.offline_error)
        : err instanceof Error ? err.message : String(err);
      toast.error(message);
      if (isCurrent()) setError(message);
    } finally {
      lock.current = false;
      setDeleting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className="sm:max-w-md" showCloseButton={!deleting}>
        <DialogHeader>
          <DialogTitle>{t(($) => $.delete_dialog.title)}</DialogTitle>
          <DialogDescription>
            {t(($) => $.delete_dialog.description)}
          </DialogDescription>
        </DialogHeader>
        <div className="max-h-[45%] overflow-y-auto">
          {rows.map((row, index) => {
            const query = queries[index]!;
            return (
              <section key={row.id} className="space-y-1">
                {onApplied && <p className="break-words text-caption font-medium">{row.title}</p>}
                <ContainerOperationRestriction
                  basis={query.isError ? undefined : query.data}
                  operation="delete"
                  pending={query.isPending}
                  error={query.isError}
                  retry={() => void query.refetch()}
                />
              </section>
            );
          })}
        </div>
        {error && <p role="alert" className="text-caption text-destructive">{error}</p>}
        {canArchiveInstead && (
          <div className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-caption text-muted-foreground">
            <Archive className="mt-0.5 size-3.5 shrink-0" />
            <span>{t(($) => $.delete_dialog.archive_hint)}</span>
          </div>
        )}
        <DialogFooter>
          {canArchiveInstead && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="sm:mr-auto"
              disabled={deleting}
              onClick={() => {
                changeOpen(false);
                onArchiveInstead?.();
              }}
            >
              <Archive className="size-3.5" />
              {t(($) => $.delete_dialog.archive_instead)}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={deleting}
            onClick={() => changeOpen(false)}
          >
            {t(($) => $.delete_dialog.cancel)}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={deleting || !allowed}
            aria-busy={deleting}
            onClick={handleDelete}
          >
            {deleting && <Spinner className="size-3.5" aria-hidden="true" />}
            {t(($) => $.delete_dialog.confirm)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A project's row menu, shared by the projects page (table rows, ⋯ and
 * right-click, and cards) and the sidebar. `leading` items go first, for
 * actions only one surface offers; `triggerHidden` is for rows that open it
 * only on right-click.
 */
export function ProjectRowActions({
  project,
  pinned,
  canDelete,
  leading,
  trailing,
  triggerHidden,
  finalFocus,
}: {
  project: Project;
  pinned: boolean;
  canDelete: boolean;
  leading?: ReactNode;
  /** After the project's own items, e.g. the surrounding comment's submenu. */
  trailing?: ReactNode;
  triggerHidden?: boolean;
  finalFocus?: () => boolean;
}) {
  const { t } = useT("projects");
  const { t: tCommon } = useT("common");
  const { t: tLayout } = useT("layout");
  const ProjectFolderItems = getProjectFoldersExtension()?.ProjectMenuItems;
  const wsPaths = useWorkspacePaths();
  const intentNavigate = useIntentNavigate();
  const { getShareableUrl } = useNavigation();
  const createPin = useCreatePin();
  const deletePin = useDeletePin();
  const [deleteDialog, setDeleteDialog] = useState<"closed" | "open" | "closing">("closed");
  const { requestArchive, dialog: archiveDialog } = useArchiveProjects();
  const restore = useRestoreProjects();

  const togglePin = () => {
    if (pinned) deletePin.mutate({ itemType: "project", itemId: project.id });
    else createPin.mutate({ item_type: "project", item_id: project.id });
  };
  const copyLink = async () => {
    if (await copyText(getShareableUrl(wsPaths.projectDetail(project.id)))) {
      toast.success(tLayout(($) => $.rail.link_copied));
    }
  };
  const copyTitleAsLink = async () => {
    const { text, html } = titleLinkPayload(
      project.title,
      getShareableUrl(wsPaths.projectDetail(project.id)),
    );
    if (await copyTextAndHtml(text, html)) {
      toast.success(t(($) => $.detail.toast_title_link_copied));
    } else {
      toast.error(t(($) => $.detail.toast_title_link_copy_failed));
    }
  };

  return (
    <>
      <CollectionRowMenu
        label={t(($) => $.page.row_menu)}
        contentClassName="w-auto min-w-52"
        triggerHidden={triggerHidden}
        finalFocus={finalFocus}
      >
        {leading && (
          <>
            {leading}
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem
          onClick={() =>
            useModalStore
              .getState()
              .open("project-rename", { projectId: project.id, title: project.title })
          }
        >
          <Pencil className="size-3.5" />
          {t(($) => $.page.rename)}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() =>
            intentNavigate(
              wsPaths.projectDetail(project.id),
              "foreground-tab",
              project.title,
            )
          }
        >
          <ExternalLink className="size-3.5" />
          {tCommon(($) => $.navigation.open_in_new_tab)}
        </DropdownMenuItem>
        {ProjectFolderItems && <ProjectFolderItems project={project} />}
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={togglePin}>
          {pinned ? (
            <PinOff className="size-3.5" />
          ) : (
            <Pin className="size-3.5" />
          )}
          {pinned ? t(($) => $.page.unpin) : t(($) => $.page.pin)}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void copyLink()}>
          <Link2 className="size-3.5" />
          {tLayout(($) => $.rail.copy_link)}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void copyTitleAsLink()}>
          <Type className="size-3.5" />
          {t(($) => $.detail.copy_title_as_link)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {project.archived_at ? (
          <DropdownMenuItem onClick={() => restore(project)}>
            <ArchiveRestore className="size-3.5" />
            {t(($) => $.page.restore)}
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onClick={() => requestArchive([project])}>
            <Archive className="size-3.5" />
            {t(($) => $.page.archive)}
          </DropdownMenuItem>
        )}
        {canDelete && (
          <DropdownMenuItem
            variant="destructive"
            onClick={() => setDeleteDialog("open")}
          >
            <Trash2 className="size-3.5" />
            {t(($) => $.page.delete)}
          </DropdownMenuItem>
        )}
        {trailing}
      </CollectionRowMenu>

      {deleteDialog !== "closed" && (
        <DeleteProjectsDialog
          rows={[project]}
          open={deleteDialog === "open"}
          onOpenChange={(open) => setDeleteDialog(open ? "open" : "closing")}
          onOpenChangeComplete={(open) => { if (!open) setDeleteDialog("closed"); }}
          onArchiveInstead={() => requestArchive([project], { immediate: true })}
        />
      )}
      {archiveDialog}
    </>
  );
}

/**
 * ProjectRowActions for a surface that does not already hold the viewer's
 * pins and permissions: it reads them from the shared caches.
 */
export function ProjectMenu({
  project,
  leading,
  trailing,
  triggerHidden,
  finalFocus,
}: {
  project: Project;
  leading?: ReactNode;
  trailing?: ReactNode;
  triggerHidden?: boolean;
  finalFocus?: () => boolean;
}) {
  const wsId = useWorkspaceId();
  const userId = useAuthStore((s) => s.user?.id ?? null);
  const { data: members = [] } = useQuery(memberListOptions(wsId));
  const { data: agents = [] } = useQuery(agentListOptions(wsId));
  const { data: pins = [] } = useQuery({
    ...pinListOptions(wsId, userId ?? ""),
    enabled: !!wsId && !!userId,
  });
  const role = members.find((m) => m.user_id === userId)?.role ?? null;
  const pinned = pins.some((pin) => pin.item_type === "project" && pin.item_id === project.id);

  return (
    <ProjectRowActions
      project={project}
      pinned={pinned}
      canDelete={canDeleteProject(project, userId, role, agents)}
      leading={leading}
      trailing={trailing}
      triggerHidden={triggerHidden}
      finalFocus={finalFocus}
    />
  );
}
