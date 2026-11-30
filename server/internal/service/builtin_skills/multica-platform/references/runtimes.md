# Runtimes and repos

A runtime is the execution target behind an agent. A daemon owns local runtime
processes and claims queued tasks from the server.

- [Core model](#core-model)
- [CLI](#cli)
- [Task CLI boundary](#task-cli-boundary)
- [Debugging an agent that did not run](#debugging-an-agent-that-did-not-run)
- [Repos](#repos)

## Core model

The chain is:

1. a user action creates or updates a queued task;
2. the task points at an agent and runtime;
3. the server wakes the runtime over the daemon websocket when possible;
4. the daemon polls and claims the task;
5. the server returns task context, repos, project resources, prior
   session/workdir hints, and a task token;
6. the daemon prepares a workdir and launches the provider CLI;
7. `multica repo checkout` talks to the local daemon, not directly to GitHub.

## CLI

### Star sign-in on a local user's CLI

When the deployment enables Star (星舵) sign-in, an ordinary local user's
`multica login` opens the existing browser consent page. Use the configured
native account method or optional Star OIDC sign-in, then authorize the CLI as
the intended native Multica account. A private local deployment may use an
assigned personal login code: it is reusable, and the login page sends no email
for that account. Never put the code in skills, prompts or CLI configuration.
Use a separate
named profile for each deployment and verify the selected workspace before
writes. Do not copy identity-provider tokens into CLI configuration or prompts.
The browser session and CLI PAT keep their native independent lifetimes;
browser logout does not revoke a CLI PAT. This changes no daemon task identity
rules below: a daemon-managed task must use its injected credential, not log in
with a personal account.

For a single-owner OpenClaw deployment, its operator can supply a launcher that
passes explicit `--profile`, `--server-url` and `--workspace-id` flags to the
native CLI. There is no `MULTICA_PROFILE` environment fallback. Verify the
selected identity with `user profile get --output json` and the selected
workspace before work; do not fall back to another instance's host profile.
The `/auth/openclaw` web entry is for the configured human owner only, not a
machine-credential exchange. It uses OpenClaw's native owner device pairing;
Multica PATs cannot be used as Gateway tokens.

In explicit `MULTICA_SINGLE_OWNER=true` deployments, the private launcher may
set `singleOwner: true` before an owner exists. After local account setup, the
existing native human session can open `/api/local-dashboard` immediately;
CLI consent and a CLI PAT are not prerequisites. Every launch resolves the
current `single_owner_account` owner and still enforces local origin, human
identity, session revocation and the one-time native Gateway bootstrap.
Ordinary multi-user and Star OIDC launchers still require their configured owner.

```bash
multica runtime list --output json
multica runtime usage <runtime-id> --output json
multica runtime activity <runtime-id> --output json
multica runtime rename <runtime-id> <name>
multica runtime concurrency <runtime-id> <limit|none>
multica runtime update <runtime-id> --target-version <version> --output json
multica runtime delete <runtime-id>
multica repo checkout <url>
multica repo checkout <url> --ref <branch-or-sha>
multica repo checkout <url> --fresh
```

Runtime and repo commands affect active agent execution. Do not restart daemons,
update runtimes, or check out arbitrary repos just to test.

`runtime rename <runtime-id> ""` clears a custom display name; add `--machine` to
apply the name to every runtime on the same machine. `runtime concurrency` caps
in-progress runs across every agent bound to that runtime (1–50) while each
agent's own limit still applies; pass `none` to remove the cap. Both are writes
to the runtime's own configuration, not to agent records.

`runtime usage` reports what the provider CLI reported. Claude and CodeBuddy
usage prefers the CLI's final per-model totals. If a run ends without usable
final usage, Multica can recover only main-loop input and cache tokens: split
assistant events with the same response ID count once. Output tokens stay zero
when no final count is available; that does not establish that the model
produced no output. Subagent totals require final per-model usage. Streams that
omit response IDs retain best-effort per-event input/cache accounting. These
fallback figures can be incomplete; use the provider's billing records for
actual charges. This correction applies to new runs, not historical usage rows.

`runtime update` and `runtime delete` are writes. Starting a runtime update is
limited to its owner or a workspace owner/admin; the original initiator may keep
polling that specific in-flight request if their admin role changes.

`runtime delete` removes a runtime registration; if active agents are still
bound, it refuses unless the user explicitly passes `--cascade`, which unbinds
those agents and cancels their queued/running tasks before deleting the runtime.
Unbinding keeps the agents and everything they own — instructions, skills,
chats, labels, channel installations, autopilots and task history — and only
clears the agent's runtime binding; an unbound agent cannot run until it is
bound again (`multica agent update <id> --runtime-id <runtime-id>`), and every
trigger path refuses it with `agent_runtime_required`.

`repo checkout` creates a dedicated branch in the task working directory. Most
runtimes use a linked worktree; Linux and Windows Codex use task-local Git
metadata so a task can stage and commit without making the shared repository
cache writable.

Running `repo checkout` again where the repository is already checked out
(the same task, a follow-up turn, or a reused workdir) never silently discards
work:

- a checkout with uncommitted changes, untracked files, or commits that no
  remote ref reaches is kept exactly as it is — no reset, clean, branch switch,
  or branch deletion — and only its remote refs are fetched;
- a checkout already on the current task's branch is treated as done, and only
  its remote refs are fetched;
- a clean checkout with nothing unpushed on some other branch still moves to a
  new branch from the latest default branch (or `--ref`).

When a checkout is kept, the command says so and reports its branch and how
many uncommitted files and unpushed commits it holds. `--fresh` discards the
existing checkout's uncommitted changes and untracked files and starts over on
a new branch from the latest default branch (or `--ref`). It deletes no branch
holding unpushed commits, so those commits stay on the old branch:

- with task-local Git metadata, the old branch stays in the checkout, including
  when `--fresh` replaces a linked worktree left by an older daemon;
- with a linked worktree, the old branch lives in the daemon's shared
  repository cache, whose periodic cleanup drops `agent/*` branches that no
  checkout has checked out.

Push any commits you still need before using `--fresh`. This needs a daemon
that includes the change; older daemons always start over.

`repo checkout` requires both `MULTICA_DAEMON_PORT` and the injected task-scoped
`MULTICA_TOKEN`; it is intended to run inside the active daemon task and from
that task's workdir (or a descendant). The local daemon authenticates the token
against its active-task registry, derives workspace/task/agent identity itself,
and rejects a caller-supplied workdir outside that task. If either variable is
absent, you are not in the normal agent checkout path. When a project
`github_repo` resource has `resource_ref.ref`, `repo checkout <url>` uses that
ref by default for the current task; an explicit
`repo checkout <url> --ref <branch-or-sha>` overrides it.

## Task CLI boundary

The daemon injects a task-scoped `mat_` credential for Multica API commands and
a private task-local Multica configuration root. Inside that managed task
context:

- API commands such as `issue list`, `issue get`, and `issue runs` use the
  injected task identity and never fall back to the daemon Owner's saved Multica
  profile.
- `config show` and `config set` operate only on task-local Multica state. A
  missing task config root fails closed.
- `auth status` may verify the task identity but omits all token material from
  its output.
- `daemon status` and `daemon disk-usage` report on the runtime hosting this
  task: `status` probes the daemon-injected health port, and `disk-usage` scans
  the daemon-injected workspaces root. Both refuse `--profile`, `disk-usage`
  also refuses `--all-profiles` and `--workspaces-root`, and its STATUS column
  stays blank because filling it would spend the Owner's credential.
- Human/local profile and daemon commands — including `login`, `logout`,
  `setup`, `update`, `workspace switch`, local runtime profile path mutation,
  `daemon start` / `stop` / `restart`, `daemon logs`, and
  `daemon probe-runtimes` — are unavailable. `daemon stop` in particular would
  terminate the daemon running this task and every sibling task on it, and
  `update` (or manually copying/re-signing host `multica` binaries under
  `~/Applications/` or `.app` bundles) breaks host code signatures and OS
  permissions. If a required CLI command or flag is missing, stop and report
  the version mismatch to a human operator instead of mutating host binaries.

`MULTICA_DAEMON_PORT` alone is a weak, defense-in-depth signal for task-safe API
and profile resolution, not task identity for human/local command rejection.
Genuine tasks also carry `MULTICA_AGENT_ID` / `MULTICA_TASK_ID`,
`MULTICA_TASK_CONFIG_ROOT`, or a daemon-managed workdir marker. When the port is
the only signal, `daemon status` uses the selected host profile's derived health
port; ordinary API and profile-resolving commands still fail closed. Host
operators should not export `MULTICA_DAEMON_PORT`; the daemon derives its host
health port from the selected profile and injects the variable into tasks
itself.

The daemon still preserves the real `HOME` and XDG variables for provider tools
such as `gh`, `aws`, `kubectl`, and npm. This is CLI resolution hardening, not
hard filesystem confidentiality: a process under the same OS user can still open
an explicitly known Owner path. Dedicated Unix users, containers, VMs, or an
equivalent OS boundary are required for that stronger isolation.

## Debugging an agent that did not run

Check in this order:

1. Was a task supposed to be created? Inspect issue/comment/autopilot context.
2. Is the assignee an agent or squad? A squad routes to its leader.
3. Is the agent archived or bound to a runtime the actor cannot use?
4. Is the runtime online? `multica runtime list --output json`.
5. Did the daemon heartbeat recently? Runtime `last_seen_at` is the visible clue.
6. Did the task get claimed or is it stuck pending/running/waiting for local directory?
7. If repo checkout failed, classify it after checking whether repo context was
   present in the task/project context.

Claude 托管任务默认直接提供工具定义（任务级 `ENABLE_TOOL_SEARCH=false`），避免兼容端点的延迟发现问题；不修改宿主全局配置或工具权限。若 agent 声称没有执行工具，请由宿主操作员核对 daemon 的 `claude initialized` 日志：`bash_tool=available` 仅代表 CLI 已注册 Bash，`missing` 表示已报告清单中缺少 Bash，`unknown` 表示未获得有效清单。再核对实际 `Bash` 调用及工具结果，不能仅凭 agent 的文字判断或自动放宽权限。

## Repos

The runtime brief lists repos available to this task. Treat that list as the
authority for agent checkout unless the user explicitly asks to bind a new
project resource.

Workspace repos and project resources are not the same thing:

- workspace repo metadata can appear in workspace context;
- `github_repo` project resources are durable project context and can affect
  future tasks; optional `resource_ref.ref` pins the default checkout ref for
  tasks in that project;
- `local_directory` resources point at a path owned by a daemon and carry
  local-machine assumptions.

Do not add a project resource just because `repo checkout` failed. First
determine whether the user asked for durable project context or just a task
checkout.
## Built-in skill delivery

Platform and cockpit contracts are delivered to ordinary workers and Mika.
The onboarding procedure is delivered only to Mika, identified by the product
system key; its activation still requires the actual product onboarding kickoff.
An external personal assistant may receive the platform and cockpit contracts
through its own host adapter. Its personal memory and owner-only methods do not
become worker instructions. Product releases retain content hashes and role
scopes for each built-in skill; workspace-authored notes remain separate.

## Qoder Cloud Agents bridge (PoC)

A server-hosted `qoder-runtime` service can register the `qoder_cloud` provider.
Bind a Multica agent to the runtime and set its `runtime_config.qoder_agent_id` to the ID of the selected agent in Qoder Cloud Agents. The Web/Desktop agent creation form and runtime configuration tab provide a name-based agent picker.
The bridge executes issue runs through Qoder's managed session API; it does not
run a local coding-agent CLI. Model, tools, skills and credentials are configured
on Qoder. Local-directory resources and Multica execution overrides are rejected.

Each run's session ID is pinned to the Multica run. A follow-up run on the same
issue continues the agent's previous session when it is idle; otherwise a fresh
session starts. The prompt asks the agent to push a `multica/<identifier>-<slug>`
branch and prefix the pull request title with the issue identifier, so the GitHub
integration links the pull request. The service needs persistent state for
restart recovery. Cancel from Multica to stop remote
work; stopping the bridge process alone leaves remote execution running. Do not
use `runtime update` to upgrade the bridge: deploy its binary through its service
manager. For setup and recovery, consult the Qoder Cloud Agents section of the
Multica runtime documentation or ask the deployment administrator.

The bridge registers `runtime_mode=cloud`. Other daemons may omit
`runtimes[].runtime_mode` to retain local registration; custom CLI profiles
remain local. `qoder-runtime --config <private-config.json> --check` verifies
workspace and Qoder resource access without starting execution.

Daemon `/tasks/{taskId}/messages` requests may include an `idempotency_key`
(maximum 512 bytes) per message. Keys are scoped to a run: repeated keys retain
the first persisted payload and do not rebroadcast it. Omitted keys preserve
append-only behavior. The Qoder bridge uses its remote event IDs as these keys.

Qoder Cloud bridge repository runs require `github_token_files` in its private JSON configuration, mapping each GitHub repository URL to a 0600 token file. Credentials are injected only into session creation requests, never into prompts or recovery state. Managed connections also support repository credential configuration in the runtime dialog.

Workspace admins may also configure one managed Qoder Cloud Agents connection in **Runtimes →
Add → Cloud services → Qoder Cloud Agents** (web and desktop). The server prerequisite is
`MULTICA_VCS_SECRET_KEY`. The server
supervises the bridge, encrypts credentials in the database, and supports idle
stop/restart. Active tasks must finish or be cancelled before configuration
changes. `GET/PUT /api/workspaces/{id}/qoder`, `POST .../qoder/check`, and
`POST .../qoder/stop` expose this flow; writes/checks are admin-only and no
credential plaintext is returned. Blank secrets retain saved values; an empty
`github_tokens` object removes all repository credentials. `max_concurrency`
(1–10, default 3) bounds simultaneous runs, with extra tasks queued in Multica;
`run_timeout_minutes` (5–240, default 60) bounds each run. `GET` also reports
`active_runs` and `queued_runs`.


Managed runtimes store a Qoder personal access token (PAT) and the selected environment. Entering a PAT loads
available environments automatically; a single environment is selected by default.
`POST .../qoder/environments` lists environments using an entered or saved PAT
(admin-only). `GET .../qoder/agents` lists names and IDs using the saved PAT for
workspace members. Lists exclude archived resources. Each Multica agent stores its
own `runtime_config.qoder_agent_id`; each run uses that association and the
shared runtime's environment. An optional `runtime_config.repository`
(`{"url": "https://github.com/owner/repo", "ref": "main"}`) is mounted when the
issue's project binds no repository; the workspace's only repository is the last
fallback when the connection holds its credential. Qoder Cloud Agents model/tool/skill
management remains in Qoder.
