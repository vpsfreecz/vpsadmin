# Porting vpsAdmin across platform releases

This guide covers vpsAdmin packages and modules during a platform release
port. See the separate guide for the host OS, container templates, images and
vpsAdminOS package set. [vpsAdminOS porting guide](https://github.com/vpsfreecz/vpsadminos/blob/staging/PORTING.md)

## Normal port procedure

Read the release notes for the target version in both official manuals before
changing the inputs. [NixOS release notes](https://nixos.org/manual/nixos/stable/release-notes) ·
[Nixpkgs release notes](https://nixos.org/manual/nixpkgs/stable/release-notes)

### 1. Update the standalone vpsAdminOS input

Start from a clean worktree. Select the intended upstream vpsAdminOS revision
with the repository updater:

```shell
tools/update_vpsadminos_flake.sh \
  'github:vpsfreecz/vpsadminos/<exact-revision>'
```

When the configured input URL already identifies the intended release, run the
tool without an argument instead. It updates only the `vpsadminos` flake input,
verifies that only `flake.lock` changed and creates an isolated
`flake: vpsadminos <old9> -> <new9>` commit. Inspect the locked vpsAdminOS
revision and its followed nixpkgs revision before continuing.

Do not bump unrelated flake inputs as part of this step.

### 2. Enter a fresh development shell

Do not reuse a shell created before the lock moved. Its exported
`VPSADMINOS_PATH` and `VPSADMINOS_GEM_VERSION` can still point at the old
source. Exit that shell, clear any carried values and enter the repository
shell again:

```shell
unset VPSADMINOS_PATH VPSADMINOS_GEM_VERSION
nix develop .#vpsadmin
```

The new shell binds those values to the updated flake input. The regeneration
tasks prefer `VPSADMINOS_PATH` when it is set and preserve an existing
`VPSADMINOS_GEM_VERSION`, so a stale environment would generate metadata for
the wrong source.

### 3. Regenerate the node package metadata

Refresh the affected node packages:

```shell
rake vpsadmin:gems:nodectl \
  vpsadmin:gems:nodectld
```

Both tasks depend on the `libnodectld` metadata task, so it is refreshed in the
same run.

The package Gemfiles pin the vpsAdmin application gems. Update those exact
requirements only when the corresponding vpsAdmin application version changes.
The OS gem versions and constraints come from the selected vpsAdminOS source;
do not add hand-written OS version pins to the package Gemfiles. When the OS
source changes a dependency constraint, the generated metadata must reflect
that source manifest.

During regeneration, the tasks temporarily replace the selected source gems
with local paths, run Bundler and Bundix, and then restore each tracked
Gemfile. Their intended outputs are the matching `Gemfile.lock` and
`gemset.nix` files. Review the generated files together and confirm that:

- the vpsAdmin application requirement still matches its tracked Gemfile;
- `libosctl`, `osctl` and `osctl-exportfs` match the selected vpsAdminOS source;
- the lock and gemset describe the same direct and transitive dependencies;
  and
- unrelated gem versions and hashes did not move without a source requirement
  that explains the change.

Use the broader `rake vpsadmin:gems` task only when dependencies across other
packaged components also changed.

### 4. Port the Nix modules and build affected configurations

Port the vpsAdmin modules and configurations under [`nixos/`](nixos/) to the
target release. Replace options that the target release renamed or removed.
Check changed defaults and set values explicitly where services rely on the
previous behavior. Update calls to package APIs that changed.

Select enabled configurations that exercise the affected modules on the target
inputs. Use the existing vpsAdmin integration fixtures where they cover the
changed options. In a Confctl deployment checkout, use `confctl ls <pattern>`
to confirm the selected machines and `confctl build <pattern>` to evaluate and
build those configurations. [Integration fixtures](tests/README.md)

Inspect the evaluation output and build logs even when the build succeeds.
Fix warnings attributable to the port, then rerun the affected evaluations,
builds and tests.

### 5. Verify the packaged programs

Follow the existing
[Node package source isolation](docs/agent-instructions/testing.md#node-package-source-isolation)
procedure. Its materialized check validates the frozen locks, loads the native
extensions and runs the packaged `nodectl`, `nodectld` and exportfs help paths.
Run it once for the final candidate. The same procedure names the focused
`admin/nodectld-minimal-watchdog` integration case for service qualification.

Use [`tests/README.md`](tests/README.md) to select any additional case required
by behavior changed in the port. For example,
`admin/nodectl-read-and-queue-control` exercises the real nodectld control
socket and RPC path when those interfaces or their packaging changed. Do not
turn a routine input update into an artificial version matrix or a full test
suite.

Run the normal repository hooks on the final changes. Keep the updater's
isolated lock commit and the generated metadata changes reviewable.

## Versioned inputs

| Input | Owner and effect |
| --- | --- |
| Standalone vpsAdminOS source | `inputs.vpsadminos` in [`flake.nix`](flake.nix), locked in [`flake.lock`](flake.lock). The standalone `nixpkgs` input follows `vpsadminos/nixpkgs`. |
| Node package requirements | `packages/{libnodectld,nodectl,nodectld}/Gemfile`. These files pin the corresponding vpsAdmin application gem. |
| Generated node package metadata | `Gemfile.lock` and `gemset.nix` beside each package Gemfile. These include the selected source's `libosctl`, `osctl` and `osctl-exportfs` gems. |
| vpsAdmin application version | [`VERSION`](VERSION) and the component version files updated by [`vpsadmin:version`](tasks/release.rb). A platform port does not require an application version change. |

Update other component locks only when their own dependencies change.

## A consumer with a different platform pin

For a deployment with its own vpsAdminOS or nixpkgs pin, evaluate and build
the affected host configurations with the exact inputs in its flake lock.
After a separately authorized rollout, check the running nodectld service
and its control socket with `nodectl` as root. [nodectld operations guide](docs/operations/nodectld.md)

## Other port surfaces

Check these surfaces only when the selected releases affect them:

- Ruby and native extensions. Keep the interpreter, native gems and libraries
  in one package closure.
- API declarations. Follow
  [generated client synchronization](docs/api-schema-export.md#generated-client-synchronization)
  when the declared API contract changes.
- Database schemas and persisted state. Keep migrations separate from a
  package-set port and do not change `system.stateVersion` as a side effect of
  moving nixpkgs.
- WebUI, PHP and Composer dependencies, but only when their selected inputs
  change.

The [testing and CI guide](docs/agent-instructions/testing.md) owns component
checks, integration selection and CI qualification.

## Compatibility and rollback

A package-set port should not change API, node protocol, database or on-disk
contracts without an explicit migration plan. Keep old and new vpsAdmin,
vpsAdminOS and deployment revisions compatible through the intended rollout
order.

Rollback to the previous vpsAdmin revision to restore its standalone
vpsAdminOS lock and generated package metadata together. Roll back an actual
consumer through its owning deployment procedure so its vpsAdmin package set,
vpsAdminOS source, Ruby interpreter and native extensions move together. A
generation rollback does not undo database migrations or data written by new
software.

Record the exact vpsAdminOS and followed nixpkgs revisions, the generated-file
diff and the checks run in the review. Do not combine an unrelated application
release or deployment-channel update with the platform port.
