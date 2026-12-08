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
import type {
  CockpitNode,
  Issue,
  MemberWithUser,
  Module,
  Project,
  TodoPriority,
} from "@multica/core/types";
import {
  ArrowUpRight,
  Blocks,
  Calendar,
  CalendarDays,
  Check,
  ChevronRight,
  CircleDot,
  Clock,
  FolderKanban,
  Layers,
  ListTree,
  Search,
  Sun,
  User,
  X,
} from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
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
import {
  EMPTY_TODO_SCOPE,
  formatCockpitNodeLabel,
  formatLinkedScopeLabel,
  isCockpitNodeFinest,
  isScopeEmpty,
  scopeFromCockpitNode,
  scopeFromModule,
  scopeFromProject,
  type FlatCockpitNodeOption,
  type TodoScopeSelection,
} from "./todo-cockpit-tree";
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
 * assignee selection (for filters) and multi-assignee toggling (for creating
 * and editing todos).
 */
export function TodoAssigneePicker({
  members,
  selectedIds,
  currentUserId,
  multiple = false,
  minSelected = 0,
  onSelectSingle,
  onToggleId,
  onOpenChange,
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
  minSelected?: number;
  onSelectSingle?: (userId: string) => void;
  onToggleId?: (userId: string) => void;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  ariaLabel?: string;
  placeholderLabel?: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const handleOpenChange = (next: boolean) => {
    if (disabled && next) return;
    setOpen(next);
    if (!next) setQuery("");
    onOpenChange?.(next);
  };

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

  const selectedMembers = useMemo(
    () =>
      selectedIds
        .map((id) => members.find((member) => member.user_id === id))
        .filter((member): member is MemberWithUser => Boolean(member)),
    [members, selectedIds],
  );
  const primaryMember = selectedMembers[0];
  const selectedNamesTitle =
    selectedIds.length > 1
      ? selectedMembers.map((member) => member.name).join(", ") || undefined
      : undefined;

  return (
    <PropertyPicker
      open={open}
      onOpenChange={handleOpenChange}
      searchable
      searchPlaceholder={t(($) => $.filters.search_placeholder)}
      onSearchChange={setQuery}
      width="w-56"
      align={align}
      footer={
        multiple ? (
          <div className="flex items-center justify-between gap-2 px-1.5 py-0.5">
            <span className="text-micro tabular-nums text-muted-foreground">
              {t(($) => $.quick.picker_selected, { count: selectedIds.length })}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => handleOpenChange(false)}
            >
              {t(($) => $.quick.picker_done)}
            </Button>
          </div>
        ) : undefined
      }
      triggerRender={
        <button
          type="button"
          disabled={disabled}
          title={selectedNamesTitle}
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
        selectedIds.length > 1 ? (
          <>
            <span className="flex shrink-0 items-center -space-x-1.5">
              {selectedIds.slice(0, 3).map((id) => {
                const member = members.find((candidate) => candidate.user_id === id);
                return (
                  <span key={id} className="inline-flex rounded-full ring-2 ring-background">
                    <ActorAvatar
                      actorType="member"
                      actorId={id}
                      name={member?.name}
                      size="xs"
                      profileLink={false}
                    />
                  </span>
                );
              })}
            </span>
            <span className="truncate">
              {primaryMember
                ? `${primaryMember.name} +${selectedIds.length - 1}`
                : t(($) => $.quick.assignees_count, { count: selectedIds.length })}
            </span>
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
        const locked = multiple && minSelected > 0 && selected && selectedIds.length <= minSelected;
        return (
          <PickerItem
            key={member.user_id}
            selected={selected}
            disabled={locked}
            onClick={() => {
              if (locked) return;
              if (multiple && onToggleId) {
                onToggleId(member.user_id);
              } else if (onSelectSingle) {
                onSelectSingle(member.user_id);
                handleOpenChange(false);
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
                  onChange({
                    id: issue.id,
                    identifier: issue.identifier,
                    title: issue.title,
                    project_id: issue.project_id,
                    module_id: issue.module_id,
                    work_item_id: issue.work_item_id,
                  });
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

const EMPTY_MODULES: Module[] = [];
const EMPTY_FLAT_NODES: FlatCockpitNodeOption[] = [];

function matchesQuery(text: string, query: string): boolean {
  if (!query) return true;
  return text.toLowerCase().includes(query) || matchesPinyin(text, query);
}

export function TodoScopePicker({
  projects,
  modules = EMPTY_MODULES,
  cockpitNodes = EMPTY_FLAT_NODES,
  value,
  onChange,
  disabled,
  align = "start",
  ariaLabel,
  className,
}: {
  projects: Project[];
  modules?: Module[];
  cockpitNodes?: FlatCockpitNodeOption[];
  value: TodoScopeSelection;
  onChange: (next: TodoScopeSelection) => void;
  disabled?: boolean;
  align?: "start" | "center" | "end";
  ariaLabel?: string;
  className?: string;
}) {
  const { t } = useT("todos");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [expandedProjectIds, setExpandedProjectIds] = useState<Set<string>>(() => new Set());
  const [expandedModuleIds, setExpandedModuleIds] = useState<Set<string>>(() => new Set());
  const [expandedNodeIds, setExpandedNodeIds] = useState<Set<string>>(() => new Set());

  const projectById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const moduleById = useMemo(() => new Map(modules.map((mod) => [mod.id, mod])), [modules]);
  const nodeById = useMemo(
    () => new Map(cockpitNodes.map((node) => [node.id, node])),
    [cockpitNodes],
  );
  const childrenByParent = useMemo(() => {
    const map = new Map<string, FlatCockpitNodeOption[]>();
    for (const node of cockpitNodes) {
      if (!node.parentId) continue;
      const list = map.get(node.parentId) ?? [];
      list.push(node);
      map.set(node.parentId, list);
    }
    return map;
  }, [cockpitNodes]);
  const l1ByProject = useMemo(() => {
    const map = new Map<string, FlatCockpitNodeOption>();
    for (const node of cockpitNodes) {
      if (node.level === 1 && node.directProjectId && !node.directModuleId) {
        map.set(node.directProjectId, node);
      }
    }
    return map;
  }, [cockpitNodes]);
  const l2ByModule = useMemo(() => {
    const map = new Map<string, FlatCockpitNodeOption>();
    for (const node of cockpitNodes) {
      if (node.level === 2 && node.directModuleId) {
        map.set(node.directModuleId, node);
      }
    }
    return map;
  }, [cockpitNodes]);
  const modulesByProject = useMemo(() => {
    const map = new Map<string, Module[]>();
    for (const mod of modules) {
      const list = map.get(mod.project_id) ?? [];
      list.push(mod);
      map.set(mod.project_id, list);
    }
    return map;
  }, [modules]);
  const unboundRoots = useMemo(
    () =>
      cockpitNodes.filter(
        (node) =>
          !node.parentId && (!node.resolvedProjectId || !projectById.has(node.resolvedProjectId)),
      ),
    [cockpitNodes, projectById],
  );

  // Auto-expand the active path when opening so the current selection is immediately visible.
  useEffect(() => {
    if (!open) return;
    const activeProject = value.projectId ?? (
      value.cockpitNodeId ? (nodeById.get(value.cockpitNodeId)?.resolvedProjectId ?? null) : null
    );
    if (activeProject) {
      setExpandedProjectIds((prev) => (prev.has(activeProject) ? prev : new Set([...prev, activeProject])));
    }
    const activeModule = value.moduleId ?? (
      value.cockpitNodeId ? (nodeById.get(value.cockpitNodeId)?.resolvedModuleId ?? null) : null
    );
    if (activeModule) {
      setExpandedModuleIds((prev) => (prev.has(activeModule) ? prev : new Set([...prev, activeModule])));
    }
    let node = value.cockpitNodeId
      ? nodeById.get(value.cockpitNodeId)
      : value.workItemId
        ? nodeById.get(value.workItemId)
        : undefined;
    const path: string[] = [];
    while (node) {
      path.push(node.id);
      node = node.parentId ? nodeById.get(node.parentId) : undefined;
    }
    if (path.length > 0) {
      setExpandedNodeIds((prev) => new Set([...prev, ...path]));
    }
  }, [open, value.cockpitNodeId, value.moduleId, value.projectId, value.workItemId, nodeById]);

  const toggle = (setter: typeof setExpandedProjectIds, id: string) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectedProject = value.projectId ? projectById.get(value.projectId) : undefined;
  const selectedModule = value.moduleId ? moduleById.get(value.moduleId) : undefined;
  const selectedNode = value.cockpitNodeId ? nodeById.get(value.cockpitNodeId) : undefined;
  const selectedLevel = selectedNode?.level ?? value.cockpitNodeLevel ?? null;
  const projectTitle = selectedProject?.title ?? "";
  const moduleTitle = selectedModule?.title ?? value.moduleTitle ?? "";
  const workItemLabel = selectedNode?.isWorkItem
    ? formatCockpitNodeLabel(selectedNode.code, selectedNode.name)
    : formatCockpitNodeLabel(value.workItemCode, value.workItemName);
  const cockpitLabel = formatCockpitNodeLabel(
    selectedNode?.code ?? value.cockpitNodeCode,
    selectedNode?.name ?? value.cockpitNodeName,
  );
  const scopeIsEmpty = isScopeEmpty(value);
  const showCockpitLevel = isCockpitNodeFinest(value, selectedLevel);
  const cockpitCode = selectedNode?.code ?? value.cockpitNodeCode ?? "";

  const triggerText = showCockpitLevel
    ? cockpitLabel || t(($) => $.scope.trigger_empty)
    : value.workItemId
      ? workItemLabel || t(($) => $.scope.work_items)
      : value.moduleId
        ? formatLinkedScopeLabel(cockpitCode, moduleTitle) || t(($) => $.scope.modules)
        : value.projectId
          ? formatLinkedScopeLabel(cockpitCode, projectTitle) || t(($) => $.scope.projects)
          : t(($) => $.scope.trigger_empty);
  const fullTooltip = [
    projectTitle,
    moduleTitle,
    workItemLabel,
    showCockpitLevel ? cockpitLabel : "",
  ].filter(Boolean).join(" / ");

  const commit = (next: TodoScopeSelection) => {
    onChange(next);
    setOpen(false);
    setQuery("");
  };

  type ScopeCandidate =
    | { kind: "project"; key: string; project: Project; node?: FlatCockpitNodeOption }
    | { kind: "module"; key: string; module: Module; node?: FlatCockpitNodeOption; projectTitle?: string }
    | { kind: "cockpit"; key: string; node: FlatCockpitNodeOption };

  const candidates = useMemo<ScopeCandidate[]>(() => {
    const projectCandidates: ScopeCandidate[] = projects.map((project) => ({
      kind: "project",
      key: `project:${project.id}`,
      project,
      node: l1ByProject.get(project.id),
    }));
    const moduleCandidates: ScopeCandidate[] = modules.map((mod) => ({
      kind: "module",
      key: `module:${mod.id}`,
      module: mod,
      node: l2ByModule.get(mod.id),
      projectTitle: projectById.get(mod.project_id)?.title,
    }));
    const cockpitCandidates: ScopeCandidate[] = cockpitNodes
      .filter((node) => {
        if (node.level === 1 && node.directProjectId && !node.directModuleId) {
          return !projectById.has(node.directProjectId);
        }
        if (node.level === 2 && node.directModuleId) {
          return !moduleById.has(node.directModuleId);
        }
        return true;
      })
      .map((node) => ({ kind: "cockpit", key: `cockpit:${node.id}`, node }));
    return [...projectCandidates, ...moduleCandidates, ...cockpitCandidates];
  }, [cockpitNodes, l1ByProject, l2ByModule, moduleById, modules, projectById, projects]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return candidates;
    return candidates.filter((candidate) => {
      if (candidate.kind === "project") {
        return (
          matchesQuery(candidate.project.title, q) ||
          (candidate.node ? matchesQuery(candidate.node.code, q) || matchesQuery(candidate.node.name, q) : false)
        );
      }
      if (candidate.kind === "module") {
        return (
          matchesQuery(candidate.module.title, q) ||
          (candidate.projectTitle ? matchesQuery(candidate.projectTitle, q) : false) ||
          (candidate.node
            ? matchesQuery(candidate.node.code, q) ||
              matchesQuery(candidate.node.name, q) ||
              candidate.node.ancestors.some((ancestor) => matchesQuery(ancestor, q))
            : false)
        );
      }
      return (
        matchesQuery(candidate.node.code, q) ||
        matchesQuery(candidate.node.name, q) ||
        matchesQuery(formatCockpitNodeLabel(candidate.node.code, candidate.node.name), q) ||
        candidate.node.ancestors.some((ancestor) => matchesQuery(ancestor, q))
      );
    });
  }, [candidates, q]);

  const commitCandidate = (candidate: ScopeCandidate) => {
    if (candidate.kind === "project") {
      commit(scopeFromProject(candidate.project.id, cockpitNodes));
    } else if (candidate.kind === "module") {
      commit(scopeFromModule(candidate.module, cockpitNodes));
    } else {
      commit(scopeFromCockpitNode(candidate.node, modules, cockpitNodes));
    }
  };

  const renderCockpitBranch = (
    node: FlatCockpitNodeOption,
    options?: { skipModuleNodes?: boolean },
  ): ReactNode => {
    const rawChildren = childrenByParent.get(node.id) ?? EMPTY_FLAT_NODES;
    const children = options?.skipModuleNodes
      ? rawChildren.filter((child) => !child.directModuleId)
      : rawChildren;
    const expanded = expandedNodeIds.has(node.id);
    const selected = value.cockpitNodeId === node.id;
    const Icon = node.isWorkItem
      ? ListTree
      : node.level === 1
        ? FolderKanban
        : node.level === 2
          ? Blocks
          : Layers;
    return (
      <div key={node.id} className="flex flex-col">
        <div className="flex items-center gap-0.5">
          {children.length > 0 ? (
            <button
              type="button"
              aria-label={formatCockpitNodeLabel(node.code, node.name)}
              aria-expanded={expanded}
              onClick={() => toggle(setExpandedNodeIds, node.id)}
              className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronRight
                aria-hidden
                className={cn("size-3.5 transition-transform duration-150", expanded && "rotate-90")}
              />
            </button>
          ) : (
            <span className="size-6 shrink-0" />
          )}
          <button
            type="button"
            data-scope-node-option={node.id}
            onClick={() => commit(scopeFromCockpitNode(node, modules, cockpitNodes))}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-caption transition-colors hover:bg-accent",
              selected && "bg-accent/70 font-medium",
            )}
          >
            <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
              {t(($) => $.cockpit.level_tag, { level: node.level })}
            </span>
            <span className="shrink-0 font-mono text-micro text-muted-foreground">{node.code}</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{node.name}</span>
            {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
          </button>
        </div>
        {expanded && children.length > 0 ? (
          <div className="ml-4 flex flex-col gap-0.5 border-l border-border/60 pl-1.5">
            {children.map((child) => renderCockpitBranch(child))}
          </div>
        ) : null}
      </div>
    );
  };

  const hasSearchHits = filtered.length > 0;
  const allSearchGroups: Array<{ kind: ScopeCandidate["kind"]; label: string; items: ScopeCandidate[] }> = [
    { kind: "project", label: t(($) => $.scope.projects), items: filtered.filter((c) => c.kind === "project") },
    { kind: "module", label: t(($) => $.scope.modules), items: filtered.filter((c) => c.kind === "module") },
    {
      kind: "cockpit",
      label: t(($) => $.scope.cockpit),
      items: filtered.filter((c) => c.kind === "cockpit"),
    },
  ];
  const searchGroups = allSearchGroups.filter((group) => group.items.length > 0);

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
            aria-label={ariaLabel ?? t(($) => $.scope.trigger_empty)}
            title={fullTooltip || undefined}
            onClick={(event) => event.stopPropagation()}
            className={cn(
              TODO_PILL_CLASS,
              !scopeIsEmpty && "text-foreground",
              showCockpitLevel && "border-brand/30 bg-brand/5 text-brand",
              className,
            )}
          >
            {showCockpitLevel ? (
              <Layers aria-hidden className="size-3.5 shrink-0" />
            ) : value.workItemId ? (
              <ListTree aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : value.moduleId ? (
              <Blocks aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <FolderKanban aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            {showCockpitLevel && selectedLevel ? (
              <span className="shrink-0 rounded-xs bg-brand/10 px-1 font-mono text-micro text-brand">
                {t(($) => $.cockpit.level_tag, { level: selectedLevel })}
              </span>
            ) : null}
            <span className="truncate">{triggerText}</span>
          </button>
        }
      />
      <PopoverContent
        align={align}
        className="w-80 p-0"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="relative border-b border-border/70 p-2">
          <Search aria-hidden className="pointer-events-none absolute left-4 top-4 size-3.5 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t(($) => $.scope.search_placeholder)}
            aria-label={t(($) => $.scope.search_placeholder)}
            autoFocus
            className="h-7 pl-6 text-caption"
          />
        </div>

        <div className="max-h-72 overflow-y-auto p-1">
          {!scopeIsEmpty ? (
            <button
              type="button"
              onClick={() => commit({ ...EMPTY_TODO_SCOPE })}
              className="mb-1 flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X aria-hidden className="size-3.5 shrink-0" />
              <span>{t(($) => $.scope.clear)}</span>
            </button>
          ) : null}

          {q ? (
            hasSearchHits ? (
              <div className="flex flex-col gap-1">
                {searchGroups.map((group, groupIndex) => (
                  <div key={group.kind} className={cn(groupIndex > 0 && "border-t border-border/60 pt-1")}>
                    <div className="px-2 py-1 text-micro font-medium text-muted-foreground">
                      {group.label}
                    </div>
                    {group.items.map((candidate) => {
                      if (candidate.kind === "project") {
                        const active =
                          value.projectId === candidate.project.id &&
                          !value.moduleId &&
                          !value.workItemId &&
                          (!value.cockpitNodeId || value.cockpitNodeId === candidate.node?.id);
                        return (
                          <button
                            key={candidate.key}
                            type="button"
                            data-scope-project-option={candidate.project.id}
                            onClick={() => commitCandidate(candidate)}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                              active && "bg-accent/70 font-medium",
                            )}
                          >
                            <FolderKanban aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                            {candidate.node ? (
                              <>
                                <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
                                  {t(($) => $.cockpit.level_tag, { level: 1 })}
                                </span>
                                <span className="shrink-0 font-mono text-micro text-muted-foreground">
                                  {candidate.node.code}
                                </span>
                              </>
                            ) : null}
                            <span className="min-w-0 flex-1 truncate text-foreground">
                              {candidate.project.title}
                            </span>
                            {active ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                          </button>
                        );
                      }
                      if (candidate.kind === "module") {
                        const active =
                          value.moduleId === candidate.module.id &&
                          !value.workItemId &&
                          (!value.cockpitNodeId || value.cockpitNodeId === candidate.node?.id);
                        return (
                          <button
                            key={candidate.key}
                            type="button"
                            data-scope-module-option={candidate.module.id}
                            onClick={() => commitCandidate(candidate)}
                            className={cn(
                              "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                              active && "bg-accent/70 font-medium",
                            )}
                          >
                            <Blocks aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                            {candidate.node ? (
                              <>
                                <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
                                  {t(($) => $.cockpit.level_tag, { level: 2 })}
                                </span>
                                <span className="shrink-0 font-mono text-micro text-muted-foreground">
                                  {candidate.node.code}
                                </span>
                              </>
                            ) : null}
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate text-foreground">{candidate.module.title}</span>
                              {candidate.projectTitle ? (
                                <span className="truncate text-micro text-muted-foreground">
                                  {candidate.projectTitle}
                                </span>
                              ) : null}
                            </span>
                            {active ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                          </button>
                        );
                      }
                      const node = candidate.node;
                      const active = value.cockpitNodeId === node.id;
                      const breadcrumb = node.ancestors.join(" / ");
                      const Icon = node.isWorkItem
                        ? ListTree
                        : node.level === 1
                          ? FolderKanban
                          : node.level === 2
                            ? Blocks
                            : Layers;
                      return (
                        <button
                          key={candidate.key}
                          type="button"
                          data-scope-node-option={node.id}
                          onClick={() => commitCandidate(candidate)}
                          className={cn(
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                            active && "bg-accent/70 font-medium",
                          )}
                        >
                          <Icon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
                            {t(($) => $.cockpit.level_tag, { level: node.level })}
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate text-foreground">
                              {formatCockpitNodeLabel(node.code, node.name)}
                            </span>
                            {breadcrumb ? (
                              <span className="truncate text-micro text-muted-foreground">{breadcrumb}</span>
                            ) : null}
                          </span>
                          {active ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            ) : (
              <div className="px-2 py-4 text-center text-caption text-muted-foreground">
                {t(($) => $.scope.empty)}
              </div>
            )
          ) : (
            <div className="flex flex-col gap-0.5">
              {projects.map((project) => {
                const projectModules = modulesByProject.get(project.id) ?? EMPTY_MODULES;
                const l1 = l1ByProject.get(project.id);
                const l1Children = l1 ? (childrenByParent.get(l1.id) ?? EMPTY_FLAT_NODES) : EMPTY_FLAT_NODES;
                const legacyChildren = l1Children.filter((child) => !child.directModuleId);
                const expandable = projectModules.length > 0 || legacyChildren.length > 0;
                const expanded = expandedProjectIds.has(project.id);
                const selected =
                  value.projectId === project.id &&
                  !value.moduleId &&
                  !value.workItemId &&
                  (!value.cockpitNodeId || value.cockpitNodeId === l1?.id);
                return (
                  <div key={project.id} className="flex flex-col">
                    <div className="flex items-center gap-0.5">
                      {expandable ? (
                        <button
                          type="button"
                          aria-label={project.title}
                          aria-expanded={expanded}
                          onClick={() => toggle(setExpandedProjectIds, project.id)}
                          className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          <ChevronRight
                            aria-hidden
                            className={cn("size-3.5 transition-transform duration-150", expanded && "rotate-90")}
                          />
                        </button>
                      ) : (
                        <span className="size-6 shrink-0" />
                      )}
                      <button
                        type="button"
                        data-scope-project-option={project.id}
                        onClick={() => commit(scopeFromProject(project.id, cockpitNodes))}
                        className={cn(
                          "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                          selected && "bg-accent/70 font-medium",
                        )}
                      >
                        <FolderKanban aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                        {l1 ? (
                          <>
                            <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
                              {t(($) => $.cockpit.level_tag, { level: 1 })}
                            </span>
                            <span className="shrink-0 font-mono text-micro text-muted-foreground">{l1.code}</span>
                          </>
                        ) : null}
                        <span className="min-w-0 flex-1 truncate text-foreground">{project.title}</span>
                        {selected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                      </button>
                    </div>

                    {expanded ? (
                      <div className="ml-4 flex flex-col gap-0.5 border-l border-border/60 pl-1.5">
                        {projectModules.map((mod) => {
                          const l2 = l2ByModule.get(mod.id);
                          const l2Children = l2 ? (childrenByParent.get(l2.id) ?? EMPTY_FLAT_NODES) : EMPTY_FLAT_NODES;
                          const modExpanded = expandedModuleIds.has(mod.id);
                          const modSelected =
                            value.moduleId === mod.id &&
                            !value.workItemId &&
                            (!value.cockpitNodeId || value.cockpitNodeId === l2?.id);
                          return (
                            <div key={mod.id} className="flex flex-col">
                              <div className="flex items-center gap-0.5">
                                {l2Children.length > 0 ? (
                                  <button
                                    type="button"
                                    aria-label={mod.title}
                                    aria-expanded={modExpanded}
                                    onClick={() => toggle(setExpandedModuleIds, mod.id)}
                                    className="flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
                                  >
                                    <ChevronRight
                                      aria-hidden
                                      className={cn("size-3.5 transition-transform duration-150", modExpanded && "rotate-90")}
                                    />
                                  </button>
                                ) : (
                                  <span className="size-6 shrink-0" />
                                )}
                                <button
                                  type="button"
                                  data-scope-module-option={mod.id}
                                  onClick={() => commit(scopeFromModule(mod, cockpitNodes))}
                                  className={cn(
                                    "flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-caption transition-colors hover:bg-accent",
                                    modSelected && "bg-accent/70 font-medium",
                                  )}
                                >
                                  <Blocks aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                                  {l2 ? (
                                    <>
                                      <span className="shrink-0 rounded-xs bg-muted px-1 font-mono text-micro text-muted-foreground">
                                        {t(($) => $.cockpit.level_tag, { level: 2 })}
                                      </span>
                                      <span className="shrink-0 font-mono text-micro text-muted-foreground">{l2.code}</span>
                                    </>
                                  ) : null}
                                  <span className="min-w-0 flex-1 truncate text-foreground">{mod.title}</span>
                                  {modSelected ? <Check aria-hidden className="size-3.5 shrink-0 text-brand" /> : null}
                                </button>
                              </div>

                              {modExpanded ? (
                                <div className="ml-4 flex flex-col gap-0.5 border-l border-border/60 pl-1.5">
                                  {l2Children.map((child) => renderCockpitBranch(child))}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                        {legacyChildren.map((child) => renderCockpitBranch(child))}
                      </div>
                    ) : null}
                  </div>
                );
              })}

              {unboundRoots.length > 0 ? (
                <div className={cn(projects.length > 0 && "mt-1 border-t border-border/60 pt-1")}>
                  <div className="px-2 py-1 text-micro font-medium text-muted-foreground">
                    {t(($) => $.scope.cockpit)}
                  </div>
                  {unboundRoots.map((root) => renderCockpitBranch(root))}
                </div>
              ) : null}

              {projects.length === 0 && unboundRoots.length === 0 ? (
                <div className="px-2 py-4 text-center text-caption text-muted-foreground">
                  {t(($) => $.scope.empty)}
                </div>
              ) : null}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export type { CockpitNode };
