"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { PRIORITY_CONFIG, PRIORITY_DISPLAY_ORDER } from "@multica/core/issues/config";
import {
  dateOnlyToLocalDate,
  formatDateOnly,
  toDateOnly,
} from "@multica/core/issues/date";
import type { Issue, MemberWithUser, Project, TodoPriority } from "@multica/core/types";
import {
  ArrowUpRight,
  Calendar,
  CalendarDays,
  Check,
  CircleDot,
  Clock,
  FolderKanban,
  Search,
  Sun,
  User,
  X,
} from "@multica/ui/icons";
import { Input } from "@multica/ui/components/ui/input";
import { LazyCalendar } from "@multica/ui/components/ui/lazy-calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@multica/ui/components/ui/popover";
import { cn } from "@multica/ui/lib/utils";
import type { TFunction } from "i18next";
import { ActorAvatar } from "../common/actor-avatar";
import { matchesPinyin } from "../editor/extensions/pinyin-match";
import { PriorityIcon } from "../issues/components/priority-icon";
import { PickerItem, PropertyPicker } from "../issues/components/pickers/property-picker";
import { useLocale, useT } from "../i18n";
import type { LinkedIssueRef } from "./todo-mention-popover";
import { todayDateOnly } from "./todo-shared";

export const TODO_PILL_CLASS =
  "inline-flex h-7 max-w-44 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-caption text-muted-foreground transition-colors hover:border-foreground/25 hover:text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50";

/** Add whole local calendar days to a `YYYY-MM-DD` date string. */
export function addDateOnlyDays(dateOnly: string, days: number): string {
  const date = new Date(`${dateOnly}T00:00:00`);
  date.setDate(date.getDate() + days);
  return todayDateOnly(date);
}

/** Next upcoming Monday relative to `today` (`YYYY-MM-DD`). */
export function nextMondayDateOnly(today: string): string {
  const date = new Date(`${today}T00:00:00`);
  const day = date.getDay(); // 0=Sun, 1=Mon, ...
  const delta = day === 0 ? 1 : 8 - day;
  date.setDate(date.getDate() + delta);
  return todayDateOnly(date);
}

/** Whole-day difference `target - today`. */
export function diffDateOnlyDays(target: string, today: string): number {
  const a = new Date(`${target}T00:00:00`).getTime();
  const b = new Date(`${today}T00:00:00`).getTime();
  return Math.round((a - b) / 86_400_000);
}

export type TodoDueTone = "overdue" | "today" | "soon" | "normal";

export function formatRelativeTodoDate(
  dueDate: string,
  today: string,
  locale: string,
  t: TFunction<"todos">,
  isDone = false,
): { label: string; tone: TodoDueTone } {
  const diff = diffDateOnlyDays(dueDate, today);
  if (diff === 0) return { label: t(($) => $.dates.today), tone: isDone ? "normal" : "today" };
  if (diff === 1) return { label: t(($) => $.dates.tomorrow), tone: isDone ? "normal" : "soon" };
  if (diff === -1) return { label: t(($) => $.dates.yesterday), tone: isDone ? "normal" : "overdue" };
  if (diff < -1) {
    return {
      label: isDone
        ? formatDateOnly(dueDate, { month: "short", day: "numeric" }, locale)
        : t(($) => $.dates.overdue_days, { count: -diff }),
      tone: isDone ? "normal" : "overdue",
    };
  }
  return {
    label: formatDateOnly(dueDate, { month: "short", day: "numeric" }, locale),
    tone: "normal",
  };
}

export function dueToneClass(tone: TodoDueTone): string {
  if (tone === "overdue") return "text-destructive";
  if (tone === "today") return "text-brand";
  if (tone === "soon") return "text-foreground";
  return "text-muted-foreground";
}

/**
 * Mainstream Todo date picker (TickTick / Todoist / Things 3 pattern):
 * 1-click Today / Tomorrow / Next Monday shortcuts above a full calendar,
 * with smart relative date labels on the trigger.
 */
