import type { TodoPriority, TodoViewPreset } from "@multica/core/types";
import { create } from "zustand";

type TodoStatusFilter = "open" | "done" | "all";

interface TodosViewFilters {
  view: TodoViewPreset;
  statusFilter: TodoStatusFilter;
  priorityFilter: TodoPriority | null;
  searchQuery: string;
}

interface TodosViewState extends TodosViewFilters {
  setView: (view: TodoViewPreset) => void;
  setStatusFilter: (statusFilter: TodoStatusFilter) => void;
  setPriorityFilter: (priorityFilter: TodoPriority | null) => void;
  setSearchQuery: (searchQuery: string) => void;
  clearFilters: () => void;
}

const INITIAL: TodosViewFilters = {
  view: "my",
  statusFilter: "open",
  priorityFilter: null,
  searchQuery: "",
};

export const useTodosViewStore = create<TodosViewState>((set) => ({
  ...INITIAL,
  setView: (view) => set({ view }),
  setStatusFilter: (statusFilter) => set({ statusFilter }),
  setPriorityFilter: (priorityFilter) => set({ priorityFilter }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  clearFilters: () => set(INITIAL),
}));
