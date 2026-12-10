# PHP WebUI backup cleanup

The dataset editor places the administrator cleanup form immediately below the
Backup plans form when the API advertises `Dataset.DisableBackups`. It remains
available with no plans. The plan-removal explanation is inside Backup plans.
Ordinary plan removal keeps its existing behavior and explains that primary and
backup snapshots remain.
The action removes the selected datasets from all backup plans and deletes their
local snapshots; shared plan definitions and other datasets' memberships remain.

The cleanup form has one explanatory paragraph and the Include subdatasets,
Back up existing snapshots first and Confirm controls. Recursion is unchecked
on every fresh form, including links with a recursive query hint. Recursion and
backup-first are independent submitted options. The form defaults `backup_first`
to true; only an explicit zero opts out. A separate required confirmation checkbox is
unchecked by default.
The explanation states that re-enabling backups will require a full transfer.
Every submission requires administrator access, a POST and a scoped, single-use
CSRF token bound to the dataset. The existing CSRF/session lock prevents duplicate
submissions. The UI submits exactly one ordinary mutation with `recursive` and
`backup_first`. On API acceptance, it queues the standard in-progress notification
and redirects to the sanitized return page or dataset editor. The normal page
content and transaction sidebar remain available. Acceptance is not a claim that
cleanup has completed; the server continues its chain if the browser closes.

API rejections use the ordinary error perex and dataset editor. Transport and
response errors follow the existing error path without an acceptance notification,
a success redirect or an automatic retry. A failed task may have completed some
metadata edits or source deletions, so inspect its actual transactions and
remaining data before retrying. The UI has no cleanup-specific polling, result
screen or transaction-log block.

The API independently validates authorization and the locked scope. With
`backup_first` enabled, it requires complete existing or planned backup coverage
and verifies transfers before deleting source snapshots. The UI offers no force
option and never turns backup-first off automatically after an error.
Deploy the compatible API and scheduler together before exposing the action;
action discovery alone does not certify scheduler rollout. Storage guarantees,
partial failure and recovery are documented in [Disabling backups](storage/disable-backups.md).

Fast real-client and form regressions live in
`webui/tests/Regression/DatasetDisableBackupsTest.php`. The existing
`storage-backup-export` Playwright script covers administrator/member visibility,
routes, confirmation defaults and English/Czech rendering. Its confirmation
checks leave destructive shared fixtures intact; storage integration verifies
preservation and source cleanup against actual dataset contents.

## Removing snapshots and backups

The separate administrator action **Remove snapshots and backups** appears below
the backup-plan forms when the API advertises both
`Dataset.PreviewSnapshotRemoval` and `Dataset.RemoveSnapshots` with the complete
expected input/output contract. It works with no assigned plans or snapshots.
It permanently removes the reviewed snapshots and their backups while preserving
the datasets and their live files. Unlike DisableBackups, it does not preserve
backups of the selected snapshots.

Include subdatasets starts unchecked. Remove selected datasets from backup plans
starts checked; unchecking it retains those assignments. Backup plans may then
create new snapshots and backups, and the next backup may take longer. Shared
plan definitions and other datasets' assignments remain unchanged.

Preview is a read-only POST that returns one complete typed snapshot list.
PHP reads the rows through the ordinary HaveAPI response and the opaque `v3:`
digest and total plan-assignment effect through its global metadata. It validates
the row fields, types, unique IDs, consistent dataset names, ordering and dates
before showing the list. Required metadata must be valid; ordinary metadata
extensions are preserved. The requested root and options are bound to the review
context rather than reconstructed from snapshot rows or fetched associations.

One table lists Dataset, Snapshot and Label across the selected scope. Snapshot
shows its creation date and time using the same local-time format as the backup
lists. Dataset and snapshot IDs are available in mouseover tooltips. Each logical
snapshot appears once, including snapshots available only through backups.
The scope says whether only this dataset or its subdatasets are included; it
does not enumerate empty datasets. The snapshot total is the complete list length,
and the plan-assignment effect is shown separately. An empty list can still have
plan assignments to remove. The page never derives the removal scope from a
snapshot page or silently truncates the list.

Two deliberate confirmation stages follow preview. First, an initially unchecked
acknowledgement and Continue advance to a separate final question and explicit
removal button. Review actions share one row, as do the three final actions.
The final stage shows the same snapshot list, options, snapshot count
and plan effect. Back to review returns to the same list with the acknowledgement
unchecked. Change options discards the list and both confirmation stages while
preserving the chosen options, then requires a new preview. The PHP session owns
the validated list, options, digest and progression, bound to the dataset and
authenticated account/session context. Each stage uses a scoped one-use CSRF
token. A direct final POST, altered options/digest, account change or replay cannot
bypass progression. The browser never supplies an authoritative removal set.

Stored version-2 or otherwise unsupported reviews are discarded before they can
render, advance or submit. An older API that advertises the old response shape
is unavailable with ordinary feedback; PHP does not translate its preview or
digest into the new contract. Refresh and request a new preview after an update.
Login, preferences and unrelated session state are preserved.

The final stage is consumed before its one removal call. Acceptance queues the
ordinary in-progress notification and redirects to the sanitized return page or
dataset editor; it does not claim removal has finished. Known API rejection uses
the normal perex and requires a new preview and both confirmations. The structured
`errors.manifest_digest` marker `stale_preview` clears the stale list and retains
the selected options. The API recomputes its complete authority under locks
before changing anything, including internal changes that leave the public list
unchanged. Preview holds no locks between requests.

Transport failure or a missing task receipt never triggers automatic retry or
an acceptance notification. Check ordinary tasks and the remaining snapshots
before a deliberate new preview/retry; refreshing alone does not establish that
an uncertain submission was rejected. Accepted tasks continue after the browser
closes. Removal can fail after deleting some snapshots, so software rollback
cannot restore them; use ordinary task/transaction recovery and review the
remaining list before retrying. There is no new result page, polling mechanism
or force option.

Focused real-client, list-validation, escaping and progression coverage lives in
`webui/tests/Regression/DatasetSnapshotRemovalTest.php`. The existing
`storage-backup-export` browser scenario covers bilingual defaults, the single
snapshot table, review, final confirmation and Back without submitting removal.
Actual deletion and live-file preservation retain their isolated storage
integration coverage. Deploy a compatible API and PHP pair before exposing the
updated UI; client capability checks do not establish backend rollout readiness.
