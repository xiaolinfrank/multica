# Cockpit Quickstart

How an external agent reads and works the project cockpit (`multica cockpit`) without taking a human-only
action or inventing board state.

## Core model

- **Three levels, fixed:** project (L1) → module (L2) → work item (L3). An L1 row *is* a project and an L2
  row *is* a module; their names come from `project.title` / `module.title` and are read-only on the board.
  Only L3 rows carry their own name.
- **Codes are outline numbers:** `04`, `04.01`, `04.01.03`. They are fixed for the row's life, never
  reused, and appear in the gantt and in the folder's `directory_name`. `node next-code <parent>` previews
  the next free code; it does not reserve it.
- **An issue is filed on at most one work item** (`issue.work_item_id`), which implies its module and
  project. `node link` records a *related* work item only — it never files, never moves files, and never
  counts toward progress. Only filed issues count.
- **Payment** is one instalment of a node's budget (`--label`, `--pay-date`, `--amount`); keep the board's
  unit (for example 万元) and never convert silently. **Milestone** is a committed date with its acceptance
  `--condition`, optionally pinned to a node.

## Scoped reads

Prefer one bounded, scoped read over the whole board (`cockpit show`):

```bash
multica cockpit context --output json
multica cockpit plan --project-id <uuid> --output json          # add --module-id / --include-closed
multica cockpit overview --as-of 2026-11-28                     # --as-of is required; always outputs JSON
multica cockpit overview attention --as-of 2026-11-28
multica cockpit overview execution --as-of 2026-11-28 --page-size 25
multica cockpit overview meetings --as-of 2026-11-28 --days 30
multica cockpit node get <code-or-uuid> --output json
multica cockpit node tasks <code-or-uuid>                       # always outputs JSON
multica cockpit meeting page --project-id <uuid> --from 2026-10-01 --to 2026-10-31 --output json
multica cockpit meeting show <meeting-id> --output json
```

Start with `context` and the scoped `plan`; the tree hides paused, completed and cancelled projects unless
you pass `--include-closed`. A module flag requires its project. Invalid or foreign scope errors instead of
widening to the workspace. Resolve a displayed code to its UUID before writing.

## Work items

```bash
multica cockpit work-item create --module 03.02 --name "EDC 变量字典定稿" --creation-key <uuid>
multica cockpit work-item delete 03.02.11        # unfiles its issues, keeps project/module and folder
```

You may create work items, and delete one that files nothing (`--creation-key` makes a retried create return
the existing row instead of a duplicate). Deleting a work item that still files issues is refused — a person
does it, or you propose the change. Renaming, moving and renumbering are **human-only**:

```bash
multica cockpit work-item rename 03.02.11 --name "EDC 变量字典定稿（v2）"
multica cockpit work-item move 03.02.11 --to 04.01      # crossing modules renumbers it
multica cockpit work-item renumber 03.02                # renumbers direct children
```

A cross-module move takes the destination's next number (the old one is never reused) and reports refiled
issues and status mappings. Do not create L3 rows by hand with `node create --code --parent`; that escape
hatch picks a level and binding manually, which is how legacy boards drifted.

## Filing and associations

```bash
multica cockpit issue primary MUL-123                                   # read current filing + revision
multica cockpit issue primary MUL-123 --work-item <uuid> --revision <n> # SAME project only; human-only
multica cockpit issue primary MUL-123 --clear --revision <n>

multica cockpit node link 03.02.11 BIO-314 BIO-320       # related only; never files
multica cockpit node unlink 03.02.11 BIO-320
```

`--revision` is the observed filing revision (`0` only when the issue has none). Refiling rewrites the
issue's module and project and keeps the old work item as a related link; a human credential is required.
Cross-project filing, or filing an issue that has no project yet, goes through the issue command instead of
the board:

```bash
multica issue update MUL-123 --work-item 03.02.11
```

Meeting associations have seven roles: `preparation`, `support`, `minutes`, `review`, `action`, `delivery`,
`reference`. The first four plus legacy `task` steer the issue's delivery folder to the meeting's
`nas_dir`; the rest stay on the filing chain.

