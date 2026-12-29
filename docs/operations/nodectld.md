# Operating nodectld

The NixOS module runs nodectld in minimal mode for services such as mailers and
DNS servers. These services do not need osctld, including when NixOS itself runs
inside a vpsAdminOS container. Minimal mode disables host-container facilities,
including export-mount reporting and VPS OS-release collection, on configuration
load and reload. Standard-mode nodes retain their configured facilities.

## Watchdog and service supervision

The wrapper checks transaction polling and RabbitMQ recovery every 30 seconds.
It measures each stall separately with a monotonic clock. After 600 seconds
it logs a warning. At 810 seconds it requests diagnostics, including a
backtrace of the polling thread for a transaction stall. At 900 seconds it
decides whether to restart the daemon.

| What the wrapper observes | What it does |
| --- | --- |
| The daemon responds and neither timer has expired | Keeps it running without a separate SQL check. |
| Transaction polling, AMQP or both are overdue | Checks database access. A fresh successful read allows one restart for all reasons that still apply. |
| The database read fails or its result is uncertain | Defers the restart and keeps the original stall times. |
| The daemon gives no valid local status for 900 seconds | Stops the child even if it cannot check the database. |

Only the transaction thread reports polling progress. It does so after a
successful poll or when it deliberately skips one because the daemon is
paused, is draining active work or has full queues. An individual transaction
can take longer than 900 seconds without stalling the loop. A healthy paused
loop can stay paused indefinitely. Use `nodectl resume` to resume work.
Restarting the process clears the pause.

When the daemon reports that it is stopping after `nodectl stop` or
`nodectl restart`, the wrapper keeps checking local control but cancels pending
watchdog restarts for transaction or AMQP stalls.

The AMQP timer covers Bunny recovery and blocked operations that the daemon
requires, including channel setup, publishing, and RPC setup and cleanup.
An idle connection alone never starts the timer. After a recovery pass, all
required operations must finish and recovery must be inactive. The watchdog
then accepts an RPC round trip from the current recovery generation or 30
seconds of inactivity. Near the deadline it allows AMQP to settle for up to
30 seconds once. Repeated callbacks cannot extend that allowance or delay a
restart for stalled transaction polling.

