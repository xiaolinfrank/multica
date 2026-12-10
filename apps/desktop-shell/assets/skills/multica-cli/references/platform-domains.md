# Platform Domains

Quick contracts for the namespaces outside issues and cockpit. Each also answers `--help`; confirm a flag
there rather than guessing. All reads take `--output json`.

## Workspaces (`workspace`)

Membership, discovery and governance. Every command accepts a workspace id, slug or prefix; omit it to use
the current default workspace.

```bash
multica workspace list --output json
multica workspace get [workspace] --output json
multica workspace update [workspace] --name ... --discoverable true|false --nas-enabled true|false
multica workspace member list [workspace] --output json
multica workspace member role <member-id-or-email> --role owner|admin|member
multica workspace member remove <member-id-or-email>
multica workspace transfer-ownership <member-id-or-email> [--demote-to admin|member]
multica workspace leave
multica workspace join-requests list [--status pending|all] --output json
multica workspace join-requests approve <request-id> [--role member|admin] [--note ...]
multica workspace join-requests reject <request-id> [--note ...]
```

- **Discovery:** `--discoverable false` hides the workspace from `Discover workspaces` so no one can request to join it; existing members are unaffected.
- **NAS flag:** `--nas-enabled` merges `settings.nas_enabled` instead of replacing the rest of `settings`. Read it with `workspace get` before promising a meeting directory, folder scan or NAS minutes export; the product hides those controls when it is false.
- **Ownership:** `transfer-ownership` is atomic and owner-only. The target must be a non-guest member, and you become `admin` (default) or `member`; the workspace always keeps an owner.
- **Leaving:** `leave` removes only your own membership. The last owner must transfer ownership first.
- **Join requests:** `join-requests list|approve|reject` are owner/admin only. Approval adds the applicant with the chosen role and is refused once the request is no longer pending; rejection records the optional note.

## Unified todos (`todo`)

Always dispatch tasks, follow-ups, and owner responsibilities assigned to human workspace members through the Todo list. Look up `user_id`s with `multica workspace member list --output json`, then use `multica todo create --assignee <user-id>` or the issue comment flags `--create-todo` and `--create-todo-member <user-id>`. Link the relevant Issue or cockpit scope and report the returned `TD-N` code, assignees, and due date, or say that no due date was set. Work an agent or squad should execute belongs in an Issue.

```bash
multica todo summary --output json
multica todo list --view my|assigned_by_me|from_agents|all --status open|done|cancelled|all --output json
multica todo list --cockpit-node 01 --output json         # includes L2/L3/L4+ descendants
multica todo get TD-12 --output json                      # also accepts a UUID or short hex prefix
multica todo create --title "Confirm CRO ceiling" --assignee <user-id> [--due YYYY-MM-DD] [--priority high] \
  [--issue BIO-1157 | --cockpit-node 01.02 | --work-item 01.02.01 | --module "一期临床方案" | --project <id>] \
  [--idempotency-key <key>] [--private]
multica todo create --title "Review expense report" --assignee <user-1> --assignee <user-2> \
  --due 2026-12-01 --due-time 09:30 --remind-at 2026-12-01T09:00:00+08:00 \
  --recurrence monthly --tag finance --subtask "Check receipts"
multica todo update TD-12 [--title ...] [--assignee ...] [--due YYYY-MM-DD | --clear-due] \
  [--cockpit-node 01.02 | --clear-cockpit-node | --clear-work-item | --clear-module | --clear-project] \
  [--expected-revision <n>]
multica todo reorder --item TD-12:100 --item TD-13:200
multica todo complete|reopen <todo-id>                    # human-only (agents get 403)
multica todo promote <todo-id> [--project <id>] [--module <id-or-title>] [--work-item <uuid-or-code>] [--mark-done]
multica todo delete <todo-id>
```

- **Assignees & visibility:** humans only (no agents, squads, or guests). `--private` is human-only and self-assigned only. A todo attached to an issue, project, module, work item, or any cockpit node under a private project is visible only to that project's members.
- **Bidirectional ownership:** setting any one of `--project`, `--module`, `--work-item`, or `--cockpit-node` (L1/L2/L3/L4+) syncs the rest automatically; conflicting targets return 400. `--clear-project` / `--clear-cockpit-node` clears the whole tuple; `--clear-work-item` falls back to module L2 (or project L1); `--clear-module` falls back to project L1.
- **Issue inheritance:** passing `--issue` without an explicit scope inherits the issue's complete ownership (work item → module → project + synced cockpit node). `todo update --issue` inherits only while the todo has no ownership yet.
- **Agents:** must pass `--assignee` on `create`, may read visible todos and update their own open todos, and get 403 on `complete`, `reopen`, `promote`, and `--private`.

## Docs (`doc`)

The workspace knowledge base — Markdown in a folder tree, edited live by people while you work.

```bash
multica doc list --output json
multica doc search "release runbook" --output json
multica doc get <doc-id> --output json              # content + current revision
multica doc create --title "Runbook" --folder <folder-id> --content-file ./doc.md --message "why"
multica doc update <doc-id> --content-file ./doc.md --base-revision <rev> --message "why"
multica doc edit <doc-id> --old "<exact>" --new "<replacement>" --message "why"
multica doc history|restore <doc-id> [...]           # restore also needs --base-revision
multica doc move <doc-id> --folder <folder-id|root>
multica doc folder create|list|update|move ...
multica doc comment list|add <doc-id> ...
```

