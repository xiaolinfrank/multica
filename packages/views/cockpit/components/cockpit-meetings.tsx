"use client";

import { useEffect, useMemo, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  addDays, cockpitMeetingRegisterOptions, cockpitMonthGrid, cockpitScopeViewKey, cockpitWeekDays,
  EMPTY_COCKPIT_MEETING_CONTEXT, emptyCockpitMeetingFilter, formatDay, isCockpitMeetingFilterActive,
  monthKey, parseDay, shiftMonthKey, cockpitSurfacePath, useCockpitScopeViewStore, type CockpitMeetingFilter, type CockpitScope,
} from "@multica/core/cockpit";
import type { CockpitMeetingRegisterQuery } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Spinner } from "@multica/ui/components/ui/spinner";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@multica/ui/components/ui/select";
import { cn } from "@multica/ui/lib/utils";
import { CalendarDays, ChevronLeft, ChevronRight, Plus, ScanSearch } from "lucide-react";
import { AppLink, useNavigation } from "../../navigation";
import { useLocale, useT } from "../../i18n";
import { useWorkspaceNasEnabled } from "@multica/core/workspace";
import { SegmentedToggle } from "../../common/segmented-toggle";
import { useCockpitScrollMemory } from "./use-cockpit-scroll-memory";
import { CockpitMeetingCards } from "./cockpit-meeting-cards";
import { CockpitMeetingFilterBar, CockpitMeetingFilterChips } from "./cockpit-meeting-filter";
import { CockpitMeetingTimeline } from "./cockpit-meeting-timeline";
import { CockpitFlowPaging, useCockpitSearch } from "./cockpit-task-flow";

export type CockpitMeetingsView = "list" | "month" | "week" | "agenda" | "timeline";
const VIEWS: CockpitMeetingsView[] = ["list", "month", "week", "agenda", "timeline"];

export interface CockpitMeetingsProps {
  wsId: string;
  scope: CockpitScope;
  today: string;
  selectedId: string | null;
  onSelect: (meetingId: string) => void;
  onCreate: () => void;
  onScan: () => void;
  readOnly?: boolean;
  templatesAvailable?: boolean;
  dispositionAvailable?: boolean;
  toolbarActions?: React.ReactNode;
}

