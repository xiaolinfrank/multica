# Delivery Folder

Where a deliverable goes. One rule decides it, and it is not a folder per issue.

## Issues own no folder

Never create a per-issue or per-task subdirectory. The delivery folder is the folder of the work item the
issue is filed under, else its module, else the project root — or, for meeting work, the meeting's folder.
The platform resolves it; you write into the resolved path.

```text
meeting role task|preparation|support|minutes|review  →  <meeting nas_dir>
filed under a work item   →  <collab_path>/<module directory_name>/<work_item_directory>/
filed under a module only →  <collab_path>/<module directory_name>/
no module                 →  <collab_path>/
```

A meeting folder wins only when **all** bound meetings agree. Meetings bound to different folders drop the
meeting binding and fall back to the filing chain. The roles `action`, `delivery` and `reference` do not move
the folder — they stay on the filing chain — and legacy `role="task"` behaves like `task`.

## Stable bindings, not titles

Modules and work items store a stable relative `directory_name` (`04.01确权线`,
`02.02.06MVP产品开发与场景验证`). Never derive the folder from a display title: renaming a module or work item
renames its folder with the row, renumbering renames it too, and a delete never deletes the folder or its
files. Re-filing an issue moves no files. Only the project carries the absolute `collab_path`; a module or
work item is one relative folder inside it, not a second absolute root. A module or work item whose
`directory_name` is unset blocks the path — report that, never substitute a folder named after its title.

## Read the authoritative path

```bash
multica issue directory <id> --output json
multica issue directory <id> --ensure
```

`issue directory` is a newer fork command — probe `multica issue directory --help` first. Without it, read
`delivery_directory` / `delivery_directory_source` from `.multica/project/resources.json` in the task
context, or from the runtime brief. Do not guess from `project get` alone.

The JSON reports the absolute path, its `source` (`meeting` or `filing`) and a `status`. The plain read never
writes; `--ensure` creates a missing **filing** folder only, and never creates a meeting folder.

## Missing folders

- **Missing meeting folder** — never create it from an issue. Report it so the owner prepares it from the
  meeting (`multica cockpit meeting directory ...`), keep results in the workdir, and do not claim durable
  delivery.
- **Missing filing folder** — a missing folder does **not** automatically mean the NAS is unmounted. The
  standard single-owner deployment uses internal disk; shared storage is optional. Read `status`:
  `root_unavailable` means the configured root is not reachable on this host; `missing` means the root is
  there and only the subfolder is absent. Verify the exact bound path and containment, then create it — or
  let `--ensure` do it. Never substitute a nearby root or a title-based guess.
- **No folder resolved at all** — the issue has no project, no meeting and no usable binding. Report it as a
  missing prerequisite; do not invent a directory.
- **Folder present but not writable** — report the permission problem and keep the deliverable in the
  workdir; do not copy it to a different root to make the write succeed.

## Writing into it

The collaboration copy is **in addition to** `--attachment`, which is still the only way the file itself
reaches the reader and still requires a local copy inside the working directory. Write the file locally,
attach that copy, and also place the deliverable in the resolved folder.

- Follow the naming already in the folder; do not overwrite, rename or delete files you did not create.
- Scratch files, checkouts and working notes stay in the workdir — they are not deliverables.
- Reporting the path is plain text, never `file://` or a clickable link, and only when the surface you are
  answering on permits naming it. If the brief has a `## Output` policy, it decides.
- No resolved folder and no safe binding → report it instead of inventing one; an unresolved path is owner
  action, not an invitation to pick a plausible directory.
