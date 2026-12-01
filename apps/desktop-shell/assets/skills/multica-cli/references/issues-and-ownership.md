# Issues and Ownership

The issue loop for an external agent: who owns an issue, how it is filed, how to read and write it in bulk,
and what a comment, mention, run or PR actually does.

## One ownership tree

`project (L1) → module (L2) → work item (L3) → issue`. `issue.project_id` / `module_id` /
`work_item_id` express one unique position and always agree. A work item is the most specific place an
issue can be filed; naming it supplies its module and project. `cockpit node link` records a related work
item only — it never files.

| Level | Accepted reference |
|---|---|
| project | UUID or unique UUID prefix — **never a title**; `project list --output json` turns a title into an id |
| module | UUID/prefix **or title**; `--project` disambiguates a shared title |
| work item | UUID/prefix **or third-level plan code** (`03.02.11`); L1/L2 codes are refused |

## Creating and updating

```bash
multica issue create --title "..." [--description-file ./body.md] \
  [--project <id>] [--module <id|title>] [--work-item <code|id>] [--parent <id>] \
  [--stage N] [--blocked-by <issue>]... [--assignee <name>|--assignee-id <uuid>] \
  [--status <s>] [--priority <p>] [--start-date D] [--due-date D] \
  [--property "Name=Value"]... [--pr-auto-complete on|off] [--allow-duplicate] \
  [--attachment <path>]... [--attachment-id <uuid>]... --output json

multica issue update <id> [--title "..."] [--description-file ./body.md] \
  [--project <id|"">] [--module <id|title|"">] [--work-item <code|id|"">] \
  [--parent <id|"">] [--blocked-by <issue>]... [--remove-blocked-by <issue>]... \
  [--stage N] [--status <s>] [--priority <p>] [--no-start] --output json
```

`""` is the only clearing form; there are no `--clear-*` flags. Moving a project clears the module and work
item unless both are named in the same write; moving a module clears the work item unless one is named too.
A module must belong to the resulting project, and a work item plus a conflicting project or module returns
400 (`work item does not belong to the issue's project or module`). `--attachment` still needs a local copy
inside the working directory.

## Reading without over-fetching

```bash
multica issue get <id> --output json [--resolve-properties]
multica issue list [--status <s>] [--assignee <name>|--assignee-id <uuid>] \
  [--project <id>] [--module <id|title>] [--work-item <code|id>] [--blocked] \
  [--priority <p>] [--property "Name=Value"] [--metadata k=v] \
  [--updated-since T --updated-until T] [--sort <col>] [--direction asc|desc] \
  [--fields id,title,status] [--resolve-properties] [--full-id] [--limit N] [--offset N] --output json
```

`--fields` shrinks output client-side after fetch — it saves context, not network cost. `--updated-since`
and `--updated-until` are a fixed pair; keep both bounds stable while paging. `issue get` lists
`blocked_by` with `via: manual|stage`.

## Bulk changes

```bash
multica issue batch update <id>... [--ids-stdin] [--status <s>] [--priority <p>] \
  [--assignee <name>|--assignee-id <uuid>|--unassign] [--project <id|"">] \
  [--module <id|title>] [--work-item <code|id>] [--blocked-by <id>]... \
  [--remove-blocked-by <id>]... [--parent <id|"">] [--stage N] \
  [--add-label X]... [--remove-label Y]... [--clear-labels] \
  [--property "Name=Value"]... [--unset-property Name]... \
  [--dry-run] [--no-start] [--output json]
```

`--module`, `--work-item` and the blocker flags are newer fork additions. Probe
`multica issue batch update --help` first; when absent, set ownership one issue at a time with
`issue update` rather than falling back to HTTP. Each issue is written on its own and reported updated,
unchanged or skipped; the command exits non-zero if anything was skipped.

**Parent-child conflict guard.** A batch touching ownership (project, module or work item) without also
naming `--parent` pre-flights every selection. If a sub-issue would diverge from an unselected parent, the
whole batch aborts with HTTP 400 (`error`, `code`: `child_module_mismatch` or `child_work_item_mismatch`,
`conflicts`) and zero writes. When parent and children move together, parents apply
first regardless of argument order.

