---
name: multica-cli
description: "Use when an external local coding agent (Codex, Claude Code, Cursor, or similar) must operate BayClaw / Multica through the authenticated `multica` CLI instead of the hosted runtime: issues, team todos (`multica todo`), L3 work items, single and bulk ownership (`project/module/work_item`), the project cockpit (plan, overview, meetings, governance, payments, milestones), delivery folders, comments, mentions and `--steer`, dependencies and blockers, runs, PR links, docs, inbox, saved views, workflows, agents, squads, autopilots, local environments, skills and workspace state."
---

# Multica CLI (BayClaw)

Drive the local `multica` CLI. It is the source of truth and the only supported
write path. This skill teaches an external agent how to use it safely; it does
not grant permissions. Permissions come from the installed binary, the selected
profile and workspace, and the user's explicit approval to run a command.

Read this file, then open the one reference for the domain you are touching.

## Start Safely

### 1. Confirm the channel, then probe the capability

```bash
multica version --output json
multica auth status
multica config show
```

BayClaw is a **fork**. Its CLI carries BayClaw-specific surfaces (`cockpit`,
`todo`, `module`, `issue directory`, workspace governance
(`workspace transfer-ownership`, `join-requests`, `member role`,
`--discoverable`/`--nas-enabled`), `--work-item`, `--collab-path`, and batch
`--module`/`--work-item`) that upstream `multica-ai/multica` does not, alongside
newer surfaces (`doc`, `inbox`, `quick-action`, `--blocked-by`) absent from
older upstream binaries (such as Homebrew 0.10.0).

**Never run `multica update`. Never recommend an upstream tap upgrade on a
BayClaw setup. Never overwrite or ad-hoc `codesign` a host `.app` binary.** All
three resolve to upstream artifacts and replace the fork CLI, silently removing
three resolve to upstream artifacts and replace the fork CLI, silently removing
the BayClaw commands (`cockpit`, `module`, `issue directory`, workspace
governance, `--work-item`, `--collab-path`). A source build refuses
`multica update` anyway, and a daemon-managed task is refused too.

Do not gate on a numeric version floor: fork `git describe` builds and upstream
releases do not compare. Probe what you need:

```bash
multica cockpit --help
multica module --help
multica workspace --help
multica issue batch update --help
multica issue directory --help
```

If a BayClaw command or flag is absent, the binary on `PATH` is upstream or
stale. Stop and report the version/channel mismatch to the user; never emulate
the missing command with `curl`. A `-bayclaw.N` tag or a `-<n>-g<hash>` suffix
means a fork/source build, not a release you may upgrade.

### 2. Authenticate and select scope

If `multica auth status` reports no session, stop and let the user log in; do
not invent credentials:

```bash
multica login     # interactive auth + workspace setup
multica setup     # alternative: configure CLI, authenticate, start the daemon
```

Self-hosted HTTPS deployments with an internal CA use `ca_cert_file` (or
`MULTICA_CA_CERT_FILE`). BayClaw Desktop seeds it automatically when the build
bundles a root CA; set it manually with
`multica config set ca_cert_file <path>` otherwise.

Discover scope, then prefer explicit flags when the user names them:

```bash
multica workspace list --output json
multica workspace switch <workspace-id>
multica --profile <profile> --workspace-id <workspace-id> issue list --output json
```

### 3. Keep output parseable

Prefer `--output json` and parse it rather than scraping tables. JSON goes to
stdout; warnings, cursors and confirmations go to stderr. Never merge them
(`2>&1`) into a JSON parser — that turns a successful write into a fake failure
and invites a duplicate retry. Never print or store tokens, cookies, API keys or
CLI config secrets, and never call a private Multica HTTP API directly.

## External Agent Boundaries

An external agent gets no runtime brief. Before touching an issue, require or
derive:

- issue id or issue key, and the workspace/profile when more than one exists;
- the trigger comment id and parent thread, when replying;
- what is already true (read `issue get`, the linked work item, the delivery
  folder) rather than assuming it;
- explicit authorization for each write: comment, status, assignment, ownership,
  label/property, mention, run control, cockpit change.

If a write authorization is missing, ask. For read-only investigation, gather
JSON context and report what is still needed.

## Write Safety

**Files stay inside the working directory.** `--content-file`,
`--description-file` and `--attachment` reject paths outside the current
working directory, so a stale file from another run cannot be picked up. Write
the file where you are working — not `/tmp`, not a shared path.
`--allow-external-file` overrides this; use it only when the user pointed at
that exact outside path.

**Confirm before side effects.** Creating, updating, deleting, assigning,
commenting, mentioning, rerunning, cancelling, changing labels/properties or
publishing a cockpit change all mutate durable state or start paid agent runs.
If the user did not clearly ask for the write, propose it instead.

