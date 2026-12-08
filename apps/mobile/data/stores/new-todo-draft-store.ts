import type { TodoPriority, TodoVisibility } from "@multica/core/types";
import { useLayoutEffect } from "react";
import { create } from "zustand";

interface NewTodoDraft {
  title: string;
  notes: string;
  priority: TodoPriority;
  dueDate: string | null;
  visibility: TodoVisibility;
  assigneeUserIds: string[];
  projectId: string | null;
  linkedIssueId: string | null;
}

interface NewTodoDraftState extends NewTodoDraft {
  setTitle: (title: string) => void;
  setNotes: (notes: string) => void;
  setLinkedIssueId: (linkedIssueId: string | null) => void;
  reset: () => void;
}

const INITIAL: NewTodoDraft = {
  title: "",
  notes: "",
  priority: "none",
  dueDate: null,
  visibility: "workspace",
  assigneeUserIds: [],
  projectId: null,
  linkedIssueId: null,
};

export const useNewTodoDraftStore = create<NewTodoDraftState>((set) => ({
  ...INITIAL,
  setTitle: (title) => set({ title }),
  setNotes: (notes) => set({ notes }),
  setLinkedIssueId: (linkedIssueId) => set({ linkedIssueId }),
  reset: () => set(INITIAL),
}));

let draftWorkspaceId: string | null = null;

export function useNewTodoDraftResetOnWorkspaceChange(wsId: string | null) {
  // The workspace layout can remount while the module-level draft survives.
  // Reset before screen effects seed a linked issue from the new route.
  useLayoutEffect(() => {
    if (!wsId || wsId === draftWorkspaceId) return;
    if (draftWorkspaceId) useNewTodoDraftStore.getState().reset();
    draftWorkspaceId = wsId;
  }, [wsId]);
}
