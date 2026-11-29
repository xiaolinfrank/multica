import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { defaultStorage } from "../platform/storage";
import type { TodoCreatorType, TodoGrouping, TodoStatus, TodoViewPreset } from "../types";

/**
 * Durable Todos page preferences: which quick-view tab, which filters, and how
 * the list is grouped. Kept per workspace so switching workspaces does not
 * carry one team's filter into another's list.
 *
 * The search box is deliberately NOT here: a query is a momentary question, and
 * restoring it would hide most of the list on the next visit.
 */
export interface TodoViewPreferences {
  preset: TodoViewPreset;
  status: TodoStatus | "all";
  /** Assignee user id, or null for anyone. */
  assignee: string | null;
  creator: TodoCreatorType | "all";
  /** Project id, or null for every project. */
  project: string | null;
  grouping: TodoGrouping;
}

export const DEFAULT_TODO_VIEW_PREFERENCES: TodoViewPreferences = {
  preset: "my",
  status: "open",
  assignee: null,
  creator: "all",
  project: null,
  grouping: "none",
};

const PRESETS: readonly string[] = ["my", "assigned_by_me", "from_agents", "all"];
const STATUSES: readonly string[] = ["open", "done", "cancelled", "all"];
const CREATORS: readonly string[] = ["all", "member", "agent"];
const GROUPINGS: readonly string[] = ["none", "assignee", "due_date"];

/**
 * Persisted state outlives the code that wrote it: an unknown value (or a
 * field missing from an entry written before it existed) falls back to the
 * default instead of reaching the query as `undefined`.
 */
export function sanitizeTodoViewPreferences(raw: unknown): TodoViewPreferences {
  const value = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = <T extends string>(candidate: unknown, allowed: readonly string[], fallback: T): T =>
    typeof candidate === "string" && allowed.includes(candidate) ? (candidate as T) : fallback;
  return {
    preset: pick<TodoViewPreset>(value.preset, PRESETS, DEFAULT_TODO_VIEW_PREFERENCES.preset),
    status: pick<TodoStatus | "all">(value.status, STATUSES, DEFAULT_TODO_VIEW_PREFERENCES.status),
    assignee: typeof value.assignee === "string" && value.assignee !== "" ? value.assignee : null,
    creator: pick<TodoCreatorType | "all">(value.creator, CREATORS, DEFAULT_TODO_VIEW_PREFERENCES.creator),
    project: typeof value.project === "string" && value.project !== "" ? value.project : null,
    grouping: pick<TodoGrouping>(value.grouping, GROUPINGS, DEFAULT_TODO_VIEW_PREFERENCES.grouping),
  };
}

interface TodoViewState {
  preferencesByWorkspace: Record<string, TodoViewPreferences>;
  setPreferences: (wsId: string, patch: Partial<TodoViewPreferences>) => void;
  resetPreferences: (wsId: string) => void;
}

export const useTodoViewStore = create<TodoViewState>()(
  persist(
    (set) => ({
      preferencesByWorkspace: {},
      setPreferences: (wsId, patch) =>
        set((state) => {
          const current = state.preferencesByWorkspace[wsId] ?? DEFAULT_TODO_VIEW_PREFERENCES;
          return {
            preferencesByWorkspace: {
              ...state.preferencesByWorkspace,
              [wsId]: sanitizeTodoViewPreferences({ ...current, ...patch }),
            },
          };
        }),
      resetPreferences: (wsId) =>
        set((state) => {
          if (!state.preferencesByWorkspace[wsId]) return state;
          const { [wsId]: _removed, ...preferencesByWorkspace } = state.preferencesByWorkspace;
          return { preferencesByWorkspace };
        }),
    }),
    {
      name: "multica-todo-view",
      version: 1,
      storage: createJSONStorage(() => defaultStorage),
      partialize: (state) => ({ preferencesByWorkspace: state.preferencesByWorkspace }),
      // Storage is written by older builds and can be hand-edited, so every
      // entry is rebuilt once on rehydrate rather than per render.
      merge: (persisted, current) => {
        const raw = (persisted as { preferencesByWorkspace?: unknown } | undefined)?.preferencesByWorkspace;
        const preferencesByWorkspace: Record<string, TodoViewPreferences> = {};
        if (raw && typeof raw === "object") {
          for (const [wsId, value] of Object.entries(raw as Record<string, unknown>)) {
            preferencesByWorkspace[wsId] = sanitizeTodoViewPreferences(value);
          }
        }
        return { ...current, preferencesByWorkspace };
      },
    },
  ),
);

/** The preferences for one workspace, with every field defaulted and validated. */
export function useTodoViewPreferences(wsId: string): TodoViewPreferences {
  return useTodoViewStore((state) => state.preferencesByWorkspace[wsId] ?? DEFAULT_TODO_VIEW_PREFERENCES);
}
