# Board mechanics, versions, storage and contact book

The board is one record per workspace. These are the mechanics around it: which
edits freeze history, what deletion clears, where people's titles live and which
board-level fields the three summary cards override. Field-level write semantics
and the route table are in [cockpit.md](cockpit.md); realtime frames are in
[changes.md](changes.md).

## Board-level fields

```bash
multica cockpit update --goal-title "端到端技术贯通 Demo" --goal-date 2026-12-31
multica cockpit update --summary-overall "本周完成 …"
```

The three summary cards (`--summary-overall`, `--summary-next`,
`--summary-support`) override the board's automatic roll-up. Leave them empty
unless asked: an empty card derives from the tasks and stays correct on its
own. When verified facts contradict a filled card, say so and offer one dated
replacement — the card is a board-level field the agent may write after the
user confirms; the empty-card default itself is unchanged.

## Versions and snapshots

Imports and restores save the displaced board first; once history exists,
ordinary edits can leave an `auto` checkpoint after five minutes. Bound nodes
or meeting work packages block whole-board replacement to preserve stable
history.

```bash
multica cockpit version list                 # newest first, with ids
multica cockpit version save --label "评审前"
multica cockpit version restore <snapshot-id>   # owner/admin; saves the current board first
multica cockpit version delete <snapshot-id>    # owner/admin; removes one version from history
```

An import and a restore each freeze the outgoing board into a version snapshot
inside the same transaction, then replace it. A manual save does the same
without replacing anything. Ordinary edits (a node field, a payment, a
milestone, a meeting, board-level fields) do NOT snapshot one per edit —
instead, once the board has version history, an edit landing more than five
minutes after the newest snapshot (and actually changing the board) leaves an
`auto` checkpoint, so field-level churn cannot evict the milestone snapshots
from the keep window. A board with no history stays snapshot-free until an
import or a manual save creates the first entry. The list keeps the newest 50
per board; the UI collapses consecutive `auto` snapshots by the same actor into
one row.

A snapshot payload is an import document (the shape in [cockpit.md](cockpit.md)),
with issue links serialized as issue UUIDs. Restoring is an import of that
payload: the same single-transaction semantics, the same unknown-parent
rejection, the same "unresolvable issue references are skipped and reported"
behaviour. The three summary cards are carried by the payload — absent on an
authored import document (which leaves the board's cards alone), always present
on a snapshot (so a restore brings back exactly what was frozen). A snapshot's
versioned `plan_identity` and the read-only plan comparison are documented in
[surfaces.md](surfaces.md).

## Storage and deletion

The board is one record per workspace with seven collections hanging off it:
nodes, instalments, node-to-issue links, milestones, meetings, meeting-to-issue
links and meeting-to-work-item links. Deleting a node clears its own
instalments, its own issue links and its meeting links; deleting a meeting
clears both of its link sets. A node that still has children is refused with
409 rather than cascaded, so delete or reparent the children first.

Project and module deletion removes the plan rows (the L2 row and its work
items; the L1 row and its whole subtree) together with their payments,
milestones, meeting links and pending changes. Issues keep their rows: they
lose only the filing.

A meeting's folder on the shared storage is NEVER deleted with the meeting: it
may hold the only copy of the minutes.

## Workspace contact book

Who the people at a meeting ARE lives in the contact book (`GET/PUT/DELETE
/api/cockpit/directory`), not on the meeting: a person's `position` is resolved
from the book by (`party`, `name`) when the register renders, so correcting a
title is one upsert rather than a sweep across every row the name appears on.
Contacts are shared by the workspace, independently of the project/module in
view. The book grows by being used — a person or position typed into the
meeting form is upserted when the meeting is saved (the edit panel's commit is a
save; the create form files its batch once the create lands, so an abandoned
draft teaches the book nothing), attributed to the meeting's unit only when
exactly one party is at the table — with two there is no telling who sits where.
A name the book already knows is never duplicated under a second unit by that
path; a genuine namesake is filed explicitly through `PUT`. Seeded once per
board from the programme's roster.

Every entry carries a `source` — `seed` for the planted roster, `user` for
anything the meeting form filed — and only `user` entries can be removed:
`DELETE /api/cockpit/directory` takes a `{party, name}` pair and answers 400
for the roster (a wrong title there is corrected with `PUT`, not deleted).
Deleting a contact rewrites no meeting — `attendees` stays as typed, so a name
that left the book still reads on every meeting that recorded it.

`GET /api/cockpit/directory/page` is a read-only, bounded contact search: `q`,
`party` or repeated `parties` (OR, at most 20), `cursor`, `page_size` (25,
maximum 100). `party=` selects contacts without a unit. Omitting both unit
filters searches all contacts. Project/module query fields are rejected. The
response echoes workspace/scope/search/normalized unit filters and returns
`items`, the full filtered `total`, and `next_cursor`; reads never create a
board. Continue with the same filters and page size; a cursor from another
scope fails.

`PUT /api/cockpit/directory?response=compact` accepts `entries` identified by
`party` + `name`. It returns only final deduplicated saved rows, never the book.
An empty/missing `position` preserves existing text; `clear_position:true`
explicitly clears it and cannot be combined with a nonempty position.
Automatic filing may set `only_unknown_names:true`: an existing name under any
unit in this workspace is skipped, without guessing a second affiliation. The
receipt distinguishes actual `entries` from `skipped` natural keys. Manual
contact editing leaves this option false.

`DELETE /api/cockpit/directory?response=compact` accepts one natural key and
acknowledges it in `deleted`. Seeded roster/unknown-source contacts cannot be
deleted. All compact receipts include `workspace_id`, `scope:'workspace'`, and
`action`; do not treat a legacy full-book response as a confirmed compact write.
Existing requests without `response=compact` retain their full-book response.
Compact writes emit one `scope:'directory', action:'changed'` notification: old
clients refresh, newer clients invalidate the paged directory cache. A saved
subset is never presented as the entire contact book.
