import { TodosPage } from "@multica/views/todos";

// The todos page is a shared view; web adds no platform-specific wiring.
export default function TodosRoute() {
  return <TodosPage />;
}
