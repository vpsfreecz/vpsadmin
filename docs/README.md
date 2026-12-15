# vpsAdmin documentation

These pages describe vpsAdmin for developers and operators. Start with the
[architecture overview](overview.md).

## Topics

- [Release porting](../PORTING.md): the standalone vpsAdminOS input, generated
  node package metadata, focused qualification and rollback.
- [Test authoring and qualification](../tests/README.md): assertion layers,
  precise consumers, strict browser fixtures, ordinary/weekly CI and evidence.
- [API schema export](api-schema-export.md): isolated source-based schema and
  provenance for client generation.
- [System configuration](system-configuration.md): generic choices, localized
  labels, validation and compatibility.
- [Incident escalation](incident-escalation.md): thresholds, summaries,
  administrator settings, event identity, ownership and recovery.
- [Transactions](transactions.md): node commands, chains, resource locks, and
  database confirmations.
- [Operating nodectld](operations/nodectld.md): minimal mode, watchdog recovery,
  service control and stalled-work diagnosis.
- [Security advisories](security-advisories.md): original corrections,
  announcements, preconditions and affected-user snapshots.
- [IP ownership, accounting and locking](ip-locking.md)
- [IP ownership operations](ip-ownership-operations.md)
- [Upgrade to coordinated IP ownership reservations](upgrade-ip-ownership-reservations.md)
- [Upgrade to network availability controls](upgrade-network-availability.md)
- [IP release campaigns](ip-release.md)
- [Object lifetimes](object-lifetimes.md): suspension, deletion, expiration,
  and state transitions.
- [Plugins](plugins.md): API extensions, loading, and database migrations.
- [API client examples](api-client-examples.md): Go, Rust and TypeScript documentation profiles
  and SDK compatibility.
- [HTTP logging and OAuth callbacks](http-log-protection.md): frontend, HAProxy
  and PHP defaults, TLS composition and deployment boundaries.
- [OAuth appearance and branding](oauth-appearance.md): browser preferences,
  client theme exchange, declarative logos and recovery behavior.
- [WebUI account appearance](webui-appearance.md) describes the saved theme
  format, preference precedence and compatibility with older releases.
- [Remote console router](../console_router/README.md): embedding and theme
  synchronization.
- [Storage](storage/README.md): datasets, pools, snapshots, and operations.
  - [Disabling backups](storage/disable-backups.md)
  - [Removing all dataset snapshots](storage/remove-snapshots.md)
  - [Backup branching](storage/branching.md)
  - [Snapshot downloads and local backups](storage/download.md)
- [PHP WebUI backup cleanup](webui-backup-cleanup.md): confirmation, ordinary
  task receipts and failure handling.
- [Czech translation conventions](i18n-cs.md)

For member guides, see the [Czech knowledge base](https://kb.vpsfree.cz/) or
[English knowledge base](https://kb.vpsfree.org/). Deployment details specific
to vpsFree.cz belong in
[vpsfree-cz-configuration](https://github.com/vpsfreecz/vpsfree-cz-configuration).
Development commands, verification and localization procedures are required by
the routing table in [AGENTS.md](../AGENTS.md).

## Writing documentation

Write ordinary Markdown files here and link them from this index. The files
are meant to be read in a checkout or on GitHub; reading and editing them
requires no documentation build. A site generator can be added if publishing
becomes useful.

Use one descriptive title per page, fenced code blocks with a language where
appropriate, and relative links to the actual `.md` files. Use lowercase
filenames with hyphens. Keep related pages together and add directories when
a topic needs several pages.

Describe supported behavior and check examples against the code. Explain the
reason for consequential design choices and link relevant source files. When
a change needs deployment ordering or recovery steps, document those with the
component that owns the procedure. Update the explanation with the code.

Keep pages useful on their own. Link to existing explanations instead of
copying them, and remove obsolete instructions when they no longer apply.