`multica issue delete <id>... [--dry-run] [--yes]` resolves every id before changing anything, so a stale id
aborts the call; several ids delete in one server transaction. Owners/admins delete anything, a member
deletes what they or their agents created, an agent only what it created.

## Sub-issues, stages and dependencies

A child inherits its parent's project, module and work item. Filing it into different ownership is refused
(`child_module_mismatch` / `child_work_item_mismatch`); detach it in the same write with `--parent ""` to
move it. Moving a parent carries its whole subtree.

`--stage N` (N ≥ 1) groups siblings into barriers: a stage starts when every earlier stage reaches a done or
cancelled category. Later work created as `todo` starts automatically; use `backlog` when the parent must
review first. The parent assignee wakes when a stage closes **and** the next stage has backlog work, and once
more when every sub-issue closes. With no stages, the parent wakes once on the **last** child. A `backlog`
parent is not woken until it leaves backlog; a member assignee gets an inbox notification instead of a run.

Blockers are separate from the `blocked` **status**:

```bash
multica issue create --title "Deploy" --blocked-by MUL-120 --blocked-by MUL-121
multica issue update MUL-130 --remove-blocked-by MUL-121
multica issue list --blocked --output json      # still waiting on something
```

A non-backlog issue enqueues its assignee once every blocker reaches a done or closed category or is
removed; a backlog issue stays parked. Cycles are rejected. Use `blocked` status for missing information or
external conditions, and stage waits — not manual edges — to order siblings.

## Reading comments

- `--recent N` caps **threads, not comments**; each thread carries every descendant, so with fewer than N
  root threads it returns all history.
- Prefer `--roots-only --summary` to scan (each root reports `reply_count` and `last_activity_at`), then
  `--thread <id> --tail N` for the threads that matter.
- `--compact` drops echoed, null and bookkeeping fields; always correct for an agent read.
- Resolved threads fold to root plus conclusion, with the dropped count on the root. Pass `--full` only when
  the settled discussion matters.
- `--before` / `--before-id` are paired cursors; `--since <RFC3339>` is a delta read and is never folded.

```bash
multica issue comment list <id> --roots-only --summary --compact --output json
multica issue comment list <id> --thread <comment-id> --tail 30 --compact --output json
```

## Writing comments

Write the body to a UTF-8 file and pass `--content-file`; shells rewrite backticks, `$()`, quotes and
newlines before the CLI sees inline `--content`. Never fake line breaks with literal `\n`.

```bash
multica issue comment add <id> [--parent <comment-id>] --content-file ./reply.md \
  [--attachment <path>]... [--idempotency-key <key>] \
  [--create-todo | --create-todo-member <user-id>... | --no-todo | --suppress-todo-member <user-id>...]
multica issue comment update <comment-id> --content-file ./new.md --expected-revision <n> \
  [--create-todo | --create-todo-member <user-id>... | --no-todo | --suppress-todo-member <user-id>...]
multica issue comment delete <comment-id>
multica issue comment resolve <comment-id>        # and unresolve
```

`--parent` is conditional: when a comment triggered your task it is **required** and must be the comment you
are answering; for a new top-level discussion, omit it. `--expected-revision` prevents overwriting a
concurrent edit.

**Member mentions and team todos:** a human comment creates one workspace todo per non-self `@member` mention by default (pass `--no-todo` or `--suppress-todo-member <user-id>` to skip); an agent comment creates none by default (pass `--create-todo` for all mentioned humans or `--create-todo-member <user-id>` for specific ones). Comment-mention todos automatically inherit the issue's complete ownership (project, module, work item, and synced cockpit node).

To add to a turn that is still running instead of queuing a follow-up run:

```bash
multica issue runs <id> --active --output json          # find the run id
multica issue comment add <id> --content-file ./note.md --steer <run-id>
multica issue comment add <id> --content-file ./note.md --steer-active
```

An agent may send at most 3 steered messages per run (10 across all agents), never to its own run, and
attachments cannot be steered. `--idempotency-key` makes a retried comment return the posted one, not a
duplicate.

## Finding, ordering, metadata

`issue search` matches titles, descriptions **and comment bodies**, so a decision that only lived in a
thread is still findable. A bare number or identifier-shaped query (`412`, `AGE-412`) matches that number
without validating the prefix; `match_source` is a display hint, not a filter.

