# Tests and CI qualification

Tests use the vpsAdminOS framework pinned by the flake. `./test-runner.sh`
evaluates this repository's `tests` and `testsMeta`; no sibling checkout or
`NIX_PATH` is needed. Start with the cheapest faithful layer for the guarantee
being changed, then run the affected integration cases.

## Choose the assertion's home

| Guarantee | Test layer |
| --- | --- |
| Pure helper logic, validation helpers or source guardrails | Existing Ruby specs or `webui/tests/` PHPUnit. Source guards supplement runtime assertions. |
| PHP rendering, forms, submitted options, navigation, localized text, browser JavaScript and API feedback | Playwright against the actual packaged PHP/nginx application with finite HTTP fixtures. Keep normal PHP sessions and CSRF handling. |
| Permissions, tenant/object scope, validation, database changes, locking and transaction construction | Real API/database resource or component specs. Browser visibility and fixture responses do not prove authorization. |
| PHP HaveAPI metadata, OAuth/session/context and request/receipt interoperability | The nonbrowser `webui-protocol` test against the real packaged API/database and PHP client. |
| Actual node effects, transfer/preservation, network or DNS response, cleanup and recovery | Real API/node integration cases with the necessary topology and observable state/data assertions. API acceptance or a mocked completed task does not prove execution. |

