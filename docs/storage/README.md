# Storage

vpsAdmin manages ZFS datasets for VPS disks, shared storage, and backups. The
API records the logical dataset separately from its copies on individual
storage pools, so one dataset can have a primary copy and several backups.

## Objects and pool roles

| Object | Meaning |
| --- | --- |
| `Pool` | A configured ZFS filesystem on a node, with a role and capacity settings. |
| `Dataset` | The logical dataset, its owner, hierarchy, and current history identifier. |
| `DatasetInPool` | One dataset's presence on a particular pool. |
| `Snapshot` | A snapshot of the logical dataset. |
| `SnapshotInPool` | A snapshot's presence on a particular dataset in a pool. |
| `DatasetTree`, `Branch` | The backup history structure described in [backup branching](branching.md). |

A pool's `filesystem` is the root of its managed dataset layout. The roles are:

- `hypervisor`: storage used for VPS datasets.
- `primary`: primary storage, including datasets exported for use by VPSes.
- `backup`: backup copies with trees and branches that preserve history across
  rollback and replacement of the primary dataset.

Source: [Pool](../../api/models/pool.rb),
[Dataset](../../api/models/dataset.rb), and
[DatasetInPool](../../api/models/dataset_in_pool.rb).

## Operations

Storage operations run through [transaction chains](../transactions.md).
The API acquires locks, prepares database records, and schedules commands on
the relevant nodes. Confirmations reconcile the records with the outcome.
Use the API for managed storage changes so that ZFS state and those records
remain consistent.

### Create and configure

Creation prepares the dataset and its `DatasetInPool`, properties, resource
allocation, and any required mounts. A logical dataset retained after removal
of its primary copy can be reused; creation clears its expiration.

Property changes and inheritance have separate transaction chains. Their
validation and propagation are part of the API's dataset property handling.

Source: [create](../../api/models/transaction_chains/dataset/create.rb),
[set](../../api/models/transaction_chains/dataset/set.rb), and
[inherit](../../api/models/transaction_chains/dataset/inherit.rb).

### Snapshot and transfer

Snapshot operations create a snapshot on the selected pool. Transfers use
ZFS streams to copy snapshots between pools, using an incremental stream
when a common snapshot exists. A backup destination can start a new tree
when the histories no longer share a snapshot.

Source: [snapshot](../../api/models/transaction_chains/dataset/snapshot.rb),
[transfer](../../api/models/transaction_chains/dataset/transfer.rb), and
[send](../../api/models/transaction_chains/dataset/send.rb).

### Compressed streams

nodectld sends compressed ZFS blocks by default for dataset transfers, backups,
restores and snapshot stream downloads. This uses `zfs send -c`; it preserves
stored compression instead of recompressing blocks according to the destination
dataset's compression property.

The sender and receiver must support the stream's compression features and
algorithms, such as `lz4_compress` or `zstd_compress`. Check their ZFS versions
and pool features before enabling compressed sends to an older receiver.
To disable compressed blocks for fresh nodectld streams, set a boolean in the
node's YAML configuration:

```yaml
zfs:
  send:
    compressed: false
```

The equivalent Nix setting is
`vpsadmin.nodectld.settings.zfs.send.compressed = false;`. The default is true.
Strings, including `"false"`, are rejected. Use YAML or Nix for this setting:
`nodectl set config` passes boolean-looking values as strings. Each fresh stream
uses the same value for its estimate and send. Changing the setting does not
rewrite received data or existing download files.

VPS migration, clone and replacement use osctld's policy through `osctl`,
configured separately with `osctld.settings.zfs.send.compressed`. See
[snapshot downloads](download.md#formats-and-incremental-history) for the
compatibility requirements of streams downloaded to other ZFS systems.

### Rollback and restore

For a snapshot present on the primary pool, rollback can use the local ZFS
snapshot. When the snapshot is available only in backup storage, vpsAdmin
transfers it to a temporary dataset and replaces the primary dataset while
preserving its subdatasets. Backup branching preserves the later backup
history where applicable.

A VPS restore wraps dataset rollback with VPS stop/start operations. It also
locks the VPS. Dataset rollback and VPS restore therefore have different
coordination requirements even when they target the same snapshot.

Source: [dataset rollback](../../api/models/transaction_chains/dataset/rollback.rb)
and [VPS restore](../../api/models/transaction_chains/vps/restore.rb).

### Retention and removal

Administrators can [review and remove all dataset snapshots](remove-snapshots.md),
including backup trees and branches, while retaining live datasets and backup
destination associations.

Administrators can [disable scheduled backups and remove source snapshots](disable-backups.md).
By default, the action copies existing snapshots to every open backup destination
before removing plans and source snapshots. Removing a plan on its own leaves
existing snapshots in place.

Snapshot rotation uses `min_snapshots`, `max_snapshots`, and
`snapshot_max_age`. Referenced snapshots are skipped. On source pools,
rotation also checks that an open backup's live head retains a newer shared
source snapshot before removing an older one. These constraints can retain
more snapshots than the configured maximum.

Removing a dataset from a pool can also remove its subdatasets, snapshots,
mounts, exports, and scheduled actions. When only backup copies remain, the
logical dataset receives an expiration date. When no copies remain, its
record is removed. The deletion chain and [lifetime processing](../object-lifetimes.md)
handle these steps; removing primary storage does not immediately delete all
its backups.

Source: [rotation](../../api/models/transaction_chains/dataset/rotate.rb) and
[dataset-in-pool removal](../../api/models/transaction_chains/dataset_in_pool/destroy.rb).

## Scheduled work and downloads

Dataset plans and repeatable tasks schedule operations such as snapshots,
backup transfers, and rotation. Their implementation is in
[dataset plans](../../api/lib/vpsadmin/api/dataset_plans.rb),
[dataset actions](../../api/models/dataset_action.rb), and
[repeatable tasks](../../api/models/repeatable_task.rb).

[Snapshot downloads](download.md) export archives or ZFS streams for retrieval
over HTTP. They also support local ZFS backups through `vpsadminctl`.
