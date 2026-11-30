# Modules: grouping issues inside a project

How issues are filed into a project's modules: the `module_id` contract,
sub-issue inheritance, filtering and grouping. Module CRUD (`multica
module`) lives in [projects.md](projects.md#modules).

Issues carry a nullable `module_id`; a module belongs to exactly one
project, so the two fields move together:

- An issue update validates `module_id` against the issue's *resulting*
  project. Moving an issue into another project's module is rejected.
- Changing `project_id` without a new `module_id` clears the module: the
  issue lands directly under the new project.
- `multica issue create --module <module-id>` files a new issue into a
  module; `multica issue update <issue-id> --module <module-id>` moves an
  existing one, and `--module ""` files it directly under its project. On
  create, `--project` may be omitted — the module's project is adopted.
- Modules themselves are created and edited with `multica module` — see
  [projects.md](projects.md#modules).

Parent relationships determine inherited filing; creation and reparenting
have distinct, preserved contracts:

- Creating an issue inherits an omitted project and module from its parent.
  Existing API behavior permits an explicit other project when both parent and
  child have no module. A different parent module remains invalid; a
  same-project mismatch returns 400 `child_module_mismatch`. Do not reject a
  valid existing child based on labels.
- Moving an issue that has a parent — `module_id`, or a `project_id` that
  re-files it — fails the same way, unless the same request also sends
  `parent_issue_id: null`. That pair is how the UI's confirmation applies a
  move the user insisted on: it detaches and moves in one write.
- Moving a parent carries its complete subtree in the same transaction.
  Retained scope on any descendant rejects the move before anything commits.
  Each changed descendant emits a versioned `issue:updated` field patch; the
  operation does not load or overwrite unchanged descriptions.
- Attaching an existing issue to a parent (`parent_issue_id: <id>` with no
  project or module in the same request) re-files it under that parent.
  Same-scope attachment only needs parent-edit eligibility; cross-scope
  attachment also needs scope-edit eligibility. Explicit detachment preserves
  the current project/module. Full UUID ancestry is checked without a depth
  cutoff, and concurrent hierarchy writes are serialized per workspace.

Issue queries filter with `module_id` (single) or `module_ids` (any of),
plus `include_no_module=true` for issues filed directly under their
project. These compile to one OR predicate, so `module_id` together with
`include_no_module` reads as "this module or no module". Table grouping
exposes a `module` kind whose group keys are `module:<uuid>` and
`module:none`. With `include_empty: true` that grouping also returns a
zero-count group for every module the query could name, so a project's empty
modules stay visible as their own level; the set is bounded by the query's own
project and module narrowing, and `module:none` is not part of it. The same
flag applies to a compound group whose `primary` is `module`, where it adds the
empty lanes; other primaries ignore it.

A module stores no collaboration space of its own; only its project carries
`collab_path` (人机协作空间路径). For an issue task, the brief provides the fixed
absolute `delivery_directory` and its `delivery_directory_source` (`meeting` or
`filing`); `.multica/project/resources.json` carries `project_collab_path`,
`module_directory`, `work_item_directory`, `delivery_directory`, and
`delivery_directory_source`. Files go under the delivered folder — the work
item's when the issue has one — never flat in the module or project root. Use
`multica issue directory <id> [--ensure]` to check or create a missing filing
folder. Renaming a module renames its folder with the row (unless
`directory_sync:"defer"` is passed); a renumber renames it too. Deleting a
module never deletes the folder or its files — see
[projects.md](projects.md#collaboration-space).

## Work items: the third level under a module

A work item is a node of the cockpit plan tree below a module, and the most
specific place an issue can be filed. `issue.work_item_id` is the single
filing authority: it is nullable, and when set it always agrees with
`project_id` and `module_id`, which the server derives from the node.

- `multica issue create --work-item <code-or-id>` files a new issue under
  that work item; `--project`/`--module` may be omitted. Naming a work item
  together with a conflicting project or module is rejected (400
  `work item does not belong to the issue's project or module`). The
  `--work-item` flag accepts a UUID, a UUID prefix, or the node's plan code as
  the tree shows it (after reconciliation that is the dotted numbering, e.g.
  `02.02.06`). Only third-level codes resolve; an L1/L2 code names a project or
  module branch and is refused with an explanation.
- `multica issue update <issue-id> --work-item <code-or-id>` re-files an
  existing issue, updating its module and project with it; `--work-item ""`
  unfiles it. Moving an issue to another module without naming a work item
  clears it, because a work item means nothing outside its own module.
- A sub-issue stays in its parent's work item: creating or moving one into a
  different work item returns 400 `child_work_item_mismatch`, the same rule
  as `child_module_mismatch` one level down. Detach the issue from its parent
  in the same write to move it elsewhere.
- Creating or moving a parent carries its whole subtree, work items included.
- Batch ownership edits (`project_id`, `module_id`, or `work_item_id`) run a
  pre-flight parent-child check before any write: if any sub-issue would end up
  with different ownership from its parent, the whole batch stops with zero
  writes and returns HTTP 400 with `error`, `code` (`child_module_mismatch` or
  `child_work_item_mismatch`) and `conflicts` — before the per-item receipt
  wrapper starts. Use `multica issue batch update <id>... --module ...
  --work-item ...` when a parent and its sub-issues move together: parents
  apply first so the subtree refiles cleanly regardless of request order.
- A work item owns a folder named after its address and title
  (`work_item_directory`). Creating one creates the folder when the project has
  a collaboration space; renaming or renumbering it renames the folder, and
  moving it to another module moves the folder (and everything inside it).
  Re-filing an issue moves no files. A rename or move is refused with 409 `running_agent_tasks` while an
  agent is working in the folder unless the caller passes
  `directory_sync:"force"`; `directory_sync:"defer"` writes the row and leaves
  the folder for the plan's directory panel to sync.
- Listing filters by `work_item_id` (single), `work_item_ids` (any of) and
  `include_no_work_item=true`, all compiling to one OR predicate on both the
  paginated list and `open_only` paths. Table
  grouping exposes a `work_item` kind with keys `work_item:<uuid>` and
  `work_item:none`; unlike modules there is no empty-lane catalog, because
  the plan tree is what renders nodes without issues.
- `work_item_id` appears on every issue payload and in `--fields` output.