export function TodoDatePicker({
  value,
  onChange,
  disabled,
  align = "start",
  isDone = false,
  trigger,
  ariaLabel,
  className,
}: {
  value: string | null;
  onChange: (next: string | null) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  isDone?: boolean;
  trigger?: ReactNode;
  ariaLabel?: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const today = todayDateOnly();
  const tomorrow = addDateOnlyDays(today, 1);
  const rawNextMonday = nextMondayDateOnly(today);
  // Avoid duplicating "Tomorrow" when today is Sunday: push to the following Monday.
  const nextMonday = rawNextMonday === tomorrow ? addDateOnlyDays(rawNextMonday, 7) : rawNextMonday;
  const selectedDate = dateOnlyToLocalDate(value);
  const formatted = value ? formatRelativeTodoDate(value, today, locale, t, isDone) : null;

  const pick = (next: string | null) => {
    onChange(next);
    setOpen(false);
  };

  const presets = [
    { key: "today", label: t(($) => $.dates.today), value: today, icon: Sun },
    { key: "tomorrow", label: t(($) => $.dates.tomorrow), value: tomorrow, icon: Clock },
    { key: "next_week", label: t(($) => $.dates.next_week), value: nextMonday, icon: CalendarDays },
  ];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={ariaLabel ?? t(($) => $.dates.set_due)}
            onClick={(event) => event.stopPropagation()}
            className={
              trigger
                ? cn("inline-flex items-center", className)
                : cn(
                  TODO_PILL_CLASS,
                  formatted ? dueToneClass(formatted.tone) : undefined,
                  formatted?.tone === "overdue" && "border-destructive/30 bg-destructive/5",
                  formatted?.tone === "today" && "border-brand/30 bg-brand/5",
                  className,
                )
            }
          >
            {trigger ?? (
              <>
                <Calendar aria-hidden className="size-3.5 shrink-0" />
                <span className="truncate">{formatted ? formatted.label : t(($) => $.dates.set_due)}</span>
              </>
            )}
          </button>
        }
      />
      <PopoverContent
        align={align}
        className="w-auto p-0"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex flex-col border-b border-border/70 p-1">
          {presets.map((preset) => {
            const Icon = preset.icon;
            const active = value === preset.value;
            return (
              <button
                key={preset.key}
                type="button"
                onClick={() => pick(preset.value)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                  active && "bg-accent/70 font-medium text-foreground",
                )}
              >
                <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="flex-1 text-foreground">{preset.label}</span>
                <span className="text-micro tabular-nums text-muted-foreground">
                  {formatDateOnly(preset.value, { month: "short", day: "numeric" }, locale)}
                </span>
                {active ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
              </button>
            );
          })}
          {value ? (
            <button
              type="button"
              onClick={() => pick(null)}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X aria-hidden className="size-3.5 shrink-0" />
              <span>{t(($) => $.dates.clear)}</span>
            </button>
          ) : null}
        </div>
        <LazyCalendar
          mode="single"
          selected={selectedDate}
          onSelect={(date: Date | undefined) => pick(date ? toDateOnly(date) : null)}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * Priority selector reusing BayClaw's `PropertyPicker` + `PriorityIcon` +
 * `PRIORITY_CONFIG` so priority colors match Issues everywhere.
 */
export function TodoPriorityPicker({
  value,
  onChange,
  disabled,
  align = "start",
  trigger,
  ariaLabel,
  className,
}: {
  value: TodoPriority;
  onChange: (priority: TodoPriority) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  trigger?: ReactNode;
  ariaLabel?: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const [open, setOpen] = useState(false);

  const labelOf = (priority: TodoPriority) => {
    if (priority === "urgent") return t(($) => $.priority.urgent);
    if (priority === "high") return t(($) => $.priority.high);
    if (priority === "medium") return t(($) => $.priority.medium);
    if (priority === "low") return t(($) => $.priority.low);
    return t(($) => $.priority.none);
  };

  return (
    <PropertyPicker
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
      }}
      width="w-44"
      align={align}
      triggerRender={
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? t(($) => $.quick.priority)}
          onClick={(event) => event.stopPropagation()}
          className={
            trigger
              ? cn("inline-flex items-center", className)
              : cn(
                TODO_PILL_CLASS,
                value !== "none" && "text-foreground",
                className,
              )
          }
        />
      }
      trigger={
        trigger ?? (
          <>
            <PriorityIcon priority={value} className="size-3.5 shrink-0" />
            <span className="truncate">{labelOf(value)}</span>
          </>
        )
      }
    >
      {PRIORITY_DISPLAY_ORDER.map((priority) => {
        const cfg = PRIORITY_CONFIG[priority];
        return (
          <PickerItem
            key={priority}
            selected={priority === value}
            onClick={() => {
              onChange(priority);
              setOpen(false);
            }}
          >
            <span
              className={cn(
                "inline-flex items-center gap-1.5 rounded-xs px-1.5 py-0.5 text-caption font-medium",
                cfg.badgeBg,
                cfg.badgeText,
              )}
            >
              <PriorityIcon priority={priority} className="size-3" inheritColor />
              {labelOf(priority)}
            </span>
          </PickerItem>
        );
      })}
    </PropertyPicker>
  );
}