`--base-revision` is mandatory on writes and protects a concurrent human edit; a `revision` (write check)
and a `version` (saved snapshot) are different numbers. Prefer `doc edit` for a targeted change — it replaces
the quoted text wherever it now is. Docs can be disabled per deployment; then every `doc` command fails with
a generic permission error (`--debug` shows `docs_disabled`). Report that, do not retry.

## Inbox (`inbox`)

The runtime owner's notifications: assignments, mentions, comments, status changes, failed runs.

```bash
multica inbox count --output json
multica inbox list --unread --output json            # also --since 1d --issue MUL-123, --archived, --snoozed
multica inbox read <id>...                           # bulk read/archive need --yes
multica inbox unread|archive|unarchive|snooze|unsnooze <id>...
```

A task acts on the runtime owner's inbox only; another person's inbox, a run without a verifiable human, or a
cloud credential gets 403 on every command, reads included. That refusal is final. Deletion does not exist
from the CLI — archive instead (reversible).

## Saved views (`view`)

```bash
multica view list --output json
multica view get <view> --output json                # full definition
multica view issues <view> --output json
multica view create|update --definition-file ./view.json
multica view duplicate <view> | delete <view>
```

Scopes are workspace/my/project; view modes are board/list/table/gantt/swimlane. `view get` → edit JSON →
`--definition-file` is the safe round trip.

## Workflows (`workflow`, `project workflow`)

```bash
multica workflow list|get|create|update|delete ...
multica workflow create --steps-file ./steps.json
multica workflow handoff set <workflow> <status-key> \
  --handler none|project_lead|creator|member|agent|squad [--next <status>] [--back <status>]
multica project workflow get <project-id>
multica project workflow set <project-id> <workflow|default> [--dry-run] [--map old=new]
```

A project workflow can limit the statuses an issue takes and turn a status change into a handoff. `--dry-run`
previews the migration; `--map` moves issues off statuses the new workflow drops.

## Local environments (`environment`, alias `env`)

```bash
multica env list --output json
multica env start <name> [--wait=false]
multica env stop <name>
```

Reads `.multica/environments.toml` in the checkout and its parents. Works only inside a run (needs the run's
daemon port and token), macOS/Linux only. `start` waits for readiness and prints the URL; a later run can
list and stop what an earlier run started.

## Quick actions (`quick-action`)

```bash
multica quick-action list --output json
multica quick-action get <id-or-name> --output json
multica quick-action create|update|archive|restore|delete ...
multica quick-action run <id-or-name> <issue-id> [--dry-run]
```

`run` targets an agent or squad with a prompt; `--dry-run` renders what would be posted without starting
anything.

## Autopilots (`autopilot`)

```bash
multica autopilot list|get|create|update|delete <id> ...
multica autopilot trigger <id>
multica autopilot trigger-add|trigger-list|trigger-update|trigger-delete|trigger-rotate-url ...
multica autopilot deliveries <id> [--limit N] [--offset N]
```

Always pass `--timezone <IANA>` on a schedule trigger — the default is UTC and will fire at the wrong local
hour. When a webhook seems ignored, read `deliveries`; it lists ignored deliveries too. `create_issue` opens
work, `run_only` does not.

## Agents and squads (`agent`, `squad`)

```bash
multica agent list|get|create|update|archive|restore <agent-id> ...
multica agent tasks <agent-id>
multica agent env get <agent-id>                     # values masked as ****
multica agent env set <agent-id> --custom-env-file ./env.json  # or --custom-env-stdin
multica squad list|get|create|update|delete <squad-id> ...
multica squad set-role <squad-id> ...                # roster
multica squad briefs <squad-id>
```

`agent env get` masks values as `****` unless `--show-values`; on `set`, `****` preserves the stored value.
Prefer stdin/file for secrets so they stay out of shell history. A squad mention enqueues its leader, not
every member; handoffs route through the leader.

## Skills (`skill`)

```bash
multica skill list --output json
multica skill import --file ./pack.zip --on-conflict fail|overwrite|rename|skip
multica skill import --url https://... --on-conflict fail
multica skill update <skill-id> --base-revision <rev>
multica skill files upsert|delete <skill-id> --base-revision <rev>
multica skill search <query> | refresh <id>
```

`--base-revision` is optimistic concurrency; `import` has none because it creates a new skill. Do not
overwrite someone else's save without reading the current revision.

## Projects, modules, chat, runtimes

```bash
multica project resource list <project-id> --output json
multica project resource add <project-id> --type github_repo|local_directory ...
multica project resource update|remove <project-id> <resource-id> ...
multica project progress|overview|activity <project-id>
multica module update <module-id> --directory-name "<relative-folder>"
multica chat history | thread [id]
multica chat wakeup list|create|update|cancel|finish|checkin ...
multica runtime list --output json
multica runtime rename <runtime-id> <name>
multica runtime concurrency <runtime-id> <limit|none>
```

`project resource` accepts only `github_repo` and `local_directory`; `collab_path` is a project field, not a
resource. `module update --directory-name` changes folder metadata only — review and move files separately,
and never supply slashes, `..` or a name that collides in the project. `chat wakeup` mirrors issue wakeups
with `--until-issue`, `--until-pr`, `--until-reply`, `--until-run` and `--until-children-done`.