**Suppress unwanted runs with `--no-start`.** It exists on `issue update`,
`issue status`, `issue assign` and `issue batch update`. Handing off fresh work
→ omit it; recording in-flight or already-done state → pass it. By default a
status or assignment change can enqueue a new agent run.

**Know which commands need a human actor.** Agents are refused on direct
cockpit plan edits (`cockpit node update`, `work-item rename/move/renumber`),
`cockpit issue primary`, `reconcile --apply`, `directories fill`, formal
approvals/publications, governance apply/reject, and completing/reopening/promoting
a human todo (`todo complete|reopen|promote`) or creating `--private` todos. A
machine refusal is final: do not retry with another profile or a human token.

## Routing

| Open | When the task is about |
|---|---|
| [issues and ownership](references/issues-and-ownership.md) | Reading, creating and updating issues; the `project → module → work item → issue` tree; single and bulk ownership; sub-issues and stages; blockers; comments and `--steer`; search, timeline, wakeups; mentions; runs; PR links |
| [delivery folder](references/delivery-folder.md) | Where a deliverable goes: meeting folder vs filing chain, `issue directory`, missing folders, what never to create |
| [cockpit quickstart](references/cockpit-quickstart.md) | Plan reads, work items, filing issues into the board, meeting links and roles, governance proposals, payments, milestones, minutes workflow, reconcile/versions |
| [platform domains](references/platform-domains.md) | Team todos (`multica todo`), docs, inbox, saved views, workflows, local environments, quick actions, autopilots, agents, squads, skills, projects/modules, chat, runtimes |

A single-domain task needs one reference. A task that crosses domains needs
each domain it touches. Reading all four because you are unsure wastes the
context the task actually needs.

## Namespace Index

Older BayClaw builds hide `cockpit`, `doc` and `environment` from
`multica --help` (current builds list all 30); use this index to discover the
whole surface:

| Group | Namespace | What it owns |
|---|---|---|
| Core — issue loop | `issue` | get/list/search/create/update/status/assign/children/comment/label/property/metadata/subscriber/timeline/wakeup/reorder/edit-description/pull-requests/runs/usage/batch/delete/directory |
| Core — issue loop | `todo` | workspace team todos for humans: list/get/summary/create/update/complete/reopen/promote/delete with linked project/module/work-item/cockpit-node ownership |
| Core — issue loop | `inbox` | the runtime owner's notifications: list/count/read/archive/snooze |
| Core — issue loop | `issue-status` | custom status catalog (list/get/create/update/archive) |
| Core — plan | `project` | projects, resources, members, progress/overview/activity, archive/restore, `project workflow` |
| Core — plan | `module` | L2 modules, `--directory-name` folder binding |
| Core — plan | `workflow` | status workflows, step handoffs, `project workflow get/set` |
| Core — plan | `label` / `property` | workspace label catalog / typed property definitions |
| Core — plan | `view` | saved views and their issue pages |
| Core — work | `quick-action` | reusable prompts run against an issue |
| Core — work | `agent` / `squad` | agent definitions and `agent env`; squad roster, briefs, handoff |
| Core — work | `skill` | workspace skills: import, files, update by revision |
| Core — work | `autopilot` | scheduled/webhook automations, triggers, deliveries |
| Core — work | `chat` | chat history/thread and chat wakeups |
| Core — work | `repo` / `attachment` | repository checkout records / file attachments |
| Core — work | `workspace` | workspaces, members, invites, MCP servers |
| Cockpit | `cockpit` | project → module → work item board, meetings, governance, payments, milestones, versions, directories, inputs, artifacts |
| Docs | `doc` | workspace knowledge base: docs, folders, review comments, history |
| Runtime | `daemon` / `runtime` | local daemon lifecycle / runtimes, concurrency, rename |
| Environment | `environment` (`env`) | `.multica/environments.toml` servers: list/start/stop |
| Auth/config | `auth` / `login` / `setup` | session, interactive auth, first-run configuration |
| Auth/config | `config` / `user` / `version` / `update` | CLI config, current user, version, **do not run `update` on BayClaw** |

Every namespace also answers `multica <namespace> --help`; use it to confirm a
flag rather than guessing.

## When the CLI Cannot Do It

The CLI covers most of the platform, but a few operations are genuinely
Web-only: applying or rejecting cockpit governance proposals, archive
scan/import of meeting folders, the contact book, meeting provisioning, and
single-node directory sync. When the command you need does not exist:

1. say which commands you ran and exactly how they failed;
2. name the step that is left;
3. point the user at Multica Web to finish it.

A refused or failed command is a result to report, not a problem to route
around. Never close a CLI gap with `curl` or a private HTTP API, and never let a
partial run read as a completed one.