/** Server-filtered metadata pages. Calendar counts cover the window, never just the first metadata page. */
export function CockpitMeetings({ wsId, scope, today, selectedId, onSelect, onCreate, onScan, readOnly, dispositionAvailable = false, toolbarActions }: CockpitMeetingsProps) {
  const { t } = useT("cockpit");
  const locale = useLocale();
  const nasEnabled = useWorkspaceNasEnabled();
  const navigation = useNavigation();
  const relatedNodeIds = [...new Set((navigation.searchParams.get("meeting_nodes") || "").split(",").filter(Boolean))];
  const relatedNodeId = navigation.searchParams.get("meeting_node") || "";
  const routeFrom = navigation.searchParams.get("from") || "";
  const routeTo = navigation.searchParams.get("to") || "";
  const archiveParam = navigation.searchParams.get("meeting_archive");
  const routeArchive = archiveParam === "active" || archiveParam === "archived" || archiveParam === "all" ? archiveParam : null;
  const key = JSON.stringify([cockpitScopeViewKey(wsId, scope), relatedNodeId, relatedNodeIds]);
  const initial = useMemo<typeof EMPTY_COCKPIT_MEETING_CONTEXT>(() => ({ ...EMPTY_COCKPIT_MEETING_CONTEXT, archive: routeArchive ?? "active", from: routeFrom, to: routeTo }), [routeFrom, routeTo, routeArchive]);
  const state = useCockpitScopeViewStore((store) => store.meetings[key] ?? initial);
  const update = (patch: Parameters<ReturnType<typeof useCockpitScopeViewStore.getState>["updateMeeting"]>[1]) => useCockpitScopeViewStore.getState().updateMeeting(key, patch);
  useEffect(() => {
    const current = useCockpitScopeViewStore.getState().meetings[key];
    if ((routeFrom || routeTo) && (current?.from !== routeFrom || current?.to !== routeTo)) useCockpitScopeViewStore.getState().updateMeeting(key, { from: routeFrom, to: routeTo, selectedDay: null });
  }, [key, routeFrom, routeTo]);
  useEffect(() => { const current = useCockpitScopeViewStore.getState().meetings[key]; if (routeArchive && current?.archive !== routeArchive) useCockpitScopeViewStore.getState().updateMeeting(key, { archive: routeArchive }); }, [key, routeArchive]);
  const changeArchive = (archive: "active" | "archived" | "all") => { update({ archive }); const params = new URLSearchParams(navigation.searchParams); params.set("meeting_archive", archive); navigation.replace(`${navigation.pathname}?${params}`); };
  const filter: CockpitMeetingFilter = useMemo(() => ({ query: state.query, from: state.from, to: state.to, tracks: state.tracks,
    kinds: state.kinds, statuses: state.statuses, parties: state.parties,
    // Folder and detection filters describe NAS-backed meetings; a workspace
    // without NAS cannot have either, so a stale saved filter is dropped here
    // rather than silently returning nothing.
    only: nasEnabled ? state.only : state.only.filter((flag) => flag !== "folder" && flag !== "detected") }), [state, nasEnabled]);
  const changeFilter = (next: CockpitMeetingFilter) => {
    update({ ...next, selectedDay: null });
    if (next.from !== filter.from || next.to !== filter.to) {
      const params = new URLSearchParams(navigation.searchParams);
      if (next.from) params.set("from", next.from); else params.delete("from");
      if (next.to) params.set("to", next.to); else params.delete("to");
      navigation.replace(`${navigation.pathname}${params.size ? `?${params}` : ""}`);
    }
  };
  const q = useCockpitSearch(state.query);
  const searching = q !== state.query.trim();
  const view = state.view;
  const anchor = state.anchorDay ?? today;
  const calendar = view === "month" || view === "week";
  const month = monthKey(parseDay(anchor) ?? new Date(`${today}T00:00:00Z`));
  const days = useMemo(() => view === "month" ? cockpitMonthGrid(month) : cockpitWeekDays(anchor), [view, month, anchor]);
  const selectedDay = calendar && state.selectedDay && days.includes(state.selectedDay) && (!filter.from || state.selectedDay >= filter.from) && (!filter.to || state.selectedDay <= filter.to) ? state.selectedDay : null;
  const windowFrom = calendar ? days[0] ?? "" : "";
  const windowTo = calendar ? days.at(-1) ?? "" : "";
  const from = windowFrom && filter.from ? (windowFrom > filter.from ? windowFrom : filter.from) : windowFrom || filter.from;
  const to = windowTo && filter.to ? (windowTo < filter.to ? windowTo : filter.to) : windowTo || filter.to;
  const disjointDates = Boolean(from && to && from > to);
  const query: CockpitMeetingRegisterQuery = { archive: state.archive, node_id: relatedNodeId || undefined, node_ids: relatedNodeIds.length ? relatedNodeIds : undefined, q: q || undefined, date_from: from || undefined, date_to: to || undefined,
    tracks: filter.tracks, kinds: filter.kinds, statuses: filter.statuses, parties: filter.parties, only: filter.only,
    page_size: calendar ? 1 : 25 };
  const signature = JSON.stringify([scope, query]);
  const cursors = state.cursorKey === signature ? state.cursors : [""];
  const register = useQuery({ ...cockpitMeetingRegisterOptions(wsId, scope, { ...query, cursor: calendar ? undefined : cursors.at(-1) || undefined }), enabled: Boolean(wsId && !searching && !disjointDates) });
  const day = useQuery({ ...cockpitMeetingRegisterOptions(wsId, scope, { ...query, date_from: selectedDay ?? undefined, date_to: selectedDay ?? undefined,
    page_size: 25, cursor: cursors.at(-1) || undefined }), enabled: Boolean(wsId && calendar && selectedDay && !searching && !disjointDates) });
  const pageQuery = calendar ? day : register;
  const page = pageQuery.data;
  const listRef = useRef<HTMLDivElement>(null);
  useCockpitScrollMemory(listRef, JSON.stringify(["meeting-list", key, view, cursors.at(-1) ?? ""]), Boolean(page), JSON.stringify([filter, selectedDay]));
  const data = register.data;
  const dayCounts = new Map(data?.day_counts.map((entry) => [entry.date, entry.total]) ?? []);
  const viewLabels: Record<CockpitMeetingsView, string> = { list: t(($) => $.meetings.view_list), month: t(($) => $.meetings.view_month), week: t(($) => $.meetings.view_week), agenda: t(($) => $.meetings.view_agenda), timeline: t(($) => $.meetings.view_timeline) };
  const dayName = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const monthName = new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", timeZone: "UTC" });
  const period = view === "month" ? monthName.format(new Date(`${month}-01T00:00:00Z`)) : `${days[0]} – ${days.at(-1)}`;
  const shift = (direction: -1 | 1) => {
    const date = parseDay(anchor);
    if (view === "month") update({ anchorDay: `${shiftMonthKey(month, direction)}-01`, selectedDay: null });
    else if (date) update({ anchorDay: formatDay(addDays(date, direction * 7)), selectedDay: null });
  };
  const reset = () => changeFilter(emptyCockpitMeetingFilter());
  const previous = () => { if (cursors.length > 1) update({ cursorKey: signature, cursors: cursors.slice(0, -1) }); };
  const pager = page ? <CockpitFlowPaging page={cursors.length} shown={page.items.length} total={page.total} hasNext={Boolean(page.next_cursor)} busy={pageQuery.isFetching || searching}
    onPrevious={previous} onNext={() => { if (page.next_cursor) update({ cursorKey: signature, cursors: [...cursors, page.next_cursor] }); }} />
    : cursors.length > 1 ? <Button type="button" variant="outline" size="sm" disabled={pageQuery.isFetching} onClick={previous}>{t(($) => $.task_flow.previous)}</Button> : null;
  const error = (retry: () => void) => <div role="alert" className="space-y-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-caption">
    <p>{t(($) => $.errors.load_failed)}</p><Button type="button" variant="outline" size="sm" onClick={retry}>{t(($) => $.binding.retry)}</Button></div>;
  const loading = <div role="status" className="flex items-center gap-2 p-5 text-caption text-muted-foreground"><Spinner />{t(($) => $.work_overview.loading)}</div>;
  const empty = <div className="space-y-3 rounded-xl border border-dashed border-border p-6 text-caption text-muted-foreground">
    <p>{state.archive === "archived" ? t(($) => $.meeting_disposition.empty_archived) : isCockpitMeetingFilterActive(filter) || selectedDay ? t(($) => $.meetings.no_results) : t(($) => $.meetings.empty)}</p>
    {state.archive === "archived" ? <Button type="button" variant="outline" size="sm" onClick={() => changeArchive("active")}>{t(($) => $.meeting_disposition.filter_active)}</Button> : isCockpitMeetingFilterActive(filter) ? <Button type="button" variant="outline" size="sm" onClick={reset}>{t(($) => $.meetings.filter_clear)}</Button>
      : !readOnly && <Button type="button" variant="outline" size="sm" onClick={onCreate}><Plus className="size-3.5" />{t(($) => $.meeting.new)}</Button>}
  </div>;

  return <section aria-label={t(($) => $.shell.meetings)} className="cockpit-meeting-workspace flex min-h-0 min-w-0 flex-1 flex-col">
    <div className="cockpit-filter-strip flex flex-wrap items-center gap-3 px-4 py-3">
      <div role="group" aria-label={t(($) => $.meetings.view)} className="min-w-0 max-w-full overflow-x-auto">
        <SegmentedToggle value={view} options={VIEWS.map((value) => [value, viewLabels[value]] as const)} onChange={(value) => update({ view: value })}
          buttonClassName="min-h-8 whitespace-nowrap rounded-md px-3 py-1.5 text-caption focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      </div>
      {dispositionAvailable && <Select value={state.archive} items={(["active", "archived", "all"] as const).map((value) => ({ value, label: t(($) => $.meeting_disposition[`filter_${value}`]) }))} onValueChange={(archive) => { if (archive === "active" || archive === "archived" || archive === "all") changeArchive(archive); }}><SelectTrigger aria-label={t(($) => $.meeting_disposition.archive_filter)}><SelectValue /></SelectTrigger><SelectContent>{(["active", "archived", "all"] as const).map((value) => <SelectItem key={value} value={value}>{t(($) => $.meeting_disposition[`filter_${value}`])}</SelectItem>)}</SelectContent></Select>}
      <CockpitMeetingFilterBar filter={filter} onChange={changeFilter} meetings={page?.items ?? data?.items ?? []} today={today} nasEnabled={nasEnabled} />
      {(toolbarActions || !readOnly) && <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
        {toolbarActions}
        {!readOnly && <>{nasEnabled && <Button type="button" variant="outline" size="sm" onClick={onScan}><ScanSearch className="size-3.5" />{t(($) => $.meetings.scan)}</Button>}
          <Button type="button" size="sm" onClick={onCreate}><Plus className="size-3.5" />{t(($) => $.meeting.new)}</Button></>}
      </div>}
    </div>
    {(relatedNodeId || relatedNodeIds.length > 0) && <div className="border-b border-border bg-muted/40 px-4 py-2 text-caption"><span>{t(($) => $.meeting_center.related_work_item)}</span> <AppLink href={cockpitSurfacePath(navigation.pathname, "meetings", scope)} className="text-primary hover:underline">{t(($) => $.meeting_center.back_to_register)}</AppLink></div>}
    {data && <CockpitMeetingFilterChips filter={filter} onChange={changeFilter} shown={calendar ? data.total : data.items.length} total={data.total} />}
    <div className="@container/meeting-register min-h-0 flex-1 overflow-y-auto p-4 lg:p-5">
      <div className={cn("mx-auto flex min-h-0 max-w-[1480px] flex-col gap-4", calendar ? "min-h-full" : "h-full")}>
        <div className="cockpit-agenda-heading flex flex-wrap items-center gap-3"><span className="cockpit-page-symbol" aria-hidden><CalendarDays className="size-6" /></span>
          <div className="mr-auto min-w-0"><h2 className="text-display-sm font-semibold tracking-tight">{calendar ? period : t(($) => $.shell.meetings)}</h2>{data && <p className="mt-1 text-caption text-muted-foreground">{t(($) => $.meetings.count, { n: data.total })}</p>}</div>{calendar && <><Button type="button" variant="ghost" size="icon-sm" aria-label={t(($) => $.meetings.previous)} onClick={() => shift(-1)}><ChevronLeft /></Button>
          <Button type="button" variant="outline" size="sm" onClick={() => update({ anchorDay: today, selectedDay: today })}>{t(($) => $.meetings.today)}</Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t(($) => $.meetings.next)} onClick={() => shift(1)}><ChevronRight /></Button></>}</div>
        {disjointDates ? empty : register.isError && !data ? error(() => void register.refetch()) : register.isPending || searching ? loading : <>
          {register.isError && data && <div role="alert" className="rounded-lg bg-warning-subtle p-3 text-caption">{t(($) => $.work_overview.refresh_failed)}<Button type="button" variant="ghost" size="sm" onClick={() => void register.refetch()}>{t(($) => $.binding.retry)}</Button></div>}
          <div className={cn("min-h-0 gap-4", calendar ? "grid items-start @min-[64rem]/meeting-register:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]" : "flex flex-1 flex-col")}>
          {calendar && <div className="cockpit-calendar min-w-0 overflow-x-auto"><div className="grid min-w-[560px] grid-cols-7 gap-px bg-border">
            {days.slice(0, 7).map((date) => <div key={`head-${date}`} className="bg-card py-2 text-center text-caption text-muted-foreground">{dayName.format(new Date(`${date}T00:00:00Z`))}</div>)}
            {days.map((date) => <Button key={date} type="button" variant="ghost" aria-label={t(($) => $.meeting_center.open_day, { date, count: dayCounts.get(date) ?? 0 })} aria-pressed={selectedDay === date}
              onClick={() => update({ selectedDay: date })} className={cn("cockpit-calendar-day h-auto min-h-20 min-w-0 flex-col items-start justify-start gap-2 rounded-none p-2 text-left", date === selectedDay ? "bg-accent ring-1 ring-inset ring-brand hover:bg-accent" : "bg-card hover:bg-muted", view === "month" && !date.startsWith(month) && "text-muted-foreground")}>
              <span className={cn("text-caption tabular-nums", date === today && "rounded-sm bg-brand px-1.5 text-brand-foreground")}>{date.slice(8)}</span>
              {(dayCounts.get(date) ?? 0) > 0 && <span className="max-w-full whitespace-normal break-words rounded-sm bg-brand/10 px-1.5 py-0.5 text-micro text-brand">{t(($) => $.meetings.count, { n: dayCounts.get(date) ?? 0 })}</span>}
            </Button>)}
          </div></div>}
          <div className={cn("flex min-h-0 min-w-0 flex-col gap-3", !calendar && "flex-1")}>
          {calendar && !selectedDay ? <p className="rounded-xl border border-dashed border-border bg-card p-4 text-caption text-muted-foreground">{t(($) => $.meeting_center.choose_day)}</p> : <>
            {selectedDay && <h3 className="text-title-sm font-medium">{selectedDay}</h3>}
            <div className="shrink-0">{pager}</div>
            {pageQuery.isError && !page ? error(() => void pageQuery.refetch()) : pageQuery.isPending ? loading : page && <>
              {pageQuery.isError && <p role="alert" className="text-caption text-destructive">{t(($) => $.work_overview.refresh_failed)}</p>}
              {page.items.length === 0 ? empty : view === "timeline" ? <><p className="text-caption text-muted-foreground">{t(($) => $.meeting_center.page_timeline)}</p><div className="min-h-[480px] flex-1"><CockpitMeetingTimeline meetings={page.items} today={today} selectedId={selectedId} onSelect={onSelect} /></div></>
                : <div ref={listRef} className={cn("cockpit-agenda-list min-h-0 overflow-y-auto overscroll-contain", calendar ? "max-h-[40rem]" : "flex-1")}><CockpitMeetingCards items={page.items} scope={scope} selectedId={selectedId} /></div>}
            </>}
          </>}
          </div>
          </div>
        </>}
      </div>
    </div>
  </section>;
}
