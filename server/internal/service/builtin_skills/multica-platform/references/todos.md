# Team todos

A todo is a lightweight hand-off: one or more named people must do or decide
something, and the item stays open until every assignee marks their part done.
Use it when the loop is human — a reviewer needs material, colleagues must sign
off on a plan, or you need confirmation from the people who own the account.

Do not use a todo for work an agent should execute. That belongs in an issue
(assignment or an explicit `@agent` mention). When a todo turns out to be real
work, promote it.

- [Assignees and visibility](#assignees-and-visibility)
- [Reading](#reading)
- [Creating](#creating)
- [Updating](#updating)
- [Completing and reopening](#completing-and-reopening)
- [Promoting to an issue](#promoting-to-an-issue)
- [Agents: what you may and may not do](#agents-what-you-may-and-may-not-do)

## Assignees and visibility

A todo can be assigned to **1 to 50** non-guest human members of the workspace.
Guests cannot use todos at all, and a todo cannot be assigned to an agent, a
squad or a guest.

By default a todo is visible to every non-guest member, narrowed by private
projects: a todo attached to an issue, project, module, work item, or any
cockpit node under a private project is visible only to that project's members,
whatever the viewer's workspace role. Use `--private` for a personal reminder
visible only to you; a private todo requires a **single self-assignee**
(assigned solely to yourself — multi-assignee todos cannot be private), and it
never reaches the workspace event stream.

## Reading

    multica todo list --view my --output json
    multica todo list --view assigned_by_me --status open --output json
    multica todo list --view from_agents --output json
    multica todo list --view all --assignee <user-id> --q "quote" --output json
    multica todo get <todo-id> --output json
    multica todo summary --output json

`--view` values: `my` (todos where you are an assignee), `assigned_by_me` (you
created it with at least one assignee other than yourself), `from_agents` (an
agent assigned it to you), `all`. Filters also include `--status
open|done|cancelled|all`, `--creator me|<id>`, `--creator-type member|agent`,
`--priority`, `--visibility`, `--project`, `--module`, `--issue
<uuid-or-identifier>`, `--work-item <uuid-or-code>`, `--cockpit-node
<uuid-or-code>` and `--limit` (1–200). `--assignee` and `--creator` accept the
literal `me`.

Each todo response carries:

- `assignee_user_id` — the primary (first) assignee's user ID, kept in sync for
  backward compatibility;
- `assignee_user_ids` — ordered array of all assigned user IDs;
- `assignees` — ordered array of per-assignee sign-off objects, each with
  `user_id`, `completed_at`, `completed_by_type`, and `completed_by_id`.

On multi-assignee todos, filtering by `--view my` (or `--assignee`) with
`--status open` or `--status done` evaluates **that assignee's own** completion
state (`completed_at IS NULL` vs non-null), so once you check off your own part
the todo leaves your open list even while co-assignees remain pending. In table
output, open multi-assignee todos display progress in the `STATUS` column as
`open (<done>/<total>)` (for example `open (1/2)`).

The list response carries `todos`, `total`, `has_more` and `counts`; use the
counts (or `todo summary`) for badge numbers rather than listing every row. In
`counts` / `summary`, `my_open`, `my_overdue`, and `from_agents_open` count open
todos where **the caller's own** assignee entry is still incomplete;
`assigned_by_me_open` and `workspace_open` reflect overall open todos.

## Creating

    multica todo create --title "Confirm the CRO quote ceiling" --assignee <user-id>
    multica todo create --title "Sign off on study protocol" --assignee <user-1> --assignee <user-2>
    multica todo create --title "Review budget assumptions" --assignee <user-1>,<user-2> --priority high
    multica todo create --title "Review the deck" --assignee me --due 2026-12-01 --priority high
    multica todo create --title "Link the analysis" --issue BIO-1157 --assignee <user-id>
    multica todo create --title "Review protocol work item" --work-item 01.02.01 --assignee <user-id>
    multica todo create --title "Check phase 1 milestone" --cockpit-node 01.02 --assignee <user-id>
    multica todo create --title "Confirm clinical site list" --module "一期临床方案" --assignee <user-id>

Flags: `--title` (required), `--assignee` (repeatable or comma-separated, 1–50
non-guest human members; accepts `me`), `--notes`, `--due YYYY-MM-DD`,
`--priority none|low|medium|high|urgent`, `--issue`, `--comment`, `--project`,
`--module`, `--work-item` (L3 work item UUID or cockpit code), `--cockpit-node`
(any level L1/L2/L3/L4+ cockpit node UUID or code), `--source-type`, and
`--private`. A human who omits `--assignee` gets the todo themselves.
`--idempotency-key` makes a retry return the todo already created instead of a
duplicate; use it whenever a create may be retried. On the HTTP API, create and
update accept `assignee_user_ids` (array) as well as legacy `assignee_user_id`
(single string).

Creating a todo sends one `todo_assigned` inbox notification to each assignee
other than the creator. Creating one solely for yourself sends none.

### Linked ownership is bidirectional

A todo stores one linked ownership tuple: `project_id`, `module_id`,
`linked_work_item_id` (the L3 work item) and `linked_cockpit_node_id` (the
cockpit node). The platform side and the cockpit side stay in sync: setting any
one of `--project`, `--module`, `--work-item` or `--cockpit-node` fills the
others from the target's ancestry. An L3 work item also fills the project and
module; an L4+ node also fills its L3 ancestor; selecting an L1 project clears a
stale module/work-item link. Supplying conflicting targets is rejected.

Passing `--issue` without an explicit scope inherits the issue's complete
ownership (work item, else module, else project) and resolves the matching
cockpit node. An explicit `--project`/`--module`/`--work-item`/`--cockpit-node`
always wins over that inheritance. `todo update --issue` inherits the same way
only while the todo has no ownership yet; an already-owned todo keeps its scope.

`todo list --cockpit-node <L1 or any level>` also returns todos linked to that
node's descendants, so listing an L1 branch includes its L2/L3/L4 todos.

Clear flags cascade instead of leaving a half-linked row:

- `--clear-project` or `--clear-cockpit-node` clears the entire 4-field
  ownership tuple.
- `--clear-work-item` falls back `linked_cockpit_node_id` to the module's L2
  node, or the project's L1 node when there is no module.
- `--clear-module` also clears the work item and falls back
  `linked_cockpit_node_id` to the project's L1 node.

References: `--project` accepts a UUID or short prefix; `--module` accepts a
UUID, short prefix, or module title; `--work-item` and `--cockpit-node` accept a
UUID or cockpit code; `<todo-id>` accepts a full UUID or short prefix.

## Updating

    multica todo update <todo-id> --title "New title"
    multica todo update <todo-id> --assignee <user-1> --assignee <user-2> --due 2026-12-05
    multica todo update <todo-id> --assignee <user-1>,<user-2>
    multica todo update <todo-id> --clear-due
    multica todo update <todo-id> --cockpit-node 01.02
    multica todo update <todo-id> --visibility private

Partial updates: `--title`, `--notes`, `--priority`, `--assignee` (repeatable or
comma-separated; replaces the full assignee list, 1–50 non-guest human members),
`--due`, `--clear-due`, `--visibility`, `--project`, `--clear-project`,
`--module`, `--clear-module`, `--issue`, `--clear-issue`, `--work-item`,
`--clear-work-item`, `--cockpit-node`, `--clear-cockpit-node` and
`--expected-revision`.

When `--assignee` updates the list, existing assignees keep their completion
state, newly added assignees start incomplete and receive a `todo_assigned`
notice, and removed assignees are dropped. If the todo is non-cancelled, its
overall `status` stays synchronized with the resulting assignees (adding an
incomplete assignee to a `done` todo reopens it to `open`; removing the last
incomplete assignee marks it `done`). Setting `--visibility private` requires a
single self-assignee. `--expected-revision` turns a concurrent edit into a
conflict instead of overwriting it.

## Completing and reopening

    multica todo complete <todo-id>
    multica todo complete <todo-id> --assignee <user-id>
    multica todo complete <todo-id> --all
    multica todo reopen <todo-id>
    multica todo reopen <todo-id> --assignee <user-id>
    multica todo reopen <todo-id> --all

Multi-assignee todos use per-assignee sign-off completion (会签): each assignee
has their own `completed_at` timestamp, and for any non-cancelled todo,
`status == "done"` holds **if and only if** every assigned member has completed
their part (otherwise `status == "open"`).

- **Default (no flag)**: if the caller is an assignee, marks or reopens only the
  caller's own part. If the caller is the human creator or a workspace
  `owner`/`admin` who is not an assignee, marks or reopens all assignees.
- **`--assignee <me|user-id>`**: targets one specific assignee on the todo. A
  co-assignee may only target themselves (targeting another co-assignee returns
  403); the human creator and workspace `owner`/`admin` may target any assignee.
- **`--all`**: marks or reopens every assignee at once. Allowed for the human
  creator, workspace `owner`/`admin`, or the sole assignee on a single-assignee
  todo; rejected for a co-assignee on a multi-assignee todo (403). Cannot be
  combined with `--assignee`.

Any assignee, the human creator, and workspace owners/admins may complete or
reopen within these scope rules. Completing notifies the human creator once
(`todo_completed`) when the overall todo transitions to `done` (all assignees
complete), and does not notify an agent creator. Both commands are idempotent.

## Promoting to an issue

    multica todo promote <todo-id> --project <project-id> --assignee <user-id>
    multica todo promote <todo-id> --mark-done

Promotion creates a real issue with the todo's title and notes, links it back
on the todo, and returns both records. Passing `--mark-done` marks every
assignee completed along with the todo. Promotion is idempotent: promoting again
returns the issue already created. Add `--module`, `--work-item`, `--status`,
`--priority`, `--assignee` or `--assignee-agent` to shape the issue. Only
humans may promote, because the issue create is attributed to a person.
`--work-item` on promote accepts a cockpit code (e.g. `01.02.01`) as well as a
UUID, and fills the issue's module and project from that node. `<todo-id>`
accepts a full UUID or short prefix.

## Agents: what you may and may not do

You may create a todo for one or more humans, read the todos you can see, and
update a todo you created while it is still open. `todo create` requires at
least one `--assignee` (repeatable or comma-separated); private todos are
human-only.

You may NOT complete or reopen a human's todo (neither a single assignee's part
nor `--all`), and you may not promote one to an issue. Those answer 403 by
design: the people who were asked decide when their part is done. When a todo
you created is finished by its assignees, do not wake yourself up — check the
todo or the linked issue the next time you are working.
