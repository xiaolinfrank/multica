# Cockpit reference

The board's HTTP surface, write rules and broadcasts, and import document shape. Every route is workspace-scoped through the `X-Workspace-ID` header.

## API

The cockpit uses the current native Multica CLI identity and workspace. A deployment with Star (星舵) sign-in still uses native browser consent and a Multica PAT for a local user's CLI; there is no separate cockpit credential. Verify the deployment profile and workspace before reading or writing. Keep daemon-injected task credentials intact. Browser logout does not revoke a PAT; use native token revocation when access must end.

On a private local instance, an assigned native login code can replace email delivery during browser sign-in. The code is not a cockpit secret and must not be embedded in this skill. Use the instance's explicit CLI profile, server and workspace; a successful cockpit read must belong to that same workspace. Other providers called by a skill still require their own native grants.

Scoped reads (context, plan, object pages, meeting register, governance pages, creation receipts, snapshot comparison, capability advertisement) are documented in [surfaces.md](surfaces.md). Bounded minutes reads and compact receipts are in [history.md](history.md); the board Overview, attention and recent meetings in [overview.md](overview.md); paginated issues per work item, the filing read/write and meeting actions in [actions.md](actions.md) — filed issues are not added to the board's reference array. Review proposals and realtime frames are in [changes.md](changes.md). Explicit cancellation plans and archive recovery are in [meeting-preparation.md](meeting-preparation.md). Versions, deletion and the contact book are in [board-mechanics.md](board-mechanics.md).

### Board and plan writes

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/cockpit` | the whole board in one read (installed-client contract) |
| PATCH | `/api/cockpit` | board title, goal, goal date, basis, meeting destination, summary cards |
| PUT | `/api/cockpit/import` | replace the board (owner/admin only) |
| POST | `/api/cockpit/plan/reconcile` | preview (`apply:false`) or apply (`apply:true`, human only) the one-time plan migration; apply snapshots first, a preview's new-row UUIDs are placeholders, and a reconciled board refuses further applies |
| GET | `/api/cockpit/plan/directories` | on-demand folder status for up to 100 nodes (`node_ids`); no CLI |
| POST | `/api/cockpit/plan/directories/fill` | preview (default) or apply (`apply:true`) missing/renamed folders; CLI `multica cockpit directories fill [--apply] [--force] [--project <id>]`, human only |
| POST | `/api/cockpit/nodes/{id}/directory/sync` | resync one node's folder (no CLI yet) |
| POST | `/api/cockpit/nodes` | add a work-breakdown node (accepts `creation_key`; `auto_code:true` omits `code`) |
| PATCH | `/api/cockpit/nodes/{id}` | edit a node (human only) |
| DELETE | `/api/cockpit/nodes/{id}` | delete a leaf node |
| POST | `/api/cockpit/nodes/{id}/renumber` | renumber direct children (human only) |
| PUT/POST/DELETE | `/api/cockpit/nodes/{id}/issues`, `.../issues/{issueId}` | replace, append or remove related links (never files) |
| POST/PATCH/DELETE | `/api/cockpit/nodes/{id}/payments`, `/api/cockpit/payments/{id}` | add, edit or delete an instalment |
| POST/PATCH/DELETE | `/api/cockpit/milestones`, `/api/cockpit/milestones/{id}` | add, edit or delete a milestone |
| POST | `/api/cockpit/work-items` | create a work item from its module (`creation_key` supported) |

Append routes return `{workspace_id,node_id,link}` without replacing unloaded references.

### Meeting writes

| Method | Path | What it does |
| --- | --- | --- |
| POST/PATCH/DELETE | `/api/cockpit/meetings`, `.../meetings/{meetingId}` | add (`creation_key`, optional `node_id`), edit or delete a meeting |
| GET | `/api/cockpit/meetings/destination` | where a new meeting would be filed (no CLI yet) |
| GET | `/api/cockpit/meetings/scan` | archive folders no meeting records, with what their names give up (no CLI yet) |
| POST | `/api/cockpit/meetings/import` | turn chosen archive folders into meeting rows (no CLI yet) |
| POST | `/api/cockpit/meetings/{meetingId}/provision` | open the meeting's task and prepare its folder (no CLI yet) |
| PUT/POST/DELETE | `/api/cockpit/meetings/{meetingId}/issues`, `.../issues/{issueId}` | replace, append or unlink issue links; `role`/`roles` live on the link |
| PUT | `/api/cockpit/meetings/{meetingId}/issues/{issueId}/roles` | set purposes; `?response=compact` returns the single link receipt |
| PUT/POST/DELETE | `/api/cockpit/meetings/{meetingId}/nodes`, `.../nodes/{nodeId}` | replace, append or unlink work-item links |

Destination, scan and import take `project_id`/`module_id`/`node_id` overrides. An explicit empty `module_id` or `node_id` clears that level (`?project_id=P&module_id=&node_id=` files at the project); an omitted parameter keeps the stored one; switching project or module drops the levels below it that the request does not name. Scan uses the same rules, and import requires the scan's `base_dir` as `expected_base_dir` (a mismatch is a 409 `directory_changed` and needs a new scan).

### Other writes

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/api/cockpit/issues/{issueId}/primary-node` | the issue's current work item and filing revision |
| PUT | `/api/cockpit/issues/{issueId}/primary-node` | refile (`node_id`) or clear (null) with `expected_revision`; human only, rewrites module/project; **same project only** |
| POST | `/api/cockpit/changes` / `changes/ingest` | file one proposal, or a batch (the agent write-back funnel) |
| POST | `/api/cockpit/changes/{changeId}/apply` | apply one with the preview `review_token` in `If-Match` (human) |
| POST | `/api/cockpit/changes/{changeId}/reject` / `withdraw` | close one without writing (human), or take back your own |
| POST/DELETE | `/api/cockpit/snapshots`, `.../snapshots/{id}`, `.../snapshots/{id}/restore` | save, remove or restore a version (restore owner/admin) |
| GET/PUT/DELETE | `/api/cockpit/directory`, `/api/cockpit/directory/page` | contact book read/write (see [board-mechanics.md](board-mechanics.md)); no CLI yet |

