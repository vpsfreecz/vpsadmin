# Removing all dataset snapshots and backups

Administrators can preview and permanently remove all managed snapshots and
backups for an active dataset, optionally including its subdatasets. Live files,
dataset identity, quotas, properties, VPS running state and backup destinations
are preserved. Removal does not create a final backup. Deleted restore points
cannot be recovered by rolling back the software.

This differs from [disabling backups](disable-backups.md), which can retain
snapshots and backups. The preview lists every selected logical snapshot once,
including snapshots that remain only in older backup history.

## Review and submit

`Dataset.PreviewSnapshotRemoval` is a nonblocking administrator-only POST to
`/v7.0/datasets/:dataset_id/preview_snapshot_removal`, with the normal dataset
input envelope. `recursive` defaults to false; true selects the existing logical
subtree, including its root. Separately mounted datasets are excluded.
`disable_plans` defaults to true. Explicit false retains schedules, which can
create snapshots again immediately after removal; the next backup can take
longer.

Preview reads one consistent database snapshot. It creates no task, resource
lock or preview record. The complete `snapshots` list contains one row per
logical snapshot, with `id`, `dataset_id`, `dataset_name`, nullable `created_at`
and nullable `label`. Global response metadata contains
`manifest_digest: "v3:<sha256>"` and `plans_to_disable`. The list has no pagination
or truncation, so its length is the snapshot count. An empty list is valid even
when plan assignments will be removed.

Display the dataset name, creation date and time in the Snapshot column, and
label. Keep dataset and snapshot IDs in mouseover tooltips. Distinct snapshots
remain separate rows even when their displayed dates are the same. Describe the
selected root and whether subdatasets are included using the reviewed request
context. The response does not enumerate empty datasets or individual plan
assignments.

Clients retain the requested dataset ID and options with the returned list and
metadata. They validate the typed rows and required metadata, and invalidate
the review when that context changes. Discard saved v1 or v2 previews before
rendering, continuing or submitting, and require a fresh preview. Preserve
authentication and unrelated user preferences. There is no mixed-version fallback.

Review and submission are two distinct stages. A user first acknowledges the
complete list, then confirms permanent removal.
Changing the options clears the acknowledgement. The final confirmation states
that live files are preserved and a failure can leave partial removal.

`Dataset.RemoveSnapshots` is an administrator-only POST to
`/v7.0/datasets/:dataset_id/remove_snapshots`. Supply the same options and required
`manifest_digest` from the reviewed preview. The server locks the complete scope,
rechecks safety and recomputes its authority before staging any mutation. A
changed review, unsupported digest or v1/v2 digest returns the normal failed
HaveAPI response with `errors.manifest_digest:["stale_preview"]`. Clients use
this machine marker, clear both stages and request a new preview explicitly.
They must not replace the digest and submit automatically. Missing required
input retains ordinary API validation. Expected preparation and lock failures
return a localized safe error; detailed reasons remain in internal diagnostics.

Accepted removal returns the ordinary empty dataset output and
`response._meta.action_state_id`. Submit once and follow the normal task facility.
Closing a client does not cancel work. If the submission outcome is unknown,
inspect existing tasks before deliberately retrying.

## Version 3 typed snapshot list

The normal HaveAPI response contains `response.snapshots` and global
`response._meta.manifest_digest` and `response._meta.plans_to_disable`. Snapshot
rows have exactly these fields; ordinary protocol metadata may coexist with the
two required metadata fields. IDs are positive JSON integers, and
`plans_to_disable` is a nonnegative integer. Nullable fields use explicit null;
timestamps are UTC ISO-8601 strings or null. `created_at` is the existing logical
snapshot record timestamp. It is not a measurement of storage creation time or
reclaimable bytes. Dataset names and labels require escaping when displayed.

| Row field | Type |
| --- | --- |
| `id` | Integer |
| `dataset_id` | Integer |
| `dataset_name` | String |
| `created_at` | Datetime or null |
| `label` | String or null |

Snapshots sort by dataset ID, then snapshot ID, and each logical snapshot appears
once across all selected copies and histories. `dataset_name` is the selected
dataset's full name. `plans_to_disable` counts all selected datasets' plan
assignments when `disable_plans` is true, otherwise zero, including assignments
on datasets without snapshots. Removing these assignments does not delete shared
plan definitions.

The digest is an opaque concurrency precondition, not an authorization credential
or proof that a user reviewed the list. Clients submit it unchanged, without
selecting snapshot IDs or reconstructing the server's removal scope. Existing
open reviews must be refreshed after updating the API and UIs.

## Safety and recovery

The server's internal inventory still includes the primary or hypervisor source
and every backup copy, including closed pools, old/non-head histories and empty
trees and branches. A dataset without one current source, or an inactive dataset,
is unsupported. The public projection does not reduce this deletion scope.

Digest input is canonical compact UTF-8 JSON of
`{manifest_version:3,inventory:<complete private inventory>,preview:{snapshots:<typed rows>,plans_to_disable:<effect>}}`,
with recursively sorted object keys and ordered arrays. Private copy, history,
membership, tree, branch, origin and plan identities/effects remain bound, even
when a change leaves the logical snapshot table unchanged. Dataset names and
options are bound too. Preview time and changing space usage are excluded.
Recomputation under the acquired locks rejects drift before any plan edit or
deletion. These internal fields are not returned by the preview actions.

Every included pool and node must be available and outside maintenance, including
closed backup pools. Pending transitions, resource conflicts, mounts, external
clones (including inactive clones), external references, inconsistent ownership,
unsupported automation and invalid branch dependencies reject preparation.
Cleanup does not force unmounts, delete dependent clones or remove ZFS holds.

Locks exclude ordinary snapshot, backup, transfer, restore, clone and plan
operations until the task closes. With the default options, plan unregistration
uses ordinary confirmations and preserves unrelated members of shared snapshot
groups. Backup branches are removed before their origin snapshots, across all
selected trees. Shared snapshot-copy metadata survives until its last membership
is removed. Empty trees and branches are removed too. Source snapshots are last.

All mutation steps are irreversible, including metadata helpers. A construction
failure queues no task and rolls back preparation. A later node failure can leave
partial removal. Successful confirmations remain effective; remaining snapshots
and plans must be assessed from the task and actual node state. Fatal outcomes
retain locks for operator reconciliation. Removing a lock alone does not repair
storage. After reconciling a known failed task, request a fresh preview and retry
the remaining history explicitly. A failed task must never be shown as completed.

Finished snapshot download files remain available under their independent
expiration policy. When the last snapshot copy disappears, metadata references
from both target and base snapshots are cleared; active generation conflicts
through its existing storage locks.

Retained backup destination shells accept a fresh tree and full first transfer
when schedules resume; later transfers can be incremental again. No database
migration, storage format or node command change is required. Deploy compatible
API support before exposing the actions in clients, and complete or reconcile
pending tasks before backend rollback.

Transaction chains retain their class name in the database, including completed
tasks. Every API process that reads this history needs the
`TransactionChains::Dataset::RemoveSnapshots` class. Once a removal chain exists,
a rollback must retain a compatible definition of that class or stay on a
compatible backend. Completing pending tasks alone does not make an older backend
safe. Do not delete or rewrite historical chain rows to enable rollback.

Schema/client synchronization follows [the API export procedure](../api-schema-export.md).
Rollback cannot restore deleted snapshots or removed schedules.