A failed operation needs subsequent evidence of recovery from a successful
required operation, an RPC reply or a completed recovery pass. Replies from
an earlier generation still reach their callers. Only current replies count
toward recovery. Bunny can skip a failed queue or consumer declaration, so
check the [actual application work](#investigating-stalled-work) even after
the connection settles.

A database outage can stall transaction polling at the same time as RabbitMQ
recovery. Restarting during that outage is unlikely to help. While the child
responds, the wrapper requires `SELECT 1 FROM transactions LIMIT 1` to succeed
on a separate connection. An empty result counts as success. The read checks
authentication and table access. Writes, locks and the broker can still fail.
If a reload changes the database settings, the watchdog discards results from
the previous settings and checks the new database before restarting.

The daemon runs one asynchronous probe at a time with a 10-second budget.
Status requests never wait for SQL. The wrapper checks once near the probe
deadline without delaying the regular checks. It discards late results and
waits for an overrun probe to finish before starting another. A successful
read is valid for at most 30 seconds, for the same child and the same stalls.
If either stall clears or changes during the read, the wrapper reassesses
the remaining reasons on the next regular check.

The journal shows why the wrapper waited or restarted. For example,
`Watchdog: deferred reasons=transaction,amqp db=failed` means both timers
expired and the read failed. Pending, unknown, stale and overrun results also
defer the restart. This can continue indefinitely while the child responds.
Check database connectivity and table access. Once a fresh read succeeds,
the wrapper can restart without another 900-second wait. If both stalls
persist it logs `Watchdog: restart reasons=transaction,amqp db=healthy`.

The local control deadline runs from fork until the first valid status reply,
then from the last valid reply. Each request times out after 10 seconds.
Malformed replies and replies from another process do not reset the deadline.
A single missed reply after a long database outage therefore cannot trigger
an immediate restart. If the deadline expires, the wrapper logs
`Watchdog: restart reasons=control_unavailable`. This also covers a child
stuck during startup before it opens the control socket.

The wrapper sends TERM once and sends KILL if the child has not exited within
60 seconds. The watchdog has no separate broker probe or restart backoff.
A persistent broker outage can lead to repeated restarts. Transaction
acknowledgments, retries after uncertain writes and redelivery follow the
usual [transaction rules](../transactions.md#failure-and-rollback).

On NixOS, `vpsadmin-nodectld.service` runs this wrapper for every role. systemd
restarts it after five seconds, including a successful wrapper exit during
watchdog recovery. `KillMode=mixed` lets the wrapper stop its child first;
systemd kills any remaining service processes after the 90-second stop timeout.
The vpsAdminOS runit service also runs the wrapper.

Use the service manager to keep nodectld stopped. Its stop sends TERM through
the wrapper to the daemon child and can interrupt active work. Follow the
[pre-stop procedure](#before-stopping-a-daemon-for-upgrade-or-downgrade) for
planned maintenance.

```sh
# NixOS
systemctl stop vpsadmin-nodectld.service
systemctl start vpsadmin-nodectld.service

# vpsAdminOS
sv down nodectld
sv up nodectld
```

Ordinary `nodectl stop` stops polling for new work and waits for workers and
tracked subprocesses before exiting. It does not drain queued chains or wait
for reservations to clear. `nodectl restart` uses the same exit checks and asks
the wrapper to replace the child. Both require the global pause to be clear.
The service manager can start nodectld again after `nodectl stop`.
`nodectl update` refreshes selected VPS information; it does not update the
running software. In minimal mode, OS-release and export-mount updates are
disabled.

## VPS status and script-hook refreshes

Status polling and `nodectl update script-hooks [vps...]` share the supervisor's
[list of confirmed VPSes](../../api/lib/vpsadmin/supervisor/node/rpc.rb)
assigned to the requesting node. Eligible states are active, suspended and
soft-deleted; hard-deleted and deleted VPSes are excluded. The supervisor logs
a warning and skips a VPS with a missing dataset/pool filesystem, without
dropping other eligible VPSes.

A soft-deleted VPS retains its dataset and can run again without revival. Status
reports record its observed running or stopped state and available metrics, but
do not revive it, enable resource uses, synchronize its hostname or disable its
autostart setting after a halt. The displayed state is the last saved sample,
not a live probe. Missing, ambiguous or transitional container observations do
not imply a stop. Check sample freshness before relying on the displayed state.

Polling does not install hooks. An explicit `nodectl update script-hooks` with
no IDs refreshes every eligible VPS on that node, including stopped or running
soft-deleted VPSes. With IDs, it refreshes only those on the eligible list.
The [hook updater](../../libnodectld/lib/nodectld/remote_commands/update.rb)
replaces `veth-up`, plus `pre-start` and `post-mount` when the VPS configuration
contains mounts. It writes the host-side hook tree without starting, stopping
or reviving a container. It requires a writable pool and valid inputs. The
fleet update is not atomic: if it fails partway, inspect the affected IDs
before retrying or repairing their hooks.

### Supervisor compatibility and rollback

Enabling retained-VPS polling requires no node update or database migration.
Existing node clients accept replies with or without retained VPSes. RPC
workers that omit retained VPSes give uneven status coverage and manual hook
targets when mixed with workers that include them. Activate status consumers
with the retained-VPS policy guards before widening RPC selection, or switch
the workers together. Avoid manual hook refreshes until the workers are
consistent. Monitor sample freshness, RPC errors, queue lag, status
history/metrics load and autostart discrepancies.

To roll back, restore the previous selection first, drain outstanding status
reports while keeping the guards, then restore the previous status consumers.
Stored samples remain readable but may become stale again. This does not undo
manual hook writes; inspect partial updates separately before an authorized
repair.

## Package inputs and service restarts

The node package set retains the complete source tree for each Ruby gem it uses:
libnodectld, nodectl, nodectld, libosctl, osctl and osctl-exportfs. Both
repositories' `.ruby-version` files are shared inputs. nodectld also needs
`libnodectld/lib/nodectld/version.rb` to load its gemspec. Each application's
package definition, Gemfile, lock and gemset remain inputs, as do the selected
versions, Ruby, native libraries and transitive gems. Changes outside these
inputs do not rebuild the three node packages.

On vpsAdminOS, nodectld uses the scoped `vpsadmin-nodectld-exportfs` package in
its service PATH. It instantiates the selected provider's unchanged wrapper
from an isolated package directory, using the same Ruby and source-gem
configuration as the node packages. The wrapper retains its NFS tools and other
runtime dependencies. A customization intended for nodectld should override
this scoped package or the service PATH. Overriding the global `osctl-exportfs`
package affects its other consumers and does not replace nodectld's scoped
wrapper. NixOS minimal-mode services keep their existing command and PATH.

With the other deployment inputs held constant, the restart rules are:

| Change | Package or service effect |
| --- | --- |
| Unrelated vpsAdminOS source or unrelated system configuration | Node packages, command paths and nodectld service inputs stay equal. |
| nodectl source or its package metadata | nodectl changes; nodectld does not restart for this input alone. |
| nodectld source or its package metadata | nodectld changes and restarts. |
| libnodectld source, selected OS gem source or shared Ruby input | Affected bundles change; nodectld restarts when its dependency changes. |
| Selected exportfs wrapper package definition or runtime dependency | The scoped wrapper and nodectld service path change. |
| nodectld settings | Packages stay equal; the generated YAML restart trigger changes. |

Both systemd and runit track the generated `vpsadmin/nodectld.yml` as an explicit
restart trigger. Do not suppress these restarts. A running process has already
loaded its Ruby code and configuration, and changing a generation's symlinks
cannot replace them in memory. `VPSADMIN_REVISION` remains running-build
metadata. A change to that metadata keeps its existing effect on the generated
service; an OS-only update does not change it.

Adopting this packaging boundary can change package and service paths once and
cause an expected restart. Rolling back to whole-repository sources can do the
same. Use the normal generation rollback, then verify the effective service,
resolved command paths and ordinary daemon health. No API, protocol, database
or persisted-state migration is involved. See the
[source-isolation check](../agent-instructions/testing.md#node-package-source-isolation)
for the input and restart-classifier evidence.

## Queue visibility and limits

Nodectld selects a batch of candidates from each registered forward queue.
Each batch has the same limit: the total number of configured ordinary and
urgent slots across the daemon, including `rollback`. The limit holds even
when a queue has no free slots. The daemon considers the combined forward
candidates first, then a separate rollback batch with the same limit.

After nodectld groups eligible steps by chain and priority, a backlog in one
queue cannot fill another queue's candidate window. Later work in the same
queue can still wait. Selection does not guarantee that a candidate starts or
finishes. Worker limits and shared resources such as pool I/O are unchanged. See
[queues and concurrency](../transactions.md#queues-and-concurrency).

`nodectl get queue` uses one limit for all forward work and another for
rollback. After applying these limits, it removes active transactions without
filling their places. An empty listing does not mean the node has drained its
work.

### Unsupported forward queue names

Nodectld warns when it finds eligible forward work with a stored queue name
that does not exactly match a registered forward queue. It leaves the
transaction pending without changing its state or locks. It can still process
work from registered queues and rollback. A missing queue value is a polling
error, not an unsupported-name warning.

The warning identifies one transaction and its chain and shows the queue name
in hex, truncated to 120 bytes before encoding if necessary. Each poll that
selects work samples at most one unsupported name, and each daemon logs at
most one warning per minute across all names. Stop the writer that assigned
the name from creating more affected rows. Check which nodes and chains still
have affected work, then restore compatible consumers or investigate invalid
data. Do not edit stored queue names to clear the warning. Older daemons may
not skip unsupported work safely.

## ZFS destruction queue

Nodectld uses the queue
[assigned by the API](../transactions.md#queues-and-concurrency).
`zfs_destroy` defaults to `threads: 1`, `urgent: 2`, and `start_delay: 0` per
daemon. Every active worker counts toward the ordinary allowance. Once one
worker starts, only commands marked urgent can use the two additional slots.
Queue reservations reduce ordinary capacity; a chain with a reservation can
still use it to start. These settings are not per pool or cluster-wide.
Destroys already assigned to `storage` keep that assignment and can run alongside
`zfs_destroy` workers. The queue does not cap that combined workload or relieve
an existing `storage` backlog immediately. Work that remains on `storage`,
including transfer verification, shares that queue's window and capacity.

Use `nodectl status` to check the running daemon's queue registry and capacity,
and `nodectl status --workers` to list active workers. Slot counts and the
aggregate queue size do not show how much work is waiting on a specific queue.
For persistent settings, use
`vpsadmin.queues.zfs_destroy` in nodectld YAML, or
`vpsadmin.nodectld.settings.vpsadmin.queues.zfs_destroy` on NixOS. Set
`urgent: 0` to disable the additional urgent capacity.
`nodectl queue resize zfs_destroy THREADS` changes ordinary capacity at runtime
without canceling active workers. The change does not persist across restart.
Use `nodectl queue pause zfs_destroy` and
`nodectl queue resume zfs_destroy` to control admission. Pausing only
`zfs_destroy` does not stop legacy destroys on `storage`. Pausing `storage`
also holds unrelated work, including transfer verification.

### Before stopping a daemon for upgrade or downgrade

1. Quiesce producers of work for the node, including retries, and let pending
   writes and chains finish. Keep every queue those chains need available,
   including for rollback and for remote transfers that still need to verify
   or release reservations. Verify chain completion separately from worker
   status. Keep the daemon out of global pause during this procedure:
   `nodectl resume` clears a global pause but does not reopen individual queues.
2. With producers still quiesced, use `nodectl status` to list all queues,
   including `rollback`. Run `nodectl queue pause QUEUE` without a duration
   for each queue not already marked `paused`. Run `nodectl status` again
   and check that every queue shows `paused`, not a timed pause.
   This blocks new workers without canceling those already running. A global
   `nodectl pause` is different: it suspends daemon polling and prevents an
   ordinary `nodectl stop` from completing while the pause remains set.
3. Check `nodectl status --workers --subtasks --reservations` and verify that
   there are no workers, tracked subprocesses, or queue reservations left.
   An empty status listing alone does not establish chain completion. If you
   cannot verify the drain or the queue pauses, defer the stop. To continue
   draining, use `nodectl queue resume QUEUE` only for queues you paused for
   maintenance.
4. Keep producers quiesced and the verified queue pauses in effect through
   the stop. Use the service-manager stop command above and confirm the
   service is down before changing the daemon or its settings. TERM does not
   drain work. The wrapper can send SIGKILL after 60 seconds, and NixOS has a
   90-second service stop timeout.

### Upgrade: daemon first

1. Keep all transaction producers on the `storage` declarations while
   upgrading nodectld. Verify the running registry, effective capacity, and
   healthy progress on every eligible consumer, including storage and
   hypervisor nodes. Prevent offline, returning, standby, and replacement
   nodes from consuming with an older binary. Hold producers back if any
   eligible consumer is unverified. A YAML entry cannot register the queue on
   an older daemon. Such a daemon can crash when it dispatches a forward
   `zfs_destroy` row and encounter the same row again on restart.
   A compatible daemon can run with storage-only producers, but their work
   stays on `storage`. Verify support for independent forward windows before
   relying on them; registration of `zfs_destroy` alone does not establish it.
2. Then activate the new declarations in all API instances, schedulers, and
   background or other processes that build transaction chains. Account for
   in-flight writes and old processes. Check persisted assignments, progress
   of the remaining `storage` work, worker load, and normal transfer
   verification and release. Earlier producers may still write `storage`
   during this phase. Once any producer can write `zfs_destroy`, keep all
   eligible consumers on daemon versions that support it.

### Downgrade: producers first, then drain

1. Stop all writes that could introduce or reopen `zfs_destroy` work,
   including delayed writes, retries, imports, and replays. Let in-flight
   writes settle and restore producers that write `storage` before downgrading
   any consumer.
2. Keep capable daemons running until staged, queued, and rolling-back chains
   containing `zfs_destroy` have drained and outstanding failures are
   accounted for. Inventory persisted rows by node and chain state, including
   dependency-blocked rows. Let the queues needed by those chains continue to
   run during the drain. An empty worker list or a limited queue listing does
   not establish a drain. Once the affected chains have drained, follow the
   [pre-stop procedure](#before-stopping-a-daemon-for-upgrade-or-downgrade)
   before restoring the old daemon and matching settings together. Keep the
   capable daemon if either drain cannot be verified.
3. Keep the retry fence after the downgrade. Finished rows retain their queue;
   retrying or reopening a chain can make it runnable again with that same
   name. Restore capable consumers before retrying, replaying, or restoring
   `zfs_destroy` work. If a new-name row reaches an older daemon, stop new
   emissions, keep the old consumer out of service, restore a capable daemon,
   and reconcile interrupted work before resuming. Do not edit stored queue
   names, force locks open, or blindly retry chains.

## Investigating stalled work

Check both service state and transaction progression. On NixOS, inspect
`systemctl status vpsadmin-nodectld.service` and
`journalctl -u vpsadmin-nodectld.service`. The service's main PID should be the
wrapper, with one daemon child. Verify that its command line has neither
`--no-wrapper` nor `--no-watchdog`. Look for watchdog stale-poll warnings,
transaction-loop backtraces, restart messages and subsequent chain completion.
The control socket is `/run/nodectl/nodectld.sock`. Its newline-delimited JSON
protocol sends a greeting first. A root client can then send
`{"command":"watchdog_debug","params":{}}` and read one response containing
the transaction thread's status and backtrace. Bound the connection and reads
when using this diagnostic interface: a stuck control thread might not answer.
The wrapper uses this same request automatically at the debug threshold.

Keep the logs and any available backtrace before restarting a stalled service.
Use `systemctl restart vpsadmin-nodectld.service` on NixOS or
`sv restart nodectld` on vpsAdminOS. If a stop is still pending, inspect the
service manager and wrapper logs to determine whether child shutdown or the
final kill deadline is in progress.

After recovery, check queued work and the actual service result, such as SMTP
delivery or the DNS change. Restarting cannot guarantee exactly-once external
effects if a process dies between performing work and confirming it in the
database. Follow the [transaction failure semantics](../transactions.md#failure-and-rollback)
before retrying or changing chain state manually.

Update or roll back the wrapper and daemon together. They share the local
watchdog status format. Check that the generated service unit and daemon
package both come from the intended deployment. Updating the executable alone
leaves any existing unit that bypasses the wrapper in place. Rolling back to
such a unit also removes watchdog coverage. Inspect the effective unit after
activation or rollback.

Sources: [minimal-mode policy](../../libnodectld/lib/nodectld/config.rb),
[watchdog thresholds](../../libnodectld/lib/nodectld/transaction_watchdog.rb),
[restart policy](../../libnodectld/lib/nodectld/watchdog_policy.rb),
[wrapper](../../nodectld/lib/nodectld/cli.rb), and
[NixOS service](../../nixos/modules/vpsadmin/nodectld/nixos.nix).
