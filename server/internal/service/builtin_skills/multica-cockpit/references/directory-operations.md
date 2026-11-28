# Meeting directory operations

Meeting directory preparation has its own persistent plan, per-step grants,
and attempt receipts. Fixed minutes NAS export is a separate operation; see
[nas-export.md](nas-export.md). The workspace contact book is not a directory
operation — its reads, writes and compact receipts are in
[board-mechanics.md](board-mechanics.md). For the bounded directory commands and exact-key
recovery, read [meeting-directory.md](meeting-directory.md).

`GET /api/cockpit/meetings/destination` previews a configured destination.
`GET /api/cockpit/meetings/scan` reads existing archive folders.
`POST /api/cockpit/meetings/import` registers selected folders and returns
independent directory results. `POST /api/cockpit/meetings/{meetingId}/provision`
retains its interface and optional legacy task behavior, but directory writes
use the same persistent plan/executor. Work-package meetings use `create_task:false`.
A directory failure never requires creating a second meeting or Issue.

Project or board destinations propose paths; they do not grant filesystem
write permission. The workspace's configured storage root must explicitly list
`prepare_subpaths` (at most 32; empty by default). Export permission does not
enable preparation. Roots and permitted boundaries must already exist. A preview
fixes the root, target and at most 32 ordered steps; confirmation never runs an
Agent or creates the optional legacy task itself.

Darwin/Linux pin directory descriptors and root identity, reject symlink
components and file conflicts, and confirm each step independently. Other
platforms refuse unsafe path-based writes. Existing files and partial folders
are never renamed, overwritten, rolled back or automatically deleted.
`created` means that attempt performed mkdir; `observed_existing` means only
that the exact directory was verified. Neither proves permanent storage availability.

Provision returns independent `task_error` and `dir_error` outcomes.
`dir_created:true` confirms only the base directory; nonempty `dir_error` means
remaining preparation is incomplete. Retry the retained operation and inspect
its exact attempts. A new root configuration or external binding revision
requires explicit reauthorization of the selected unfinished steps. A successful
base's own binding update does not invalidate its sibling steps.

A human confirmation records that member. A task token can authorize deterministic
steps only through its current Run, Agent, preparation Issue and originating
member's permissions. It never becomes a human confirmation. An accepted plan
survives normal source-Run completion; current responsibility, permissions,
meeting cancellation and exact per-step grants still govern continuation.
A subsequent valid Run may explicitly recover the same Agent/Issue/member tuple.
Legacy natural reuse also requires that exact Agent/source Issue/originator; an
unfinished plan must still have the same responsible member. A terminal source
Run does not block this existing grant, while a new repair needs full new authorization.
Public and retry previews check the current principal before any filesystem
inspection; retry also requires the plan's current responsible principal.
Legacy reuse first matches the retained source and fixed target; terminal-Run
continuation still requires a valid task token, current originating membership
and Agent invocation permission. A refused principal performs no filesystem I/O.
Cloud credentials without a concrete task can only read existing plans.
Pause or abandon prevents future attempts; in-flight I/O may finish and is
recorded without reviving the plan. Human claim creates an explicit new grant.

These boundaries do not replace filesystem or storage-account permissions, or isolate two workspaces
whose administrators deliberately configure the same physical directory.
