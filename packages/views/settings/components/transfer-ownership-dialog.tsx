"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Crown, User } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { Label } from "@multica/ui/components/ui/label";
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
import type { MemberWithUser } from "@multica/core/types";
import { useTransferWorkspaceOwnership } from "@multica/core/workspace/mutations";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../../i18n";

interface TransferOwnershipDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  workspaceName: string;
  members: MemberWithUser[];
  currentUserId: string;
}

/**
 * Owners hand the workspace to one teammate and pick their own role after
 * the transfer. The server promotes the target and demotes the caller in one
 * transaction, so the workspace never loses its last owner.
 */
export function TransferOwnershipDialog({
  open,
  onOpenChange,
  workspaceId,
  workspaceName,
  members,
  currentUserId,
}: TransferOwnershipDialogProps) {
  const { t } = useT("settings");
  const transfer = useTransferWorkspaceOwnership(workspaceId);
  const [targetId, setTargetId] = useState("");
  const [demoteTo, setDemoteTo] = useState<"admin" | "member">("admin");

  const candidates = members.filter(
    (member) => member.user_id !== currentUserId && member.role !== "guest",
  );

  useEffect(() => {
    if (!open) {
      setTargetId("");
      setDemoteTo("admin");
    }
  }, [open]);

  const target = candidates.find((member) => member.id === targetId);

  const submit = async () => {
    if (!target) return;
    try {
      await transfer.mutateAsync({
        target_member_id: target.id,
        demote_self_to: demoteTo,
      });
      toast.success(
        t(($) => $.workspace.transfer_toast_success, { name: target.name }),
      );
      onOpenChange(false);
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t(($) => $.workspace.transfer_toast_failed),
      );
    }
  };

  const items = candidates.map((member) => ({
    value: member.id,
    label: member.name,
  }));

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && transfer.isPending) return;
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t(($) => $.workspace.transfer_dialog_title)}</DialogTitle>
          <DialogDescription>
            {t(($) => $.workspace.transfer_dialog_description, {
              workspace: workspaceName,
            })}
          </DialogDescription>
        </DialogHeader>

        {candidates.length === 0 ? (
          <p className="text-body text-muted-foreground">
            {t(($) => $.workspace.transfer_no_candidates)}
          </p>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="transfer-target">
                {t(($) => $.workspace.transfer_target_label)}
              </Label>
              <Select
                items={items}
                value={targetId}
                onValueChange={(value) => setTargetId(value ?? "")}
              >
                <SelectTrigger id="transfer-target" className="w-full">
                  <SelectValue>
                    {() =>
                      target?.name ??
                      t(($) => $.workspace.transfer_target_placeholder)
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {items.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <fieldset className="space-y-1.5">
              <legend className="mb-1.5 text-body leading-none font-medium">
                {t(($) => $.workspace.transfer_role_label)}
              </legend>
              {(["admin", "member"] as const).map((role) => (
                <label
                  key={role}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 transition-colors hover:bg-surface-hover",
                    demoteTo === role ? "border-foreground" : "border-border",
                  )}
                >
                  <input
                    type="radio"
                    name="transfer-demote-role"
                    value={role}
                    checked={demoteTo === role}
                    onChange={() => setDemoteTo(role)}
                    className="size-3.5 shrink-0 accent-foreground"
                  />
                  {role === "admin" ? (
                    <Crown className="size-4 text-muted-foreground" aria-hidden="true" />
                  ) : (
                    <User className="size-4 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className="text-body">
                    {role === "admin"
                      ? t(($) => $.members.roles.admin.label)
                      : t(($) => $.members.roles.member.label)}
                  </span>
                </label>
              ))}
            </fieldset>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => onOpenChange(false)}
                disabled={transfer.isPending}
              >
                {t(($) => $.workspace.confirm_cancel)}
              </Button>
              <Button
                type="submit"
                disabled={!target || transfer.isPending}
                aria-busy={transfer.isPending || undefined}
              >
                {transfer.isPending
                  ? t(($) => $.workspace.transferring)
                  : t(($) => $.workspace.transfer_confirm)}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
