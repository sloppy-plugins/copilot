# Sloppy Copilot plugin

Standalone TypeScript integration using the public `@sloppy-plugins/sdk` and official
`@microsoft/copilot-sdk/extension`. It imports no Sloppy implementation. Vite bundles
the Sloppy SDK, WebSocket runtime and certificate-generation dependencies; the official extension SDK stays external
and is supplied by the Copilot host. Bundled dependency licenses are included.

## Install and run

Requirements: Node.js 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+, npm, Make, GitHub Copilot, and an installed `sloppy`
CLI. This folder can be cloned or copied on its own. From this folder:

```sh
make deps
make check
make install
make enable
make run
```

Standalone dependency setup uses public `@sloppy-plugins/sdk@0.1.2` from npm. The SDK must
be published before the default setup can succeed. `make package` bundles the
SDK and its runtime dependencies into `build/package`; `node_modules` and local
source dependencies are excluded. No packages are downloaded by the installed
extension. Set `SLOPPY=/path/to/sloppy` to choose a CLI, `NPM_REGISTRY` to choose a
registry, or `ARGS` to pass options through `make run`.

Development installs retain the Copilot SDK's Zod override to 4.6.7 for
GHSA-mrhx-c7xc-m3w5. Tooling also pins `cross-spawn` to 7.1.1 for the
[Windows command-injection fixes](https://github.com/advisories/GHSA-w3gc-668g-rf8f)
and `minimatch` to 11.0.10 for the
[shared-cache fix](https://github.com/advisories/GHSA-3924-r96c-gp9w).

Start Sloppy, enable **Settings → Service → Enable Sloppy service server**, and
pair the CLI using the [connection guide](https://github.com/sloppy-plugins/cli#connect-to-sloppy).
Plugins are installed and managed separately; Sloppy has no built-in adapters.
Use `sloppy plugins update` or the companion's version picker for replacements,
and `sloppy plugins remove` to uninstall a version.

If the `copilot` command is missing or not executable, startup reports how to fix
it in the terminal; confirm that `copilot --version` works before retrying.
Launch the installed adapter with `sloppy copilot` rather than running its bundled
launcher directly. Temporary Sloppy connection failures keep the native Copilot
TUI running and are recorded in private diagnostics.

For source testing, clone the public SDK repository separately and run its
`make deps build` first. Then select its TypeScript package explicitly:

```sh
make deps SDK_SOURCE=/absolute/path/to/sdk/typescript
make check
make install
```

Build that SDK from its own repository first. The source override is local to
dependency installation and does not modify `package.json`. Vite bundles the SDK
into the distributable, so an installed plugin has no dependency on the source
checkout. Both standalone examples include their own build tools, configuration,
licenses, tests, and Make targets.

## Behavior

The extension joins the foreground Copilot session with explicit permission
abstention (`no-result`). It observes permission, user-input and elicitation
events without making decisions. Only a validated submitted bubble proposal
invokes a native pending-request RPC. Accepted delivery is not completion:
only the native completion event resolves the bubble. Rejections reopen its
controls; native completion wins races with late delivery acknowledgements.
Dismissal closes only the mirror and never sends a native response.

Mappings preserve command/write/resource/tool permissions, session-scoped and project-scoped
approval, native choices and freeform input, typed schema fields and labels,
multi-select options, limits and required fields. Unsupported schemas use
explicit JSON rather than silently dropping options. URL authentication cards
never open a browser automatically. Notification hooks retain informational
updates and suppress duplicate permission/elicitation dialogs, background-agent
completion notices, and background-agent idle notices. Main-agent completion uses the
last public answer when the main loop becomes idle, without waiting for related
background agents or shells. Subagent output cannot replace that answer, and a
later session-idle event does not duplicate the completion notice. Hooks forward
updates through an authenticated loopback relay to the CLI execution's
Sloppy session; they do not create short-lived sessions of their own.
The plugin launcher owns one session host for its entire execution. Extensions
attach to that host without opening a Sloppy connection; replacing an extension
does not interrupt the session or discard native pending-request associations.
The host reconnects through the public SDK and closes when the launcher exits.
The generic CLI supplies the private execution directory and identity; all
Copilot-specific process setup and lifecycle code stays in this plugin.

Remembered command/file approvals use Copilot's resolved project location and
native location-scoped decision; path approvals remember the requested paths for
the session. File operations come from native before/after snapshots, not from
the presence of replacement content. Typed file and path metadata lets Sloppy
render headings, directories and access modes separately from terminal content.
Each Copilot launch uses a private snapshot of this plugin. Restarting Sloppy
updates its renderer but not an already running Copilot plugin; launch a new
`sloppy copilot` session to pick up adapter changes.

Service transport is TLS 1.3 with explicit mutual certificate approval. The CLI
compares the server SHA before launch; Sloppy prompts for the plugin's client SHA.
Each installed version has its own stable identity/pin profile shared with the
launcher. Use `sloppy plugins profile copilot@VERSION` to find its profile name.
Changed server fingerprints fail hard until explicitly replaced with
`sloppy --identity-profile PROFILE trust replace URL OLD_SHA NEW_SHA`
after independent verification. Updating from a plaintext service requires
updating both sides and relaunching the plugin, not only restarting Sloppy.

The SDK handles ownership, heartbeats, discovery, reconnect and resume.
Temporary disconnects preserve pending associations; a service restart fences
old work and never replays a decision. Requests first observed while disconnected
remain available in Copilot's native TUI. Errors are recorded in private logs,
never treated as successful native responses.
When Sloppy exits, the bridge silently reconnects in the background. Native
requests continue in Copilot without a mirror, and informational hook updates
are skipped while disconnected. Expected disconnects and restart fencing produce
no terminal diagnostics. Unexpected configuration, protocol and delivery errors
also use only the private `logs/client-sessions/` directory beside Sloppy's
connection file. Session-associated bridge errors appear in **SDK client log**
in Sloppy's Sessions window; startup and hook failures use local UUID filenames.
Records contain only the component, operation and an allowlisted error code,
not request contents or arbitrary error messages. Startup failures retain a
nonzero exit status without printing a Node stack trace. Copilot's own terminal
streams are inherited unchanged; notification hooks emit only their required
empty JSON response.

Use `make test` for standalone tests, or
`SLOPPY_SDK_SERVICE_BINARY=/path/to/SloppyService make test` for optional
real-service integration. Both paths use only the public SDK/API.

Standalone tests cover mappings, abstention, proposal arbitration, rejection,
completion races, dismissal and error reporting. Real-service integration covers
session ownership, restart fencing and running the copied notification bundle
without `node_modules`. Sloppy's separate native-Copilot regression tests exercise
actual pending-request RPCs against the Copilot TUI, using the embedded service's
native presenter interface for GUI-side answers; no bubble HTTP routes are used.

Author: Marat Abdullin <sloppy@xslc.org>.

## Install with Sloppy Plugins Management

Install [Sloppy CLI and Plugins Management](https://github.com/sloppy-plugins/cli#installation)
separately, then open the companion app or run `sloppy plugins manage`. Browse the
public catalogue or choose **Load Local…** and select this repository. The CLI
copies the plugin into Application Support and prepares its declared Node.js/npm
dependencies with progress and cancellation. Changes to this checkout do not
alter installed code. Sloppy receives plugin registrations and messages; it does
not download or execute plugin code.

The SDK dependency is pinned to a published npm version. Source builds use
`package-lock.json`; Git is needed only for Git sources or cloning the source
repository. Published npm releases contain the bundled runtime code.

Use the version picker to install an older release or replace an installed one.
The manager previews saved Actions that will migrate or be removed; choosing an already
installed version merges the two installations. Catalogue maintainers can use the
SDK's `sloppy-catalogue add-plugin` and `add-version` commands after committing the
plugin manifest and source. The catalogue embeds the full manifest and pins its Git commit or registry archive.

The `enable`, `disable`, and `run` targets select this checkout's exact plugin
version, including when multiple versions are installed.

The extension uses Copilot SDK 2 and requires a Copilot CLI with SDK protocol 4
and `@microsoft/copilot-sdk/extension` support. Upgrade the CLI with the SDK.

## CI and releases

GitHub Actions runs `make deps check pack` on Linux, macOS, and Windows for
pushes to `main`, pull requests, and manual dispatch. Node.js 22, 24, and 26 are covered.
The checks are standalone; Sloppy's service and native agent binaries are optional
integration-test inputs. Release tooling requires Python 3.11+ and an authenticated
GitHub CLI in addition to the build requirements above.

Pushing a stable `vX.Y.Z` tag triggers `.github/workflows/release.yml`
automatically. Publishing a stable GitHub Release also remains supported. The tag
must match `plugin.json`, `package.json` and `package-lock.json`, and its commit
must already be on `main`. Prerelease versions and GitHub prereleases do not
publish to npm's `latest` tag.

The pipeline checks out the exact tag, installs locked dependencies, tests and
builds one tarball. The `npm` job publishes that checked tarball with OIDC and
provenance. After npm succeeds, the final job creates a draft GitHub Release if
needed, attaches the same tarball, then publishes the draft. Existing release
notes are preserved. Duplicate triggers and retries skip identical npm uploads
and identical GitHub assets; different published bytes are never overwritten.

Create a GitHub environment named `npm` in `sloppy-plugins/copilot`. In the npm
settings for `@sloppy-plugins/copilot`, configure a
[trusted publisher](https://docs.npmjs.com/trusted-publishers/) with owner
`sloppy-plugins`, repository `copilot`, workflow filename `release.yml`, and
environment `npm`. Allow direct `npm publish` for the workflow. The repository
must be public for npm provenance. No npm token secret is needed.

npm requires an initial manual publication before its trusted publisher can be
configured. For the first release, download the `npm-package` artifact produced
by the release build and publish that exact tarball:

```sh
gh run download RUN_ID --repo sloppy-plugins/copilot --name npm-package --dir ./build/bootstrap
npm publish ./build/bootstrap/sloppy-plugins-copilot-VERSION.tgz --access public --registry=https://registry.npmjs.org/
```

Replace `RUN_ID` and `VERSION`, configure the trusted publisher, and rerun only
the npm job. It skips a bootstrap upload only when its SHA-512 integrity matches
the saved artifact exactly; it refuses an existing version with different contents.
A later version exercises the first actual OIDC upload. Dependencies install from
`package-lock.json` with `npm ci`; `make lock` refreshes that lockfile in a temporary directory so existing
`node_modules` cannot hide optional dependencies for other platforms.
`SDK_SOURCE` remains an optional local source override.

For subsequent releases, choose one version-bump command:

```sh
make version-bump                 # Increase the patch version
make version-bump BUMP=minor      # Or a minor version
make version-bump BUMP=major      # Or a major version
make version-bump VERSION=1.2.3   # Or an explicit greater stable version
# Review, commit, and push the source and GitHub mirror manually.
# Once the GitHub commit is on main and CI passes, tag that commit:
git tag vX.Y.Z
git push origin vX.Y.Z
# Alternatively, create a stable GitHub Release using the existing helpers:
make github-release-dry-run
make github-release
```

The bump keeps the plugin manifest and package metadata aligned without creating
a commit or tag. The first release can use the current version without a bump.
`github-release` requires a clean checkout, verifies the exact local commit is
available in the canonical GitHub repository, and rejects an existing tag that
points elsewhere. No registry upload happens during dependency setup, checks,
packaging, version bumps, or the release preview. For a failed publication, rerun the failed jobs. To start a new run manually,
select the existing tag as the workflow ref and pass that same tag as input:

```sh
gh workflow run release.yml --repo sloppy-plugins/copilot --ref vX.Y.Z -f tag=vX.Y.Z
```

Using the tag as the workflow ref keeps npm provenance tied to the source actually
built. GitHub Actions must be enabled and the `npm` environment must allow the
release to deploy. No npm token secret is used. Published package versions are immutable; different contents
require a version bump.
