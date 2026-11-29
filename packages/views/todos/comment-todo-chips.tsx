"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { parseMentions } from "@multica/core/issues/comment-trigger-outcomes";
import { memberListOptions } from "@multica/core/workspace/queries";
import type { MemberWithUser } from "@multica/core/types";
import { CircleCheck, X } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@multica/ui/components/ui/tooltip";
import { useT } from "../i18n";

const EMPTY_MEMBERS: MemberWithUser[] = [];

/** Unique non-guest member ids a draft mentions, excluding the author and `@all`. */
export function todoMemberMentions(
  draftContent: string,
  currentUserId: string | null,
  members?: MemberWithUser[],
): string[] {
  const guestIds = members
    ? new Set(members.filter((m) => m.role === "guest").map((m) => m.user_id))
    : null;
  const seen = new Set<string>();
  for (const mention of parseMentions(draftContent)) {
    if (mention.type !== "member") continue;
    if (!mention.id || mention.id === "all" || mention.id === currentUserId) continue;
    if (guestIds?.has(mention.id)) continue;
    seen.add(mention.id);
  }
  return [...seen];
}

/**
 * The suppressed-member state every composer sharing the chips needs: the
 * directory to name people, and the unticked ids. An id drops out as soon as
 * its mention leaves the draft, so the request never suppresses a colleague
 * the comment no longer addresses.
 */
export function useCommentTodoChips(
  draftContent: string,
  wsId: string | undefined,
  enabled: boolean,
  currentUserId: string | null | undefined,
) {
  const userId = currentUserId ?? null;
  const { data: members = EMPTY_MEMBERS } = useQuery({
    ...memberListOptions(wsId ?? ""),
    enabled: !!wsId && enabled,
  });
  const mentionedIds = useMemo(
    () => (enabled ? todoMemberMentions(draftContent, userId, members) : []),
    [draftContent, enabled, members, userId],
  );
  const [suppressedMemberIds, setSuppressedMemberIds] = useState<string[]>([]);
  useEffect(() => {
    const mentioned = new Set(mentionedIds);
    setSuppressedMemberIds((current) => {
      const next = current.filter((id) => mentioned.has(id));
      return next.length === current.length ? current : next;
    });
  }, [mentionedIds]);
  const toggleMember = useCallback((memberId: string) => {
    setSuppressedMemberIds((current) =>
      current.includes(memberId)
        ? current.filter((id) => id !== memberId)
        : [...current, memberId],
    );
  }, []);
  const clear = useCallback(() => setSuppressedMemberIds([]), []);
  return {
    userId,
    members,
    hasTodoChips: mentionedIds.length > 0,
    suppressedMemberIds,
    toggleMember,
    clear,
  };
}

interface CommentTodoChipsProps {
  /** The composer's current markdown. */
  draftContent: string;
  currentUserId?: string | null;
  members: MemberWithUser[];
  /** Members whose todo the author unticked. */
  suppressedMemberIds: string[];
  onToggleMember: (userId: string) => void;
  className?: string;
}

/**
 * The "this mention also creates a todo" row that sits beside the agent
 * trigger chips. A human author's `@member` mentions create a todo by default,
 * so this is the visible, reversible record of that: one chip per mentioned
 * colleague, active until clicked.
 *
 * `@all` never creates todos, so it never gets a chip, and the author cannot
 * hand themselves a todo by mentioning themselves.
 */
export function CommentTodoChips({
  draftContent,
  currentUserId,
  members,
  suppressedMemberIds,
  onToggleMember,
  className,
}: CommentTodoChipsProps) {
  const { t } = useT("todos");

  const mentioned = useMemo(() => {
    const seen = new Set<string>();
    const rows: Array<{ userId: string; label: string }> = [];
    for (const mention of parseMentions(draftContent)) {
      if (mention.type !== "member") continue;
      if (!mention.id || mention.id === "all" || mention.id === currentUserId) continue;
      if (seen.has(mention.id)) continue;
      const member = members.find((candidate) => candidate.user_id === mention.id);
      if (member?.role === "guest") continue;
      seen.add(mention.id);
      rows.push({ userId: mention.id, label: member?.name ?? mention.label });
    }
    return rows;
  }, [draftContent, currentUserId, members]);

  if (mentioned.length === 0) return null;

  const suppressed = new Set(suppressedMemberIds);

  return (
    <div data-testid="comment-todo-chips" className={cn("flex flex-wrap items-center gap-1", className)}>
      {mentioned.map(({ userId, label }) => {
        const isSuppressed = suppressed.has(userId);
        return (
          <Tooltip key={userId}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-member-id={userId}
                  data-suppressed={isSuppressed ? "true" : "false"}
                  aria-pressed={!isSuppressed}
                  aria-label={isSuppressed
                    ? t(($) => $.comment.suppressed, { name: label })
                    : t(($) => $.comment.create, { name: label })}
                  onClick={() => onToggleMember(userId)}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-micro transition-colors",
                    isSuppressed
                      ? "border-input text-muted-foreground hover:text-foreground"
                      : "border-brand/30 bg-brand/10 text-brand hover:bg-brand/15",
                  )}
                >
                  {isSuppressed ? <X aria-hidden className="size-3 shrink-0" /> : <CircleCheck aria-hidden className="size-3 shrink-0" />}
                  <span className="truncate">
                    {isSuppressed
                      ? t(($) => $.comment.suppressed, { name: label })
                      : t(($) => $.comment.create, { name: label })}
                  </span>
                  {!isSuppressed ? <X aria-hidden className="size-3 shrink-0 opacity-60" /> : null}
                </button>
              }
            />
            <TooltipContent>
              {isSuppressed ? t(($) => $.comment.suppressed_hint) : t(($) => $.comment.create_hint)}
            </TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