```bash
multica issue search "retry backoff" [--include-closed] [--project <id>] --output json
multica issue timeline <id> [--activity-only] [--action <a>] [--since <t>] [--tail N]
multica issue wakeup list <id> --output json    # create/update/disable/trigger/checkin/runs
multica issue edit-description <id> --old "<exact>" --new "<replacement>" [--replace-all]
multica issue reorder <id> --before <id> | --after <id> | --top | --bottom
multica issue metadata get <id> --key pr_url
multica issue metadata list <id> --output json
multica issue metadata set <id> --key pr_url --value <url> [--type string|number|bool]
multica issue metadata delete <id> --key stale_key
```

Metadata is durable state, not a log: write only facts later runs re-read (`pr_url`, `pr_number`,
`waiting_on`, `blocked_reason`, `decision`). Labels and properties are catalog objects — list first:

```bash
multica label list --output json                     # issue label add/list/remove take a UUID
multica property list --output json                  # definitions are admin-level
multica issue property list <issue-id> --output json
multica issue property set <issue-id> --name <name> --value <v>
multica issue property unset <issue-id> --name <name>
multica issue subscriber list <issue-id> --output json
multica issue subscriber add <issue-id> [--user <name>|--user-id <uuid>]
multica issue subscriber remove <issue-id> [--user <name>|--user-id <uuid>]
```

Do not create, update or archive property **definitions** unless asked; they are workspace-wide typed
fields. Subscribers default to the caller.

## Status, workflows and duplicates

Built-in statuses are `backlog | todo | in_progress | in_review | done | blocked | cancelled`, but a
workspace may define custom keys. Custom statuses carry only a lifecycle category
(unstarted/started/done/closed) and do **not** inherit backlog parking, in-review completion, blocked
failure or in-progress recovery. A `[Project workflow]` block replaces the status contract and can turn a
status change into a handoff. A failed issue-triggered run may roll `in_progress` back to `todo`.

```bash
multica issue status <id> <status> [--no-start]
multica issue status <id> cancelled --duplicate-of <original>   # the only duplicate mark
multica issue assign <id> --to <name> | --to-id <uuid> | --unassign [--no-start]
```

`issue assign` uses `--to` / `--to-id`; `issue create/update` use `--assignee` / `--assignee-id`. Moving a
duplicate off `cancelled` removes the mark.

## Mentions

```text
[@Name](mention://agent/<agent-id>)     # enqueues that agent
[@Name](mention://squad/<squad-id>)     # enqueues the squad leader
[@Name](mention://member/<user-id>)     # notifies a human; enqueues no agent
[@all](mention://all/all)               # notifies the workspace
[MUL-123](mention://issue/<issue-id>)   # inert link
[Name](mention://project/<id>)          # inert link
[Doc](mention://doc/<doc-id>)           # inert link
[File](mention://file/<file-id>)        # inert link
```

Resolve real UUIDs with `agent list`, `squad list` or `workspace member list` first; a display name is not
an id. Do not mention an agent to thank or acknowledge — re-mentioning in a reply can start another run and
create a loop. Mention people when they must act, not to be polite.

## Runs and pull requests

```bash
multica issue runs <issue-id> [--active] [--siblings] --output json
multica issue run-messages <run-id> [--issue <issue-id>] [--since N] --output json
multica issue usage <issue-id> --output json
multica issue rerun-task <run-id> [--fresh] [--issue <issue-id>]
multica issue cancel-task <run-id> [--issue <issue-id>]
```

`--active` answers "is an agent working now"; `--siblings` widens that to the sub-issue family. `issue rerun`
is deprecated and hidden — use `rerun-task`. `cancel-task` interrupts a live run and loses in-progress work:
confirm first. `--issue` scopes a short run-id prefix.

A PR links when the issue key is in its **title** or **branch**, or in the body **directly after**
`Closes`, `Fixes` or `Resolves`. A bare `Part of MUL-123` in the body links nothing.

```bash
multica issue pull-requests <issue-id> --output json
multica issue pull-requests link <issue-id> <pr-url>
multica issue pull-requests unlink <issue-id> <pr-url>
multica issue update <id> --pr-auto-complete off   # multi-PR delivery, before the first merge
```

Read linked PR state from `issue pull-requests`, never from branch-name guesses or stale metadata.