API full/core topic membership remains defined in
[Testing and CI](../docs/agent-instructions/testing.md#api-spec-topics). Every
eligible API spec belongs to exactly one topic in each mode. Preserve expected
failure/pending semantics, and distinguish their disclosed limits from passing
assertions.

## Running tests

List cases, then run an exact case or browser script:

```sh
./test-runner.sh ls
./test-runner.sh test services-up
./test-runner.sh ls 'webui#*'
./test-runner.sh test 'webui#auth'
./test-runner.sh test webui-protocol
```

The `webui` parent has independent scripts; select whole scripts initially so
serial workflows retain their prerequisites. Its mock browser target runs one
minimal PHP/nginx/fixture VM, with no real API, database or VPS nodes. The wire
contract and physical backend cases are separate tests.

Run PHP helper regressions through the existing WebUI environment:

```sh
nix develop .#webui --command bash -lc 'composer install && composer test'
```

Run selector/accounting tests and inspect qualification without starting guests:

```sh
nix shell --inputs-from . nixpkgs#ruby_3_4 -c ruby tests/ci-selection-test.rb
nix shell --inputs-from . nixpkgs#ruby_3_4 -c ruby tests/ci-qualification-test.rb
nix shell --inputs-from . nixpkgs#ruby_3_4 -c ruby tools/select_ci_tests.rb --check-inventory
printf '%s\n' webui/pages/page_login.php | \
  nix shell --inputs-from . nixpkgs#ruby_3_4 -c ruby tools/select_ci_tests.rb
./test-runner.sh ls --filter 'tag=ci-suite-backend || tag=ci-suite-mock || tag=ci-suite-wire'
./test-runner.sh --help
```

The standalone HTTP logging and cache fixtures run through a named Nix check:

```sh
nix build --print-build-logs .#checks.x86_64-linux.oauth-client-log-protection
```

The check uses the pinned NixOS 26.11 `nixpkgsModuleChecks` test input, separately
from the production `nixpkgs` input. One isolated build runs the module
assertions, native nginx privacy/TLS checks and native Vinyl metrics/OAuth checks.
It starts no service VM and does not exercise installed PHP or application login.
CI requires the `http-log-protection` local check when its fixture files or
owning modules change. Those modules retain their existing native integration
selections. The check's identity, build log and compact results accompany the
selection artifact. Inspect failures through the normal Nix logs; use
`--keep-failed` to retain a failed build directory.

The browser fixture data is generated from current source, not committed
snapshots. `./test-runner.sh test 'webui#*'` prepares it automatically. For local
component checks, build the same output used by CI and the fixture VM:

```sh
prepared_suite="$(nix build --no-link --print-out-paths .#webui-prepared-suite)"
VPSADMIN_WEBUI_AUTH_SOURCE_ROOT="$prepared_suite/product-source" \
  nix shell --inputs-from . nixpkgs#nodejs -c node --test \
  "$prepared_suite/lib/mock-api.test.cjs" \
  "$prepared_suite/lib/mock-session.test.cjs" \
  "$prepared_suite/lib/mock-auth.test.cjs"
```

The output is the prepared `tests/playwright/webui` tree at its root. Generated
role/locale metadata and configuration are under `lib/mock/metadata`, the 19 real
rendered auth views under `lib/mock/auth-views`, and the parser under
`php/webui-metadata.php`. `product-source` links the current auth templates,
renderers and locales used by the auth integrity check. Preparation also runs
this parser against the packaged PHP client. To repeat that check with an
explicit packaged application's Composer autoload:

```sh
nix shell --inputs-from . nixpkgs#php -c php \
  "$prepared_suite/php/webui-metadata.php" \
  /absolute/path/to/packaged-webui/vendor/autoload.php \
  "$prepared_suite/lib/mock/metadata"
```

`tests/webui-prepared-suite.nix` uses the frozen API bundle's test groups and a
builder-owned disposable MariaDB Unix socket. The ordinary spec helpers load
current core schema, all bundled API plugins and the synthetic admin/user seed;
Rack calls capture anonymous/user/admin descriptions and UI configuration in
English and Czech. The existing real renderers produce OAuth, recovery and
WebAuthn HTML before projection loads the scenario registry. Raw descriptions
and database state stay in temporary builder storage. No API or database service
is added to the browser VM.

Changing a declared API/plugin/config/seed, dependency, renderer/locale, scenario
or generator input changes the preparation derivation. All 19 browser scripts
share its realized output; ordinary Nix caching applies, with no promise of one
build across independent hosts. There is no fixture refresh/commit step. Missing
consumed actions, render assertions, profile mismatches, incomplete manifests or
PHP parsing errors fail preparation. Fix current source or the owning scenario's
explicit contract; do not restore old snapshots to bypass a failure. Full locale
files are inputs, so unrelated locale edits can also trigger preparation.

Fresh provenance records source/dependency/profile identities and output hashes.
The optional `.#webui-prepared-suite.reproducibilityCheck` builds two fresh stages
and compares HTML and metadata/configuration semantics. Only the existing spec
seed's random `core.transaction_key` value is excluded from equality; each output
retains its real generated value and every other field is compared. This does
not make handwritten scenario responses a proof of backend behavior. Coverage
is limited to the declared roles, locales and consumed actions; real API/wire
and physical backend tests retain their separate guarantees. Preparation and
browser speedup must be measured; unit/parser timings do not establish it.

## Scheduling costs

The pinned vpsAdminOS runner orders parent tests by positive integer
`schedulingCost`, default **10**. It shuffles each exact-cost group uniformly
once, then visits groups from highest to lowest cost. Costs are ordinal ranks;
their ratios have no meaning. Script/example order and test coverage are
unchanged. A focused script selection keeps its parent's rank once, without
multiplying it by the number of scripts, examples or retries.

This is a queue preference. The scheduler still admits the first parent that
fits available resources, so a lower-cost test can run while a higher-cost one
waits. Existing resource budgets, backfill, wakeups and the warned oversized-test
fallback remain in effect. Use `--test-order random` to restore uniform parent
ordering; the default is `--test-order cost-random`.

Set the attribute on the whole test returned by its suite definition:

```nix
{
  name = "my-test";
  schedulingCost = 5;
  # Existing machines, tags and testScript/testScripts follow.
}
```

Use these common groups rather than a unique cost for every test. Execution
bands guide authoring; they are not timeouts or enforced duration limits.

| Cost | Typical successful whole-parent VM execution |
| ---: | --- |
| 1 | At most 2 minutes |
| 5 | Over 2 through 5 minutes |
| **10 (default)** | Over 5 through 15 minutes, or not yet measured |
| 20 | Over 15 through 30 minutes |
| 50 | Over 30 minutes |

Review the cost when adding a test or materially changing its fixture, scripts,
repetition count, setup or other runtime work. Use an established band when
measured; otherwise retain 10 and note the uncertainty in ordinary change
records. Explicitly assign 1 or 5 to known short parents when useful. Keep
substantial equal-cost groups so their order remains varied.

Use completed native `Test '<path>' successful in N seconds` results from
representative CI runs, preferably several comparable successful full-parent
samples. Exclude queue/resource waiting, image prebuild and workflow builds;
do not sum parallel script/example times. Record run/job/attempt, source,
complete selected-script coverage, runner capacity, observed execution range
and classification rationale in ordinary review evidence. Compare a typical
value only across comparable fixtures and runners, and retain boundary
uncertainty. A changed fixture invalidates its old baseline; a cheap subset
does not establish a cheap full parent.

Update a rank when existing applicable evidence shows its classification has
changed. Do not start expensive CI solely to calibrate a rank, tune from one
failure/cold build/slow host, or add an automatic updater or duration registry.
Never alter CPU/RAM reservations, deadlines or assertions to fit a cost group.

## VPS public keys and user data

Run the standalone public-key deployment test with:

```sh
./test-runner.sh test vps/public-key
```

The user-data test has three independently runnable Debian scripts:

```sh
./test-runner.sh ls 'vps/user-data#*'
./test-runner.sh test 'vps/user-data#script'
./test-runner.sh test 'vps/user-data#cloudinit-config'
./test-runner.sh test 'vps/user-data#cloudinit-script'
./test-runner.sh test 'vps/user-data#*'
```

Each format supplies user data to the normal create and reinstall API calls and
checks its exact effect on the first start. The reinstall example creates its
own baseline VPS, verifies the old configuration, then requires fresh contents
and a new marker with the old marker absent. Script coverage also checks the
exported VPS ID, boot-time cleanup, and standalone wrapper/payload staging.
Cloud-init coverage checks successful completion and NoCloud seed configuration.
The separate `vps/reinstall-with-user-data-and-keys` regression retains the
combined key redeployment and reinstall transaction assertions.

Use `#*` to run all user-data scripts; the bare `vps/user-data` name requires a
script selection. Scripts run sequentially against shared VMs and a reusable
pool, with separate VPSes and markers. Each example stops its guest after use.
The old `vps/deploy-public-key-and-user-data` selector is replaced by
`vps/public-key` and `vps/user-data#*`. Both retain `vps-basic` CI coverage;
`vps-user-data` selects the user-data scripts and the combined reinstall test.

NixOS formats are not registered here. A published
`vpsadminos/minimal/x86_64/nixos/26.05` image is available, but the existing
cluster fixture does not establish guest routing and pinned input/substitute
access before the first-start rebuild, including an external flake URI that
survives reinstall. The image's default flake also needs a compatibility check
with the plain `nixos_configuration` handler's `NIXOS_CONFIG` invocation. Image
availability alone does not establish these prerequisites. No NixOS lifecycle
coverage is claimed by these Debian scripts.

## Authoring and maintaining qualification

Keep discovery, classification and affected consumers together in the change:

1. Register a new or renamed integration case in `tests/all-tests.nix` and its
   suite definition. Classify every exact runner script ID in
   `tests/ci-inventory.json` with its native test name, `backend`, `mock` or `wire`
   layer, operation groups and core membership. Never leave a declared case
   unassigned. `tools/ci_inventory.rb` checks source discovery and collisions;
   `tests/ci-tags.nix` consumes the same inventory rather than another case list.
2. Map production paths and test/helper consumers in `tests/ci-selection.yml`.
   Test-only edits select their own cases. Private helpers select their actual
   consumers; shared helpers select all consumers. Runtime code selects the
   guarantees it can affect, including cross-family callers. Subject names alone
   do not establish a dependency. All matching rules union; adding a narrow rule
   cannot override an overlapping broad one.
3. Use exact IDs or namespaced `ci-case-*` tags for individual cases,
   `ci-op-*` for operation families, `ci-core` for the reviewed critical set,
   and `ci-suite-backend`, `ci-suite-mock`, `ci-suite-wire` for inventories.
   Plain historical name/domain tags can overlap and are not exact identities.
   Keep local prerequisite declarations consistent with the checks run by the
   selection job.
4. Choose ordinary core/affected or extended weekly membership by guarantee.
   Larger topologies, repeated history/soak and exhaustive variants may remain
   weekly when ordinary cases preserve the required representative guarantee.
   A changed rare implementation or unique authorization, recovery or data-safety
   guarantee still needs its affected check. Selection records its deferred IDs;
   weekly residual coverage is explicit, not a claim that those cases ran.
5. Use the smallest faithful fixtures. Do not create/start a real VPS merely to
   obtain form rows or task states. Use offline topology fixtures for pure
   normalization/planning where appropriate. Transfer, migration, reinstall,
   replacement, backup and restore cases retain a known payload/checksum before
   the operation and assert its preservation on the destination/restored dataset.
6. Record runtime/resource impact in normal review evidence: revision and inputs,
   command/run and lane, selected/completed IDs, build/cache context, preparation
   and execution time, assigned runner work and VM resources where relevant.
   Separate queue delay and overlapping child times. Use measurements to remove
   unnecessary work; no per-test budget or aggregate duration gate is imposed.

Extend existing selector/accounting tests for private/shared consumers, mixed
changes, both old/new rename or deletion paths, unknown paths, exact tag
resolution and missing/extra/duplicate/incomplete execution. New tests must not
make declared inventory drift invisible. Compare the source inventory with actual
runner listing before calling a lane complete.

## Strict browser fixtures

Visible PHP page/form, navigation, session, role presentation, JavaScript and
localization changes should have a relevant browser assertion when practical.
Cosmetic/dead-code edits may need no new test, but run the nearest covered script.
Keep PHPUnit for isolated helper regressions.

The HTTP fixture must serve both PHP's `INT_API_URL` traffic and browser
`EXT_API_URL` traffic. Browser-only interception misses server-side HaveAPI
requests. Supply finite per-scenario metadata, users, CRUD/action responses and
state transitions. Do not build a general auth/token/node simulator or add a
product configuration seam for tests.

Declare expected method, path/query, body, relevant headers, ordering and
cardinality. Unexpected requests fail; teardown must also reject missing calls.
Polling/background requests need explicit finite allowances. Exercise success
and relevant API rejection, transport or malformed-response paths and assert
normal feedback, redirects and retry behavior. Cancellation, invalid CSRF and
forbidden form paths must make zero mutation calls. Never default to an empty
success response.

Keep real PHP rendering, sessions and CSRF logic. Ruby-owned auth/recovery pages
need coverage of their actual rendered templates and JavaScript; copied fake
HTML does not prove renderer behavior. Before retiring a real-cluster browser
assertion, identify its PHP mock replacement and the real API/node test that
owns the backend guarantee. Close any unique coverage gap in that owning layer.
Record pre-existing physical or pending coverage limits explicitly; retiring
the browser cluster does not automatically require closing those older gaps.

## CI selection, baseline and evidence

`tools/select_ci_tests.rb` emits structured selection with current policy
identity, changed paths, matching reasons, exact required IDs, local-check
obligations and deferred weekly IDs. Known shared inputs use the reviewed core
plus affected consumers. Unknown runtime/test paths and zero/nonexistent
selection fail with authoring instructions; there is no automatic full fallback.
Documentation-only paths skip integration only when the whole cumulative change
has no integration obligations. Renames/deletions keep both sides' obligations.

Ordinary CI diffs from the newest successful compatible qualifying ancestor,
using GitHub run artifacts, rather than only `event.before`. A cancelled or failed
predecessor cannot erase unvalidated changes. The semantic `policy_version`
controls baseline compatibility; mapping/inventory revisions record a new digest
without automatically requiring a new exhaustive run. Changing compatibility
semantics requires a reviewed version bump. Epoch 2 qualifies integration
coverage and its local prerequisites; epoch 1 mixed component receipts cannot
serve as its baseline. Their original evidence remains unchanged.

The API, migration, PHPUnit, Ruby component and RuboCop workflows run
independently through their original push, PR and manual triggers. Migration
also has a scheduled run. Check their outcomes separately wherever repository
policy requires them. The integration workflow neither invokes these workflows
nor imports their results. API full/core topics and their internal aggregate
keep their existing guarantees.

Selection records local prerequisites from `selector`, `inventory`, `workflow`,
`mock-component` and `http-log-protection`. The select job runs the selected
checks; `mock-component` uses the current prepared suite and its three Node test
files. Final integration qualification requires successful selection and complete
native results for every required test. It does not certify the independent
component workflows.
Changes confined to component specs skip native integration, except for API
spec helpers and support files consumed by preparation, which still select
mocks. Shared runtime inputs and mixed changes keep their integration
obligations.

When no compatible receipt exists, run an explicit manual `full` workflow at the
chosen source to bootstrap; legacy green jobs and empty/self diffs are not proof.
Weekly and manual full runs reconcile every backend, mock and wire script with
actual completed results. Full regression is not a mandatory exact-head gate for
every feature. Ordinary and exhaustive concurrency groups are separate; automatic
cancellation is disabled until cumulative replacement coverage is proven.

To publish a reviewed feature branch and request its first exhaustive bootstrap,
run these commands from a clean, committed checkout after the required review
and verification preparation:

```sh
branch="$(git branch --show-current)"
git push origin "HEAD:refs/heads/$branch"
gh workflow run ci.yml --ref "$branch" -f mode=full -f stop_on_failure=false
```

The dispatch requests every declared backend, mock and wire script plus every
local prerequisite. A successful complete receipt establishes the baseline;
the feature push alone may report that the baseline is missing. Later ordinary
pushes use the newest compatible successful ancestor. To request ordinary
qualification manually, use `-f mode=auto` at the chosen branch. A dispatch is a
request, not evidence of completion; retain its exact run ID and source SHA.

When retrying failed jobs or the aggregate within the same GitHub run,
successful prerequisite jobs retain their outputs. CI uses those outputs to
download exact artifact IDs and checks the originating attempt, repository/run,
event/ref/workflow inputs, clean source tree, flake lock, current policy/inventory
and complete selection. Selection and native artifacts stay in separate
directories until comparison. CI checks native results and captured evaluated
input bytes again without rerunning the successful job.

The final receipt records the current attempt and each producer's original
identity. Selection must succeed, and the native job must succeed whenever
native tests are required.
Missing or expired evidence and changed inputs fail qualification; CI does not
search for an older success. Reuse covers whole successful prerequisite jobs.
Resuming individual test cases or importing results from other runs is outside
this recovery path.

A complete run with required checks passing stays green regardless of duration.
Actual failures or missing required coverage fail. Generous hang/runaway limits
are separate safeguards; do not truncate assertions to satisfy a clock or rerun
unchanged passing checks solely because time elapsed.

`tools/ci_capture_results.rb` observes the pinned runner's native completed-script
and final-parent objects. It preserves atomic per-attempt outcomes and evaluated
inputs before parent completion; it changes no native result or scheduling.
Native accounting defers final qualification until producer and local checks
are validated. `tools/ci_qualification.rb` rejects missing, extra or duplicate
execution and records expected failures separately. A changed native interface
fails closed and needs adapter review. The preload applies only to the packaged
runner invocation.

Selection, source/input identity, completed case results, logs and qualification
receipts upload on success, failure and cancellation where the runner can execute
final steps. Completed passing evidence retains its valid scope even when later
work is interrupted; missing aggregate coverage does not relabel it as failed.
Reuse requires compatible source/input/check receipts, not source SHA alone.
Abrupt host loss can prevent upload; inspect retained runner state rather than
claiming missing evidence passed. Keep performance observations separate from
qualification status. CI retains one bounded run/job metadata snapshot with
queue/preparation timestamps and the sum of completed assigned-job durations.
The snapshot is marked incomplete while the final job is still running; do not
call it the final wall time or count never-assigned cancelled jobs as runner work.

## Isolated spec database

API and libnodectld specs use `tools/test_db.rb` to start a disposable MariaDB
server when no database is configured. Its startup explicitly disables
`innodb_snapshot_isolation`, preserving the current locking-read behavior of
the pinned MariaDB 11.4 development environment. MariaDB 11.8 enables snapshot
isolation by default; under that mode, existing concurrency checks encounter
snapshot conflicts instead of reading the current locked row.

The helper logs the actual server version, transaction isolation and snapshot
setting in the test output. This setting applies only to the isolated spec
database. Database upgrades need to qualify these locking semantics explicitly;
this helper does not configure application or production databases.

## Test layout and cluster definitions

- `tests/all-tests.nix` discovers cases; `tests/make-test.nix` delegates to the
  flake-exported vpsAdminOS framework and adds central metadata.
- `tests/configs/nixos/vpsadmin-services.nix` defines the real API/database and
  supporting-service VM. `services-up` checks startup, migrations, ports and
  packaged HaveAPI documentation. `webui-protocol` tests the PHP/API wire join.
- `tests/configs/nixos/webui-mock.nix` and `tests/suite/webui.nix`
  provide packaged PHP/nginx browser coverage without real backend nodes.
- Cluster node IDs/socket IPs come from `api/db/seeds/test-nodes.nix`.
  `api/db/seeds/test-1-node.nix` and similar seeds call `mkClusterSeed` with
  `nodeRefs`; Node and PortReservation data are generated for those nodes.
  `tests/machines/cluster/*.nix` import the same seed and pass its nodes to
  `mk-cluster.nix`. Keep additional node/topology setup in those existing homes.
- The service VM uses user networking plus an `eth1` socket link (default
  `192.168.10.10`), extended through `vpsadmin.test.socketPeers`, automatic
  migrations and test-only MariaDB/RabbitMQ/Redis credentials from
  `tests/configs/nixos/vpsadmin-credentials.nix` and `/etc/vpsadmin-test/`.
- PHP application/config/Composer/vendor/language/template code stays outside
  `webui/public/`; only browser entrypoints/assets belong in that nginx root.