/**
 * Searchable human-member picker with Pinyin matching. Supports both single
 * assignee selection (on a todo row) and multi-assignee toggling (in the
 * quick-add composer).
 */
export function TodoAssigneePicker({
  members,
  selectedIds,
  currentUserId,
  multiple = false,
  onSelectSingle,
  onToggleId,
  disabled,
  align = "start",
  ariaLabel,
  placeholderLabel,
  className,
}: {
  members: MemberWithUser[];
  selectedIds: readonly string[];
  currentUserId: string | null;
  multiple?: boolean;
  onSelectSingle?: (userId: string) => void;
  onToggleId?: (userId: string) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  ariaLabel?: string;
  placeholderLabel?: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return members
      .filter((member) => {
        if (member.role === "guest") return false;
        if (!q) return true;
        return (
          member.name.toLowerCase().includes(q) ||
          member.email.toLowerCase().includes(q) ||
          matchesPinyin(member.name, q)
        );
      })
      .sort((a, b) => {
        if (a.user_id === currentUserId) return -1;
        if (b.user_id === currentUserId) return 1;
        return a.name.localeCompare(b.name);
      });
  }, [currentUserId, members, query]);

  const primaryMember = selectedIds.length > 0
    ? members.find((member) => member.user_id === selectedIds[0])
    : undefined;

  return (
    <PropertyPicker
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
        if (!next) setQuery("");
      }}
      searchable
      searchPlaceholder={t(($) => $.filters.search_placeholder)}
      onSearchChange={setQuery}
      width="w-56"
      align={align}
      triggerRender={
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? t(($) => $.quick.assignee)}
          onClick={(event) => event.stopPropagation()}
          className={cn(
            TODO_PILL_CLASS,
            selectedIds.length > 0 && "text-foreground",
            className,
          )}
        />
      }
      trigger={
        multiple && selectedIds.length > 1 ? (
          <>
            <User aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{placeholderLabel ?? t(($) => $.quick.add_assignee)}</span>
          </>
        ) : primaryMember ? (
          <>
            <ActorAvatar
              actorType="member"
              actorId={primaryMember.user_id}
              name={primaryMember.name}
              size="xs"
              profileLink={false}
            />
            <span className="truncate">{primaryMember.name}</span>
          </>
        ) : (
          <>
            <User aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{placeholderLabel ?? t(($) => $.quick.assignee)}</span>
          </>
        )
      }
    >
      {filtered.map((member) => {
        const selected = selectedIds.includes(member.user_id);
        const isSelf = member.user_id === currentUserId;
        return (
          <PickerItem
            key={member.user_id}
            selected={selected}
            onClick={() => {
              if (multiple && onToggleId) {
                onToggleId(member.user_id);
              } else if (onSelectSingle) {
                onSelectSingle(member.user_id);
                setOpen(false);
              }
            }}
          >
            <ActorAvatar
              actorType="member"
              actorId={member.user_id}
              name={member.name}
              size="xs"
              profileLink={false}
            />
            <span className="min-w-0 flex-1 truncate">{member.name}</span>
            {isSelf ? (
              <span className="shrink-0 rounded-sm bg-muted px-1 text-micro text-muted-foreground">
                {t(($) => $.quick.mention_you)}
              </span>
            ) : null}
          </PickerItem>
        );
      })}
    </PropertyPicker>
  );
}