Cross-project filing, or filing an issue that has no project yet, is an ordinary issue update — `multica issue update <id> --work-item <code-or-id>` — which runs the workflow checks and rewrites project/module with the work item. Bulk ownership edits use `multica issue batch update <id>... --module ... --work-item ...`; `multica issue directory <id> [--ensure]` inspects or ensures the filing folders. A sub-issue must keep its parent's module and work item (`400 child_module_mismatch` / `child_work_item_mismatch`); detach it in the same write (`--parent ""`) to move it elsewhere, and expect a parent's ownership change to cascade over its subtree.

### Routes without a CLI

Correction routes that exist only over HTTP — do not attempt them as `multica` flags and do not fall back to raw `curl`; report the gap: contact-book `/api/cockpit/directory*`, `workflow/actions/{id}/revise`, `acceptance/revoke`, `workflow/bindings`, `workflow/focus`, `workflow/versions/{id}/unpublish`, `nodes/{id}/directory/sync`, `meetings/scan`, `meetings/import`, `meetings/destination` and `meetings/{id}/provision`.

`{id}` on a node route accepts either a UUID or the node's own `code`, so `01.01.08` works everywhere a UUID does. `{issueId}` accepts either a UUID or the workspace issue identifier such as `BIO-314`. `{nodeId}` on a meeting's work-item routes takes the same two forms as `{id}`.

## Meetings

A meeting carries what it WAS (`meet_date`, `start_time`/`end_time` as `HH:MM`, `time_range` for the free text older rows were logged with, `title`, `code`, `kind`, `status`, `track`, `parties`, `organizer`, `location`, `attendees`, `meet_no`, `link`) and what it LEFT BEHIND (`note` for remarks, `minutes`, `decisions`, `actions`, `nas_dir`). `detected` marks a row the scan read from the configured collaboration directory rather than one somebody typed.

