# Workspaces

A workspace is the top-level boundary for membership, roles and shared settings. Most workspace writes are
human-only; read first, then report what a person needs to change.

## Read

```bash
multica workspace list --output json
multica workspace get [<workspace-id|slug|prefix>] --output json
multica workspace member list [<workspace-id|slug|prefix>] --output json
```

`workspace get` returns `discoverable` and the `settings` object. `settings.nas_enabled` decides whether the
product exposes NAS surfaces for this workspace. When it is `false`, new meetings are created without a
directory, and folder scan, directory columns, delivery paths and NAS minutes export are hidden. A legacy
`nas_dir` or `collab_path` may still be present and readable; read it, but never promise or invent a new NAS
path. A workspace owner or admin enables **NAS shared directory** in Settings → General → Workspace access.

`discoverable` only controls whether signed-in people can find the workspace and request to join. It changes
nothing about existing members or task access.

## Human-only writes

These commands change who belongs to the workspace or what it allows, and are refused for agent and task
credentials. Do not retry, substitute credentials or emulate them over HTTP — report the needed human action.

```bash
multica workspace update [<workspace-id|slug|prefix>] --discoverable true|false --nas-enabled true|false
multica workspace leave
multica workspace transfer-ownership <member-id-or-email> [--demote-to admin|member]
multica workspace member role <member-id-or-email> --role owner|admin|member
multica workspace member remove <member-id-or-email>
multica workspace join-requests list [--status pending|all] --output json
multica workspace join-requests approve <request-id> [--role member|admin] [--note ...]
multica workspace join-requests reject <request-id> [--note ...]
```

- `--nas-enabled` merges `settings.nas_enabled`; sending it alone keeps the rest of `settings`.
- `transfer-ownership` is atomic and owner-only. The target must be a non-guest member, and the caller becomes
  `admin` (default) or `member`; the workspace always keeps an owner.
- `leave` removes the caller's own membership. The last owner must transfer ownership first.
- Join-request decisions add or refuse an applicant; deciding a request that is no longer pending returns 409,
  so reload instead of retrying.