/** Searchable workspace project picker using BayClaw's `PropertyPicker`. */
export function TodoProjectPicker({
  projects,
  value,
  onChange,
  disabled,
  align = "start",
  ariaLabel,
  emptyLabel,
  className,
}: {
  projects: Project[];
  value: string | null;
  onChange: (projectId: string | null) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  ariaLabel?: string;
  emptyLabel?: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const resolvedEmptyLabel = emptyLabel ?? t(($) => $.quick.no_project);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (project) =>
        project.title.toLowerCase().includes(q) || matchesPinyin(project.title, q),
    );
  }, [projects, query]);

  const current = value ? projects.find((project) => project.id === value) : undefined;

  return (
    <PropertyPicker
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
        if (!next) setQuery("");
      }}
      searchable={projects.length > 5}
      searchPlaceholder={t(($) => $.filters.search_placeholder)}
      onSearchChange={setQuery}
      width="w-56"
      align={align}
      triggerRender={
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel ?? t(($) => $.quick.project)}
          onClick={(event) => event.stopPropagation()}
          className={cn(TODO_PILL_CLASS, current && "text-foreground", className)}
        />
      }
      trigger={
        <>
          <FolderKanban aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">{current ? current.title : resolvedEmptyLabel}</span>
        </>
      }
    >
      <PickerItem
        emptyValue
        selected={!value}
        onClick={() => {
          onChange(null);
          setOpen(false);
        }}
      >
        <span className="text-muted-foreground">{resolvedEmptyLabel}</span>
      </PickerItem>
      {filtered.map((project) => (
        <PickerItem
          key={project.id}
          selected={project.id === value}
          onClick={() => {
            onChange(project.id);
            setOpen(false);
          }}
        >
          <FolderKanban aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{project.title}</span>
        </PickerItem>
      ))}
    </PropertyPicker>
  );
}

const EMPTY_ISSUES: Issue[] = [];

/**
 * Inline searchable Issue link picker for linking, replacing, or unlinking
 * an issue directly on an expanded todo row or composer.
 */
export function TodoIssuePicker({
  wsId,
  value,
  onChange,
  disabled,
  align = "start",
  className,
}: {
  wsId: string;
  value: LinkedIssueRef | null;
  onChange: (next: LinkedIssueRef | null) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  className?: string;
}) {
  const { t } = useT("todos");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    if (query === "") {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(query), 140);
    return () => clearTimeout(timer);
  }, [open, query]);

  const { data: issues = EMPTY_ISSUES, isFetching } = useQuery({
    queryKey: ["todos", "picker-issues", wsId, debouncedQuery],
    queryFn: async ({ signal }) => {
      const q = debouncedQuery.trim();
      if (!q) {
        const res = await api.listIssues({ limit: 8 });
        return res.issues;
      }
      const res = await api.searchIssues({ q, limit: 8, include_closed: true, signal });
      return res.issues;
    },
    enabled: open && !!wsId,
    staleTime: 15_000,
  });

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!disabled) setOpen(next);
        if (!next) setQuery("");
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            aria-label={t(($) => $.edit.link_issue)}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              TODO_PILL_CLASS,
              value && "border-brand/30 bg-brand/5 text-brand",
              className,
            )}
          >
            <ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">
              {value ? (value.identifier || value.title) : t(($) => $.edit.link_issue)}
            </span>
          </button>
        }
      />
      <PopoverContent
        align={align}
        className="w-72 p-0"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="relative border-b border-border/70 p-2">
          <Search aria-hidden className="pointer-events-none absolute left-4 top-4 size-3.5 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t(($) => $.edit.link_issue_placeholder)}
            aria-label={t(($) => $.edit.link_issue_placeholder)}
            autoFocus
            className="h-7 pl-6 text-caption"
          />
        </div>
        <div className="max-h-60 overflow-y-auto p-1">
          {value ? (
            <button
              type="button"
              onClick={() => {
                onChange(null);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X aria-hidden className="size-3.5 shrink-0" />
              <span>{t(($) => $.edit.unlink_issue)}</span>
            </button>
          ) : null}
          {issues.map((issue) => {
            const selected = value?.id === issue.id;
            return (
              <button
                key={issue.id}
                type="button"
                onClick={() => {
                  onChange({ id: issue.id, identifier: issue.identifier, title: issue.title });
                  setOpen(false);
                }}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                  selected && "bg-accent/70 font-medium",
                )}
              >
                <CircleDot aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="shrink-0 font-mono text-muted-foreground">{issue.identifier}</span>
                <span className="min-w-0 flex-1 truncate text-foreground">{issue.title}</span>
                {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
              </button>
            );
          })}
          {issues.length === 0 ? (
            <div className="px-2 py-3 text-center text-caption text-muted-foreground">
              {isFetching ? "..." : t(($) => $.quick.mention_empty)}
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