```bash
multica cockpit meeting issue list <meeting-id>
multica cockpit meeting issue link <meeting-id> <issue>
multica cockpit meeting issue roles <meeting-id> <issue> --role minutes
multica cockpit meeting issue unlink <meeting-id> <issue>
multica cockpit meeting node list|link|unlink <meeting-id> <node>
```

Linking an issue or node to a meeting changes no ownership and no status.

## Governance proposals vs direct edits

Direct field edits (`cockpit node update`) require a human actor; a machine credential gets 403. Report
board drift through the governance queue instead:

```bash
multica cockpit change propose --node 03.02.11 --field end_date --value 2026-11-15 \
  --reason "会议纪要 2026-10-15 确认顺延；板载 2026-10-31"
multica cockpit change list --status pending
multica cockpit change preview <change-id>
multica cockpit change withdraw <change-id>      # only proposals your own task filed
multica cockpit change ingest --file drift.json  # batch write-back, at most 500
```

`--reason` is required from a task credential: name what disagrees with the board and why. An explicitly
empty `--value ""` proposes clearing a field. Applying or rejecting a proposal is **human-only** in the
Governance UI; a decision arrives as a system comment on the task's issue. A silent queue means re-read it,
not assume acceptance.

## Board operations

```bash
multica cockpit payment add 03.02.11 --label 第1笔 --pay-date 2026-09-05 --amount 15
multica cockpit payment update|remove <payment-id> ...
multica cockpit milestone list
multica cockpit milestone add --name "高质量数据集验收" --plan-date 2026-11-30 --node 01
multica cockpit meeting add --title "20260908-01 工作组周例会" --code 20260908-01 \
  --date 2026-09-08 --start 10:00 --end 11:00 --parties "复星医药、华大基因"
multica cockpit meeting update|remove <meeting-id> ...
multica cockpit update --summary-overall "..." --summary-next "..." --summary-support "..."
```

Where the board sets `meeting_dir` / `nas_dir`, use that value exactly — some archive folders carry no
space, and a near-duplicate created from a display name must never be written.

Minutes use the meeting workflow; enabling, review, publication and export are human-only:

```bash
multica cockpit meeting workflow summary <meeting-id>
multica cockpit meeting workflow submit <meeting-id> --revision <n> \
  --submission-key <uuid> --content-file ./minutes.md --compact
```

Folder preparation and recovery go through `meeting directory`, never an invented shell copy. It needs a
configured `prepare_subpaths` scope; without one the meeting reports `prepare_not_configured`.

```bash
multica cockpit meeting directory summary <meeting-id>
multica cockpit meeting directory preview <meeting-id>
multica cockpit directories fill --project <uuid>            # preview; --apply is human-only
multica cockpit reconcile --json                             # preview the one-time migration
```

`reconcile --apply` writes in one transaction after a snapshot, is human-only, and is accepted **once**.
Read `--json` first: blocked groups have money, milestones or links on a row the merge would delete.

```bash
multica cockpit version list
multica cockpit version save
multica cockpit version restore|delete <snapshot-id>         # owner/admin
multica cockpit version compare <snapshot-id> --page-size 25 --json
```

## Human follow-ups and owners

Assign human follow-ups and owner responsibilities through a Todo pinned to the cockpit node. Any level
(L1/L2/L3/L4+) works, and the platform syncs the project, module, and work item. If the work also needs
an Issue for tracking or deliverables, link the Todo with `--issue <id>`.

```bash
multica todo create --title "确认报价上限" --cockpit-node 01.02.01 --assignee <user-id> --output json
```

Report the returned `TD-N` code, assignees, and due date. See
[Unified todos](platform-domains.md#unified-todos-todo) for the assignment and permission rules.

## Import warning

`multica cockpit import <file.json>` **replaces the whole board**, requires owner/admin, and is refused (409) on
protected boards that carry work-item filings, meeting actions, meeting preparation records, directory workspace
history, input references or minutes links. Use it for an authored plan, never for a few field
edits or for meeting imports.

## Web-only cockpit gaps

No CLI for: applying/rejecting governance changes, `meetings/scan` and `meetings/import` (archive folder
scan), the contact book (`/api/cockpit/directory` parties/people), `meeting provision`, per-node directory
sync (`nodes/{id}/directory/sync`), plan `node-index`/`export-data`, and reverse issue-to-nodes/meetings
queries. Report the step and point the user at Multica Web.
