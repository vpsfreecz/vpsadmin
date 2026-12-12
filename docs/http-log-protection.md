# HTTP logging and OAuth callbacks

The NixOS frontend and WebUI modules protect API, authentication and PHP
request logs by default. Their nginx access records retain client address,
method, normalized path, protocol, status, response size and timings. They
omit queries, request headers, bodies and response headers. Request errors on
these virtual hosts go to `/dev/null` because nginx error messages can include
the original request. Console, download and unrelated nginx hosts keep their
existing logging behavior.

API and authentication frontends replace forwarding headers with the address,
host, scheme and port observed by nginx and discard alternate forwarding
headers. A deployment behind another trusted proxy must configure that trust
explicitly. PHP frontends and the standalone PHP backend send exactly one
`Referrer-Policy: strict-origin` header in the default configuration.

API and PHP HAProxy instances default to `logRequests = false`; the existing
option can override this policy. PHP-FPM keeps native error logging and worker
output capture enabled, with `error_log = syslog` as its default destination.
The PHP application records a fixed category for a failed code-bearing OAuth
callback and retains ordinary native diagnostics outside that callback. These
logging settings leave request values, authentication and sessions unchanged.
TLS and redirect behavior is described below.

## TLS and customization

The private nginx module applies the policy to the fully merged product host
records. A protected host with `forceSSL = true` renders as one host with
`addSSL = true` and an early HTTP-only redirect. This keeps the existing host
key, aliases, default-server identity, certificate settings, listeners and
service locations. The redirect uses the configured `redirectCode` and the
untouched `$host$request_uri`, before Basic authentication or maintenance.
HTTPS retains the normal authentication and service behavior.

When nginx generates an HTTP ACME challenge location, that prefix bypasses
the redirect and keeps nginx's ordinary challenge handling and auth exemption.
DNS challenges receive no exemption. Existing `addSSL`, `onlySSL`, `rejectSSL`
and per-host overrides remain available; mutually exclusive SSL modes remain
invalid.

Explicit listener lists are retained, including lists containing only HTTP or
only TLS listeners. The old two-server `forceSSL` renderer could leave one
server without a listen directive, causing nginx to add an implicit listener.
The protected single-server representation does not synthesize that listener.
Declare both listeners when both are required.

Arbitrary server-level rewrite text can affect exempt HTTP ACME requests, and
custom headers can also apply to HTTP redirects. The module does not interpret
or rewrite such snippets. Operator overrides that restore raw request logging
also override the protection; inspect the final generated configuration after
customization.

## Deployment boundary

These defaults protect persistent request logs. The cache can remain between
nginx and HAProxy and retain its existing cache behavior. Its shared-memory
request records are outside this policy. The default NixOS cache service
does not run a collector that writes those records to persistent storage.
If a deployment adds vinyllog, vinylncsa or another collector, configure
its persistent output to omit callback queries, credentials, cookies and tokens.

Inspect each intermediary's configured log destinations. Uncontrolled external
proxies, errors before nginx selects a virtual host, and sensitive values
embedded in URL paths are outside this per-host query/header guarantee.

Deploy the public-edge protection before the matching PHP backend policy,
and enable callback traffic once both are in place. Keep the persistent-log
protections on rollback.
The defaults do not establish privacy for an existing running deployment;
verify its actual frontend, intermediaries, backend and native log destination.
No database migration or coordinated node update is required.

## Cache service on NixOS 26.11

The `vpsadmin.vinyl-cache` options configure NixOS `services.vinyl-cache` with
its default package. Existing `vpsadmin.varnish` settings still work and emit
rename warnings. Change the prefix to `vpsadmin.vinyl-cache` to clear the
warnings.

The cache passes non-metrics API requests through and caches public metrics
responses for 60 seconds. The native cache handles authorization and cookie
exclusions. The module requires the NixOS 26.11 package set. The repository's
26.05 root input is outside the module's supported evaluation context.

TCP listeners use the upstream service options. UNIX listeners use its supported
`extraCommandLine` interface because the 26.11 listener type and assertions
contradict each other about whether a UNIX port must be null. UNIX ports must be
null; abstract sockets cannot specify a filesystem mode. A filesystem socket keeps
the configured address and mode. Its parent directory must be writable by the
service's dynamic `vinyl-cache` user. Site configuration can extend
`RuntimeDirectory`, but must retain the package's existing `vinyld` directory.

The module configures no persistent storage or external VMOD. The default cache
uses `100m` of in-memory storage plus transient storage; its contents are
disposable. Switching from Varnish replaces the service and can interrupt
requests. The cache starts cold after either an upgrade or rollback.
Keep the complete previous configuration, input lock and system generation for
rollback, including the former socket-directory ownership.

Vinyl Cache 9 changes branding in the Server, Via and X-Varnish headers and
corrects absolute-form URI handling. Response headers are not byte-identical to
Varnish 8.

The parameterized module and native cache checks live in
[`tests/oauth-client-log-protection`](../tests/oauth-client-log-protection).
Run the complete module, nginx and Vinyl composition with
`nix build --print-build-logs .#checks.x86_64-linux.oauth-client-log-protection`.
The check uses the production input only to render and verify the legacy
`worker_processes` directive. A dedicated, pinned NixOS 26.11 input supplies the
current module JSON and the native nginx/Vinyl test environment; the production
root input is unchanged. The JSON field `runtime.varnishVcl` contains the
generated product VCL, and `runtime.vinylTest` selects the matching `vinyltest`
executable. The `varnish.vtc` fixture retains metrics hit/miss/TTL and uncached
OAuth wire-value checks with the current `vtest` and `vinyl` commands.

CI runs the named check as the `http-log-protection` local prerequisite when the
fixtures or their owning modules change. Coverage excludes installed PHP and
application login.
