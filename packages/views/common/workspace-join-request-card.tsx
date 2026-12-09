"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Check, Clock, X } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Badge } from "@multica/ui/components/ui/badge";
import { Label } from "@multica/ui/components/ui/label";
import { Textarea } from "@multica/ui/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@multica/ui/components/ui/dialog";
import { useWorkspacePaths } from "@multica/core/paths";
import { workspaceJoinRequestOptions } from "@multica/core/workspace/queries";
import {
  useApproveJoinRequest,
  useRejectJoinRequest,
} from "@multica/core/workspace/mutations";
import type { InboxItem } from "@multica/core/types";
import { AppLink } from "../navigation";
import { useLocale, useT } from "../i18n";

interface InboxJoinRequestProps {
  workspaceId: string;
  requestId: string;
  item: InboxItem;
}

/**
 * Inline approval for a workspace join request. Admins decide without
 * leaving the Inbox; once a decision exists (here or on another device) the
 * card shows the resolved state with its reviewer and note.
 */
export function InboxJoinRequest({
  workspaceId,
  requestId,
  item,
}: InboxJoinRequestProps) {
  const { t } = useT("inbox");
  const { t: tSettings } = useT("settings");
  const locale = useLocale();
  const paths = useWorkspacePaths();
  const { data: request, isLoading } = useQuery(
    workspaceJoinRequestOptions(workspaceId, requestId),
  );
  const approve = useApproveJoinRequest(workspaceId);
  const reject = useRejectJoinRequest(workspaceId);
  const [role, setRole] = useState<"member" | "admin">("member");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [note, setNote] = useState("");

  const name =
    request?.user_name ||
    item.details?.applicant_name ||
    item.details?.applicant_email ||
    "";
  const email = request?.user_email || item.details?.applicant_email || "";
  const message = request?.message || item.details?.message || "";

  const decide = async (action: "approve" | "reject") => {
    try {
      if (action === "approve") {
        await approve.mutateAsync({ requestId, role });
        toast.success(t(($) => $.detail.join_toast_approved, { name }));
      } else {
        await reject.mutateAsync({
          requestId,
          review_note: note.trim() || undefined,
        });
        toast.success(t(($) => $.detail.join_toast_rejected));
        setRejectOpen(false);
        setNote("");
      }
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t(($) => $.detail.join_action_failed),
      );
    }
  };

  if (isLoading && !request) {
    return (
      <div className="mt-4 h-16 animate-pulse motion-reduce:animate-none rounded-lg bg-muted/50" aria-hidden="true" />
    );
  }

  const status = request?.status ?? "pending";
  const busy = approve.isPending || reject.isPending;
  const manageHref = `${paths.settings()}?tab=members&section=requests`;

  return (
    <div className="mt-4 space-y-3 rounded-lg border border-surface-border p-4">
      <div className="space-y-1">
        <p className="text-body font-medium">{name}</p>
        {email ? (
          <p className="text-caption text-muted-foreground">{email}</p>
        ) : null}
        {message ? (
          <p className="whitespace-pre-wrap pt-1 text-body text-muted-foreground">
            {message}
          </p>
        ) : null}
        {request?.created_at ? (
          <p className="text-caption text-muted-foreground">
            {new Date(request.created_at).toLocaleDateString(locale)}
          </p>
        ) : null}
      </div>

      {status === "pending" ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Select
            items={[
              { value: "member", label: tSettings(($) => $.members.roles.member.label) },
              { value: "admin", label: tSettings(($) => $.members.roles.admin.label) },
            ]}
            value={role}
            onValueChange={(value) => setRole(value as "member" | "admin")}
          >
            <SelectTrigger
              className="w-32"
              aria-label={t(($) => $.detail.join_role_label)}
            >
              <SelectValue>
                {() =>
                  role === "admin"
                    ? tSettings(($) => $.members.roles.admin.label)
                    : tSettings(($) => $.members.roles.member.label)
                }
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="member">
                {tSettings(($) => $.members.roles.member.label)}
              </SelectItem>
              <SelectItem value="admin">
                {tSettings(($) => $.members.roles.admin.label)}
              </SelectItem>
            </SelectContent>
          </Select>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setRejectOpen(true)}
          >
            <X className="mr-1.5 h-3.5 w-3.5" />
            {t(($) => $.detail.join_reject)}
          </Button>
          <Button
            size="sm"
            disabled={busy}
            aria-busy={approve.isPending || undefined}
            onClick={() => void decide("approve")}
          >
            <Check className="mr-1.5 h-3.5 w-3.5" />
            {approve.isPending
              ? t(($) => $.detail.join_approving)
              : t(($) => $.detail.join_approve)}
          </Button>
        </div>
      ) : (
        <div className="space-y-1">
          <Badge variant="outline" className="gap-1">
            {status === "approved" ? (
              <Check className="size-3" aria-hidden="true" />
            ) : status === "rejected" ? (
              <X className="size-3" aria-hidden="true" />
            ) : (
              <Clock className="size-3" aria-hidden="true" />
            )}
            {status === "approved"
              ? request?.reviewer_name
                ? t(($) => $.detail.join_status_approved, {
                    name: request.reviewer_name ?? "",
                  })
                : t(($) => $.detail.join_status_approved_anonymous)
              : status === "rejected"
                ? request?.reviewer_name
                  ? t(($) => $.detail.join_status_rejected, {
                      name: request.reviewer_name ?? "",
                    })
                  : t(($) => $.detail.join_status_rejected_anonymous)
                : t(($) => $.detail.join_status_cancelled)}
          </Badge>
          {request?.review_note ? (
            <p className="text-caption text-muted-foreground">
              {t(($) => $.detail.join_status_note, {
                note: request.review_note,
              })}
            </p>
          ) : null}
        </div>
      )}

      <div className="flex justify-end">
        <Button
          variant="link"
          size="sm"
          render={<AppLink href={manageHref} />}
          nativeButton={false}
        >
          {t(($) => $.detail.join_manage_requests)}
        </Button>
      </div>

      <Dialog
        open={rejectOpen}
        onOpenChange={(open) => {
          if (!open && !reject.isPending) setRejectOpen(false);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t(($) => $.detail.join_reject_title)}</DialogTitle>
            <DialogDescription>
              {t(($) => $.detail.join_reject_description)}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`join-reject-note-${requestId}`}>
              {t(($) => $.detail.join_reject_note_label)}
            </Label>
            <Textarea
              id={`join-reject-note-${requestId}`}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              maxLength={500}
              rows={3}
              className="resize-none"
              placeholder={t(($) => $.detail.join_reject_note_placeholder)}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setRejectOpen(false)}
              disabled={reject.isPending}
            >
              {t(($) => $.detail.join_cancel)}
            </Button>
            <Button
              variant="destructive"
              disabled={reject.isPending}
              aria-busy={reject.isPending || undefined}
              onClick={() => void decide("reject")}
            >
              {reject.isPending
                ? t(($) => $.detail.join_rejecting)
                : t(($) => $.detail.join_reject_confirm)}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
