"use client";

import { useMemo, useState } from "react";
import { AlertCircle, Brain, ChevronRight } from "@multica/ui/icons";
import { TruncatedTooltip } from "@multica/ui/components/common/truncated-tooltip";
import { cn } from "@multica/ui/lib/utils";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@multica/ui/components/ui/collapsible";
import type { TimelineItem } from "../task-transcript";
import { readCommandInput, traceToolArgSummary } from "../task-transcript/trace-event-presenter";
import { useT } from "../../i18n";

// One row per event in an agent run's process: a tool call, its result, a
// thinking block, or an error. Extracted from the chat message list so the
// issue page renders the identical process surface instead of growing a
// second, drifting one — the run is the same run, and a user who learned to
// read it in chat should not have to learn a different shape on an issue.
//
// Copy lives in the `common` namespace (`agent_process.*`) rather than
// `chat` for the same reason: two callers, one bundle.

export function getToolSummary(item: TimelineItem): string {
  return traceToolArgSummary(item.input);
}

// Localized labels for the shared presenter; see traceToolArgSummary.
export function useTraceSummaryLabels() {
  const { t } = useT("agents");
  return {
    morePaths: (path: string, extraCount: number) =>
      t(($) => $.transcript.patch_summary_more, { path, extra: extraCount }),
  };
}

export function ProcessItemRow({ item }: { item: TimelineItem }) {
  switch (item.type) {
    case "tool_use":
      return <ToolCallRow item={item} />;
    case "tool_result":
      return <ToolResultRow item={item} />;
    case "thinking":
      return <ThinkingRow item={item} />;
    case "error":
      return <ErrorRow item={item} />;
    default:
      return null;
  }
}

function ToolCallRow({ item }: { item: TimelineItem }) {
  const [open, setOpen] = useState(false);
  const traceLabels = useTraceSummaryLabels();
  const summary = traceToolArgSummary(item.input, traceLabels);
  const hasInput = item.input && Object.keys(item.input).length > 0;
  const command = useMemo(() => readCommandInput(item.input), [item.input]);
  const tooltip = [item.tool, summary].filter(Boolean).join(" · ");

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <TruncatedTooltip content={tooltip}>
        <CollapsibleTrigger className="flex w-full items-center gap-1.5 rounded-xs px-1 -mx-1 py-0.5 text-caption hover:bg-accent/30 transition-colors">
          <ChevronRight
            className={cn(
              "h-3 w-3 shrink-0 text-muted-foreground transition-transform duration-150 ease-ui-out motion-reduce:transition-none",
              open && "rotate-90",
              !hasInput && "invisible",
            )}
          />
          <span className="max-w-[60%] shrink-0 truncate font-medium text-foreground">{item.tool}</span>
          {summary && <span className="truncate text-muted-foreground">{summary}</span>}
        </CollapsibleTrigger>
      </TruncatedTooltip>
      {hasInput && (
        <CollapsibleContent>
          {command ? (
            <pre className="ml-[18px] mt-0.5 max-h-32 overflow-auto rounded-xs bg-muted/50 p-2 text-caption text-muted-foreground whitespace-pre-wrap wrap-anywhere">
              <div className="text-foreground">{command.command}</div>
              {command.params && <div className="mt-1.5">{command.params}</div>}
            </pre>
          ) : (
            <pre className="ml-[18px] mt-0.5 max-h-32 overflow-auto rounded-xs bg-muted/50 p-2 text-caption text-muted-foreground whitespace-pre-wrap break-all">
              {JSON.stringify(item.input, null, 2)}
            </pre>
          )}
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}

function ToolResultRow({ item }: { item: TimelineItem }) {
  const { t } = useT("common");
  const [open, setOpen] = useState(false);
  const output = item.output ?? "";
  if (!output) return null;

  const preview = output.length > 120 ? output.slice(0, 120) + "..." : output;
  const labelPrefix = item.tool
    ? t(($) => $.agent_process.tool_result_named, { tool: item.tool })
    : t(($) => $.agent_process.tool_result_unnamed);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-start gap-1.5 rounded-sm px-1 -mx-1 py-0.5 text-caption hover:bg-accent/30 transition-colors">
        <ChevronRight
          className={cn("h-3 w-3 shrink-0 text-muted-foreground transition-transform mt-0.5", open && "rotate-90")}
        />
        <span className="text-muted-foreground truncate">
          {labelPrefix}{preview}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="ml-[18px] mt-0.5 max-h-40 overflow-auto rounded-sm bg-muted/50 p-2 text-caption text-muted-foreground whitespace-pre-wrap break-all">
          {output.length > 4000 ? output.slice(0, 4000) + "\n... (truncated)" : output}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ThinkingRow({ item }: { item: TimelineItem }) {
  const [open, setOpen] = useState(false);
  const text = item.content ?? "";
  if (!text) return null;

  const preview = text.length > 150 ? text.slice(0, 150) + "..." : text;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="flex w-full items-start gap-1.5 rounded-sm px-1 -mx-1 py-0.5 text-caption hover:bg-accent/30 transition-colors">
        <Brain className="h-3 w-3 shrink-0 text-faint-foreground mt-0.5" />
        <span className="text-muted-foreground italic truncate">{preview}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="ml-[18px] mt-0.5 max-h-40 overflow-auto rounded-sm bg-muted/30 p-2 text-caption text-muted-foreground whitespace-pre-wrap break-words">
          {text}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ErrorRow({ item }: { item: TimelineItem }) {
  return (
    <div className="flex items-start gap-1.5 px-1 -mx-1 py-0.5 text-caption">
      <AlertCircle className="h-3 w-3 shrink-0 text-destructive mt-0.5" />
      <span className="text-destructive">{item.content}</span>
    </div>
  );
}
