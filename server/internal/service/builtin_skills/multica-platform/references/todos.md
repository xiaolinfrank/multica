# Team todos

A todo is a lightweight hand-off: one named person must do or decide
something, and the item stays visible until they mark it done. Use it when the
loop is human — a reviewer needs material, a colleague must confirm a number,
or you need a decision from the person who owns the account.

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

The assignee is always a human member of the workspace. Guests cannot use
todos at all, and a todo cannot be assigned to an agent, a squad or a guest.

By default a todo is visible to every non-guest member, narrowed by private
projects: a todo attached to an issue, project, module, work item, or any
cockpit node under a private project is visible only to that project's members,
whatever the viewer's workspace role. Use `--private` for a personal reminder
visible only to you; a private todo can only be assigned to yourself, and it
never reaches the workspace event stream.

## Reading

    multica todo list --view my --output json
    multica todo list --view assigned_by_me --status open --output json
    multica todo list --view from_agents --output json
    multica todo list --view all --assignee <user-id> --q "quote" --output json
    multica todo get <todo-id> --output json
    multica todo summary --output json

`--view` values: `my` (assigned to you), `assigned_by_me` (you created for
someone else), `from_agents` (an agent assigned it to you), `all`. Filters
also include `--status open|done|cancelled|all`, `--creator me|<id>`,
`--creator-type member|agent`, `--priority`, `--visibility`, `--project`,
`--module`, `--issue <uuid-or-identifier>`, `--work-item <uuid-or-code>`,
`--cockpit-node <uuid-or-code>` and `--limit` (1–200). `--assignee` and
`--creator` accept the literal `me`.

The list response carries `todos`, `total`, `has_more` and `counts`; use the
counts for badge numbers rather than listing every row.

## Creating

    multica todo create --title "Confirm the CRO quote ceiling" --assignee <user-id>
    multica todo create --title "Review the deck" --assignee me --due 2026-12-01 --priority high
    multica todo create --title "Link the analysis" --issue BIO-1157 --assignee <user-id>
    multica todo create --title "Review protocol work item" --work-item 01.02.01 --assignee <user-id>
    multica todo create --title "Check phase 1 milestone" --cockpit-node 01.02 --assignee <user-id>
    multica todo create --title "Confirm clinical site list" --module "一期临床方案" --assignee <user-id>

Flags: `--title` (required), `--assignee`, `--notes`, `--due YYYY-MM-DD`,
`--priority none|low|medium|high|urgent`, `--issue`, `--comment`,
`--project`, `--module`, `--work-item` (L3 work item UUID or cockpit code),
`--cockpit-node` (any level L1/L2/L3/L4+ cockpit node UUID or code),
`--source-type`, and `--private`. A human who omits `--assignee`
gets the todo themselves. `--idempotency-key` makes a retry return the todo
already created instead of a duplicate; use it whenever a create may be
retried.

Creating a todo for someone else sends them one `todo_assigned` inbox
notification. Creating one for yourself sends none.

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
    multica todo update <todo-id> --assignee <user-id> --due 2026-12-05
    multica todo update <todo-id> --clear-due
    multica todo update <todo-id> --cockpit-node 01.02
    multica todo update <todo-id> --visibility private

Partial updates: `--title`, `--notes`, `--priority`, `--assignee`, `--due`,
`--clear-due`, `--visibility`, `--project`, `--clear-project`, `--module`,
`--clear-module`, `--issue`, `--clear-issue`, `--work-item`,
`--clear-work-item`, `--cockpit-node`, `--clear-cockpit-node` and
`--expected-revision`. Reassigning sends the new assignee a `todo_assigned`
notice. `--expected-revision` turns a concurrent edit into a conflict instead
of overwriting it.

## Completing and reopening

    multica todo complete <todo-id>
    multica todo reopen <todo-id>

The assignee, the human creator, and workspace owners/admins may complete or
reopen. Completing notifies the human creator once (and does not notify an
agent creator). Both commands are idempotent.

## Promoting to an issue

    multica todo promote <todo-id> --project <project-id> --assignee <user-id>
    multica todo promote <todo-id> --mark-done

Promotion creates a real issue with the todo's title and notes, links it back
on the todo, and returns both records. It is idempotent: promoting again
returns the issue already created. Add `--module`, `--work-item`, `--status`,
`--priority`, `--assignee` or `--assignee-agent` to shape the issue. Only
humans may promote, because the issue create is attributed to a person.
`--work-item` on promote accepts a cockpit code (e.g. `01.02.01`) as well as a
UUID, and fills the issue's module and project from that node. `<todo-id>`
accepts a full UUID or short prefix.

## Agents: what you may and may not do

You may create a todo for a human, read the todos you can see, and update a
todo you created while it is still open. `todo create` requires `--assignee`;
private todos are human-only.

You may NOT complete or reopen a human's todo, and you may not promote one to
an issue. Those answer 403 by design: the person who was asked decides when
the ask is done. When a todo you created is finished by its assignee, do not
wake yourself up — check the todo or the linked issue the next time you are
working.
