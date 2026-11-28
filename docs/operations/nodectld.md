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

During an explicit stop or restart, the wrapper lets the child finish active
work. It keeps checking local control and cancels any pending watchdog restart
for a transaction or AMQP stall.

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

Use the service manager to keep nodectld stopped:

```sh
# NixOS
systemctl stop vpsadmin-nodectld.service
systemctl start vpsadmin-nodectld.service

# vpsAdminOS
sv down nodectld
sv up nodectld
```

`nodectl restart` asks the wrapper to replace its daemon child after active work
finishes. `nodectl stop` asks the daemon to exit, but the service manager can
start it again. `nodectl update` refreshes selected VPS information; it does not
update the running software. In minimal mode, OS-release and export-mount
updates are disabled.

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