`track` names the line of the programme the meeting advances ("高质量数据集", "AI平台", "合规和质量体系", "项目管理" — free text, the board's own words). The meetings tab's timeline view lanes on it and the search filters by it; an empty track lands the meeting in the unfiled lane.

`code` is the platform's own number — the date plus that day's sequence, `20260921-01`. `meet_no` is the conferencing system's dial-in number and is a different thing. `parties` lists the organisations at the table; `attendees` lists people. Who those people ARE, how their `position` is resolved by (`party`, `name`), and the compact write contract live in [board-mechanics.md](board-mechanics.md).

Two link sets hang off a meeting and ride on the board read as `meeting_issues` and `meeting_nodes`. Neither has a surrogate key: the pair (`meeting_id`, `issue_id`) or (`meeting_id`, `node_id`) IS the row. An issue link carries a `role`: `task` marks the issue the platform opened WITH the meeting, `""` is one someone attached by hand.

Issue links also carry `roles: []`, a set of explicit workflow purposes: `preparation`, `support`, `minutes`, `review`, `action`, `delivery`, `reference`. One issue can serve several purposes in the same meeting. Existing links start unclassified; `role: "task"` does not imply `roles: ["minutes"]`. Purposes do not assign, start, complete or approve work, and never move an issue between projects/modules. The old `role` remains the provisioning marker.

Use `PUT .../issues/{issueId}/roles` with `{ "roles": ["preparation", "review"] }`. The link must already exist (404 otherwise); an explicit empty array clears purposes, while omitted/null roles are invalid. The response is `{ "meeting_id": "...", "links": [...] }` containing the whole meeting's link set. Values are deduplicated and sorted. Unknown newly added values are refused; unknown values already on the link can be preserved by an older client. Work-package-owned minutes/review links cannot be removed or lose their required purpose. Additional purposes remain editable, and an ordinary reference from another meeting does not acquire this protection. Ordinary link replacement retains purposes and the provisioning marker for surviving pairs. Snapshots and import documents preserve purposes in `issue_roles`, keyed by the corresponding `issue_ids` reference.

`POST .../provision` is the compound step and reports each part on its own (`task`, `task_error`, `dir`, `dir_created`, `dir_error`). It never fails the meeting: unavailable storage must not cost the record of a meeting that happened, so re-running it is safe and an existing folder is accepted as-is. The task is assigned to the member filing the meeting unless `assignee_type`/`assignee_id` say otherwise — leaving it unassigned would hand a diary entry to the workspace's fallback agent and start a run.

Task provisioning serializes on the board and meeting and reuses an existing live `role: "task"` issue. A new issue, its meeting relation and optional archive node relation commit atomically. Repeating a request does not create a second issue or reassign/reclassify the existing one. Directory work is still a separate outcome: this is not yet a continuous storage synchronization workflow or a meeting-readiness scheduler. A user-assigned `minutes` purpose on an ordinary link does not automatically promote it to the provisioned task. For meetings with a work package, `create_task: true` is rejected; use `create_task: false` for the independent directory operation. A folder failure remains separately retryable without creating another meeting or issue.

## Meeting work packages and fixed minutes

Enable a package with `{reviewer_id}` to create one ordinary backlog issue, assigned to the current human member by default. Optional `project_id`, `module_id`, `node_id`, `assignee_type` and `assignee_id` choose the destination and executor. Project/module use workspace UUIDs; node accepts a UUID or code. Its explicit inherited project/module binding must agree with the issue. The executor type and UUID must be supplied together. Alternatively supply `existing_issue_id` (UUID or issue identifier) to explicitly adopt a backlog issue with no active/deferred task and no existing workflow ownership. Adoption preserves assignment and scope; do not supply assignee fields. Initialization retries must describe the same executor, scope, reviewer and explicit node relationship; conflicting intent returns 409 instead of silently changing work.

The normal lifecycle is:

1. Preparation and recording create ordinary backlog Issues through the platform's Issue creation flow. Preparation links the Issue to the meeting and sets `roles: ["preparation"]`. Minutes creation explicitly adopts the new Issue with `workflow enable --existing-issue-id`; do not pre-link it with the `minutes` purpose, because adoption validates that it has no workflow ownership.
2. Execute the linked minutes Issue through the ordinary Issue workflow after explicit execution authorization. A meeting-end/material-readiness/release ceremony is not required for execution or submission. Review Issues remain protected from agent execution even if their ordinary assignment is edited. Native handoff identifies the meeting and shared directory; read the actual evidence rather than rewriting the original Issue description or trusting a stale snapshot.
3. Submit `{expected_revision, submission_key, content}`. Content is nonempty trimmed text, at most 128 KiB. The UUID key identifies one immutable version; an exact retry reuses it. Each version creates one human-assigned Review Issue. Finish a pending review before submitting another version.
4. The designated reviewer decides `approved`, `changes_requested` or `rejected`; the latter two require feedback. This ends the Review Issue. Changes requested returns the minutes Issue to todo without silently dispatching another run.
5. A human explicitly publishes the approved current version. Older approvals cannot publish a superseded version. Completing or reassigning a Review Issue in the ordinary Issue interface never approves or publishes minutes. Human publication can be withdrawn through the existing unpublish operation; fixed history remains.

All successful commands return the complete workflow JSON directly. GET before enable returns 200 with `enabled: false`. Read `revision`, then send a positive `expected_revision` for readiness, release, submission, review and publication. Do not blindly retry 409 with a fresh revision: reread and reconcile intent. Exact idempotent retries may return the already completed result.

Legacy readiness/release operations remain human-manager commands, but do not gate the current minutes workflow. A human manager or the current member writer may submit. An agent authenticated with an issue-scoped `mat_` task token may submit only when that authenticated task belongs to the minutes issue and matches its agent; authorship records the agent, not the credential owner's member ID. Cloud-node `mcn_` credentials cannot submit. All enable/readiness/release/review/publish/NAS-export/retry commands reject machine credentials. Do not change credentials to bypass 403; ask the authorized human to act through their own interface. Review authority follows the version's `reviewer_id`, independently of the Review Issue's mutable assignee. Only that reviewer may decide; that reviewer or a manager may publish. Only an explicit human-manager handover may replace a pending version's review assignment.

The response includes `minutes_issue`, `versions[].review_issue`, fixed content and hash, submission key, author, review feedback, review/publication times and actors, `current_version_id`, `published_version_id`, readiness and release facts, and `can_manage/can_submit/can_review/can_publish` hints. Every command rechecks authorization. Realtime changes use `cockpit:changed` with scope `meeting_workflow` and the meeting ID; clients refetch the workflow and affected issue/board projections.

Formal workflow history prevents individual meeting/issue deletion, unlinking owned work and whole-board import/restore. The board read exposes `has_meeting_workflows` for restore UI. Deleting the entire owned workspace explicitly removes this history. Enabling a package makes legacy meeting `minutes/decisions/actions` text read-only historical material; it does not turn those strings into published versions. There is currently no package cancellation command. Text versions are stored in the database. A configured server can export a fixed published version to NAS as described in [nas-export.md](nas-export.md); general file synchronization, NAS watching, transcription, automatic action extraction and automatic release are not implemented by this workflow.

### Reviewer handover

If the designated reviewer leaves, a human package creator or workspace owner/admin can POST `.../workflow/reviewer` with `expected_revision`, a UUID `handoff_key`, the replacement's `reviewer_id`, and a nonempty `reason` (trimmed, at most 16000 bytes). The replacement must be a different current member. Machine credentials and ordinary members cannot transfer formal authority.

For a pending current version, the command creates a new human Review Issue, cancels the previous Review Issue and changes the version's current reviewer and review-issue pointers in one transaction. The version ID, number, text, hash, submission key, author and pending decision stay intact. The old issue continues to be protected against deletion, unlinking, purpose removal, adoption and agent execution, even if someone edits its ordinary status. The previous reviewer loses formal authority; ordinary reassignment cannot restore it. Handover never fabricates approval, rejection or publication.

Before the first submission, or after the current review has a conclusion, handover only changes the default reviewer for future submissions. It creates no review issue and leaves the historical reviewer, decision and publication unchanged. Distinguish the package default from the current version's reviewer. The read model adds `can_reassign_reviewer` and `reviewer_handoffs`; each history entry preserves `handoff_key`, `from_reviewer_id`, `to_reviewer_id`, `reason`, `created_by`, `created_at`, resulting `revision`, and nullable `version_id`, `from_review_issue`, `to_review_issue` cards (all three null for a future-default change). Optional `*_name` fields come from a batched lookup of recorded identities, include departed members and reflect current display names, not historical snapshots or authority.

Reuse the exact key, observed revision, target and reason after an uncertain network result. A matching historical record confirms the command even if a later handover has already changed the reviewer again; it does not move the reviewer back. Conflicting reuse returns 409. Never rotate the key and blindly retry an uncertain command. Approval racing with handover must reconcile the new revision/authority before another write. This command does not change workspace removal/leave permissions or invite former members back.

### Workflow CLI

All commands return JSON and use the configured workspace; meeting and version arguments are UUIDs. Start with `multica cockpit meeting workflow show <meeting-id>`.

```sh
multica cockpit meeting workflow enable <meeting-id> --reviewer-id <user-uuid>
multica cockpit meeting workflow ready <meeting-id> --revision <n> --ended --materials-ready
multica cockpit meeting workflow release <meeting-id> --revision <n>
multica cockpit meeting workflow submit <meeting-id> --revision <n> --submission-key <uuid> --content-file ./minutes.md
multica cockpit meeting workflow review <meeting-id> <version-id> --revision <n> --decision changes_requested --feedback 'Add the acceptance boundary.'
multica cockpit meeting workflow publish <meeting-id> <version-id> --revision <n>
multica cockpit meeting workflow reassign-reviewer <meeting-id> --revision <n> --handoff-key <uuid> --reviewer-id <user-uuid> --reason 'Review responsibility changed.'
```

Fetch the new revision between commands. `ready` requires at least one fact; `ready` and `release` are legacy fact/dispatch commands, not the current creation/submission flow. For explicit reversible occurrence corrections use the lifecycle command described in [meeting-lifecycle.md](meeting-lifecycle.md); do not insert confirmation-end steps into the recording stage. `enable` accepts optional `--project-id`, `--module-id`, `--node-id`, and the paired `--assignee-type/--assignee-id`; explicitly empty project/module flags clear the board defaults. To adopt, use `--existing-issue-id` instead of project/module/assignee flags, and an explicit `--node-id` remains allowed; enable has no revision flag. For submission, keep the UUID and exact UTF-8 file for a network retry. Review accepts `approved|changes_requested|rejected`; feedback is required for the last two. NAS flags and receipts are in [nas-export.md](nas-export.md).

## Meeting folder, archive and destination

Where the task and the folder go is board configuration, not code: `meeting_project_id`, `meeting_module_id`, `meeting_node_id` and `meeting_dir` on the cockpit row, set through `PATCH /api/cockpit` or remembered by a provision. `meeting_node_id` is the archive work item — on a reconciled board an L3 row under the module row (the meeting-materials work item): its folder holds the material and its `code` opens the meeting task's title. A meeting links only to a project row, a module row, or a work item row; a fourth level or deeper is refused with `400` (`meetings can only link to project, module, or work item rows`) by the whole-set link write, the single-link write, and meeting creation with `node_id`.

Meeting folders are never created implicitly by walking a folder chain. Creation and repair run through the meeting's persistent directory plan inside a configured `prepare_subpaths` scope; without a configured scope, `provision` and `import` answer `dir_error_code: prepare_not_configured` and create no folder. A missing root does not identify the storage failure or authorize a replacement root. For local internal-disk storage, verify exact binding, ownership, permissions and containment before preparing the root, then retry; never substitute another root. Read [meeting-directory.md](meeting-directory.md) and [directory-operations.md](directory-operations.md).

The meeting directory is the delivery folder of the issues linked to the meeting as `task`, `preparation`, `support`, `minutes` or `review`; `action`, `delivery`, `reference` and unclassified links keep their own filing folder, and so does an issue whose meetings are bound to different directories. Its persistent copy does not replace Issue attachments or `## Output` rules.

`GET .../meetings/scan` reads the archive folder and reports each sub-folder with the meeting already recording it (`meeting_id`, empty when none) and what its NAME gives up — `code`, `meet_date`, `parties`, `title`, all guesses. The folder is always the board's own; the endpoint takes no path. `POST .../meetings/import` turns chosen folders into rows with `detected: true` and `nas_dir` set to the folder; a folder that has gone, is already recorded, or resolves outside the archive folder is reported in `skipped` rather than failing the batch. `create_task` defaults to false there: those meetings have already been held. Neither has a CLI yet.

## Meeting archive path

The board's `meeting_dir` and each meeting's `nas_dir` are authoritative for where meeting material lives; never reconstruct a path from the platform module's display name. A folder name may have no space; a near-duplicate with a space was a historical duplicate in some boards and must not be written, recreated, or used as an alternative delivery location. Check the actual binding before provisioning or filing material, and reconcile any disagreement first.

When the board has not confirmed `meeting_dir`, the server proposes the path from stored names, never by matching titles against the disk: the module segment is `module.directory_name` (or its L2 `directory_name`), and the segment for an L3 archive work item is that row's `directory_name`. Only when a stored name is absent does it compute the share-style name from the code and title. A stored name that is not a single safe path segment (for example one containing `/`, `\`, or `..`) is reported as an error instead of being silently rewritten. A project row or the module row itself contributes no segment.

## Project, module and work-item rows

The plan is exactly three levels: an L1 row represents a workspace project, an L2 row a module, and an L3 row a work item. `project_id`/`module_id` record that relationship and travel on nodes, authored imports and saved snapshots; the plan skeleton and the reconcile pass keep one row per project and one per module. Duplicate bindings return 409, and a module must belong to the row's inherited project.

`kind` on a plan read answers which level a row is. On L1/L2 rows `name` is a projection of `project.title`/`module.title`: the read returns the live title, and editing the row does not rename the project. Rename the project or the module instead. Only L3 rows carry a name of their own, and only L3 rows accept new work: an issue is filed on at most one of them.

Rows created before the migration may still be unbound grouping rows or workstream L1s; `multica cockpit reconcile` is the one-time pass that binds them and merges display groups. Until it runs, an unbound row keeps its own name and resolves scope through the parent UUID chain.

For node create/update, an omitted field keeps its value on update; null or an empty string clears it. Setting `module_id` without `project_id` resolves the module's project. An explicitly supplied project must match. To remove a module binding, clear BOTH fields. Clearing only the module leaves an explicit project binding and may conflict with the project's existing bound row.

Within a board, one project-only row may bind each project, and one module row may bind each module. An explicit project/module binding cannot sit below another module binding. Reparenting checks all bound descendants through any unbound grouping rows; conflicting ancestry returns 400 and rolls back the whole edit. CLI node create/update accept `--project-id <uuid>` and `--module-id <uuid>`; `--project-id "" --module-id ""` removes the explicit binding.

Once the plan is reconciled, structure writes go through the level they belong to:

| action | endpoint / CLI | who |
| --- | --- | --- |
| create a work item | `POST /api/cockpit/work-items` · `work-item create --module <code-or-id> --name ... [--after] [--creation-key]` | human and machine |
| create structure | module/project APIs only; the generic node create accepts work-item-shaped rows only on a reconciled board | human |
| rename a work item | `PATCH /api/cockpit/nodes/{id}` · `work-item rename` | human only |
| move a work item | same PATCH with `parent_id` · `work-item move --to <module-row>` | human only |
| delete a work item | `DELETE /api/cockpit/nodes/{id}` · `work-item delete` | human; a machine only when nothing is filed under it |
| renumber children | `POST /api/cockpit/nodes/{id}/renumber` · `work-item renumber` | human only; direct children are renumbered, descendants only take the new prefix |
| delete a module / project | `DELETE /api/modules/{id}` · `DELETE /api/projects/{id}` | owner/admin; removes the plan rows under it |

A work item's parent must be a module row; project and module rows cannot change parent, and the node delete refuses them. A code only changes through a cross-module move or a renumber: a hand-written code on node create must be the parent's code plus a two-digit tail, and PATCHing a code returns 400. Moving across modules gives the work item the destination's next number, and the old number is never handed out again. Before the reconcile these writes return 409 — its codes are still provisional.

Deleting a module or project removes its plan rows with their payments, milestones, meeting links and pending changes; a single work-item delete clears its payments and milestones too. Issues keep their rows and lose only the filing. Full storage and deletion semantics are in [board-mechanics.md](board-mechanics.md).

## Import protection

Once a board carries work-item filings, meeting actions, meeting preparation records, directory workspace history, input references or minutes links, whole-board import and snapshot restore return 409 with that blocker's own reason: those operations rebuild node UUIDs and would break stable references. Edit existing nodes instead; snapshots can still be saved and inspected. Importing a binding document into a currently unbound board validates the resources and final tree before committing. There is no name-based migration.

## Field semantics

- A write is a partial update: only the keys present in the JSON body are written, and every other column keeps its value. Sending a date key as `null` or `""` clears it; leaving the key out entirely leaves it unchanged. `budget_amount` behaves the same way with `null`.
- `progress` is a stored number 0-100; fractional values such as `62.5` are accepted. A work item that files primary issues shows their completion ratio instead (cancelled issues leave the denominator), and the stored value is only the fallback for a work item with none — do not propose it there. The read endpoints (`node get`, the plan read) still return the stored value, so it can differ from what the board shows: for a work item with primary issues the board's figure is `task_counts` done ÷ (primary_total − closed). Judge drift against that ratio, not the stored number; the server does not derive it. L1/L2 rows are rolled up from their work items and are read-only on the board. Anything outside 0-100 is rejected with 400 rather than clamped.
- Codes are outline numbers — L1 `04`, L2 `04.01`, L3 `04.01.03`. A node created before that rule may still wear `L3-01-08`; the reconcile pass rewrites it to the outline number the gantt already showed.
- A `code` is spent the moment it is handed out: creating a node records it in the board's ledger, and so does renaming one. The ledger is never cleared — deleting a row does not free its number — and a spent code handed to `POST /nodes` or to a rename comes back as 409. Imports and snapshot restores are the one exception: rebuilding a board replays its own codes, so the gate stays open there (the replayed codes still join the ledger). `GET /nodes/next-code` previews the number a direction would hand out next, ledger included: the separator mirrors the direction's own code (dotted parents such as `01.03` continue dotted as `01.03.06`, others keep the `PARENT-NN` shape), and the number steps past the rows currently under the direction as well as every spent code. The CLI form `multica cockpit node next-code <parent-uuid>` requires the parent UUID; only the HTTP read may omit `parent_id` for a root code.
- Amounts are tracked in 万元 and keep six decimal places server-side (0.000001 万 = 0.01 元, so 分 survives), travelling as plain JSON numbers, so a value read back may carry more precision than it was sent with.
- The Finance tab is a projection of instalments, one row per payment. Every listed payment contributes its own amount and date; execution status only classifies it as paid or unpaid. A budget without instalments does not create a spend row, and a task's budget is not used as its payment total. The Overview's 2026 total, paid/unpaid subsets, module table and monthly chart include only instalments dated in 2026. Its separate three-year total includes 2026-2028. Task budgets never form a separate financial total.

## Import document

```json
{
  "title": "AI+医药数据平台驾驶舱",
  "goal_title": "端到端技术贯通 Demo",
  "goal_date": "2026-12-31",
  "basis": "BIO-314《六模块项目管理总表》",
  "nodes": [
    {
      "code": "01", "project_id": "<project-uuid>", "name": "高质量数据集",
      "color": "#2563eb", "owner": "李青娇", "position": 0
    },
    {
      "code": "01.01", "parent_code": "01", "module_id": "<module-uuid>",
      "name": "数据采集", "position": 0
    },
    {
      "code": "01.01.08", "parent_code": "01.01", "name": "协议签署",
      "start_date": "2026-09-05", "end_date": "2026-09-20",
      "status": "未开始", "progress": 0, "budget_amount": 30,
      "payments": [{"label": "第1笔", "pay_date": "2026-09-05", "amount": 15}],
      "issue_ids": ["BIO-314"]
    }
  ],
  "milestones": [
    {"name": "验收", "plan_date": "2026-11-30", "status": "前置准备", "node_code": "01"}
  ],
  "meetings": [
    {
      "title": "20260901-01 复星医药×华大基因 周例会", "code": "20260901-01",
      "meet_date": "2026-09-01", "start_time": "10:00", "end_time": "11:00",
      "kind": "例会", "parties": "复星医药、华大基因", "organizer": "杨涛",
      "issue_ids": ["BIO-314"], "task_issue_id": "BIO-314", "detected": false,
      "issue_roles": {"BIO-314": ["minutes", "review"]},
      "node_codes": ["01.01.08"]
    }
  ]
}
```

The whole document commits in one transaction: a bad `parent_code`, a duplicate `code` or an unparseable date rejects it entirely and leaves the previous board untouched.

Once a row carries `project_id` or `module_id`, its `name` is ignored on read — the plan shows the project/module title. Keep the name in the document for authored boards that are not bound yet, and rename the project or module rather than the row afterwards.
