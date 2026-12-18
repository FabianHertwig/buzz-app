# Isolated JavaScript on macOS

The [plugin contract](plugin-authoring-guide.md#isolated-javascript-on-desktop)
isolates an untrusted script. Installed plugins themselves still run inside
the trusted app. No guest code enters the WebView interpreter. Each frame
gets a new QuickJS process, so no guest state survives across snapshots.

Only the main packaged page can probe the runtime. The host checks its own
Developer ID and hardened runtime, the nested app's path, signature, team,
identifier and exact sandbox-only entitlements, then compares the suspended
child's signing hash and requirement before resuming it. The child starts
in `/` with an empty environment, a private socket on stdin/stdout and
stderr redirected to the null device. It checks for kernel denial of a
loopback bind before accepting bytes. App Sandbox itself permits access to
the helper's container. No file API is installed in the interpreter. Never
store data or grant extensions to this helper.

The initial probe runs an identity function. Each subsequent render repeats
the signature and sandbox checks. A page generation and single-use random
reservation bind the job to the initiating page. Reload cancels the jobs.
Each of the three frames uses a big-endian 32-bit byte count checked before
allocation. The supervisor requires a valid JSON result, clean exit and EOF.
It kills and waits for the child on failure. Guest diagnostics stay private.

| Limit | Enforcement |
| --- | --- |
| 16 MiB VM heap, 512 KiB VM stack | Allocator exits on exhaustion, interpreter checks stack depth |
| 96 MiB peak RSS | Reject on final Darwin resource accounting, separate from the hard VM heap cap |
| 1 CPU second | Child resource limit and final CPU accounting |
| 1.5 seconds wall time per native reservation | Supervisor checks during I/O and exit, child also has a three-second alarm |
| 4 reservations, 12 starts per rolling second | Native process-wide admission including probes |
| 8 sessions, 16 opens per rolling second | Plugin manager |
| 1.8 seconds per render | Includes bounded admission retries and IPC |

## Build and verification

Run `bash scripts/test-isolated-js.sh` from the activated repository on
macOS. It builds the release helper, ad hoc signs a disposable nested test
app, exercises static and live validation with a test requirement and runs
synthetic success, exhaustion, timeout, cancellation and recovery cases.
It also checks rejection of the unsigned host and missing sandbox. macOS may
retain a container for the test identifier. No desktop launch is needed.

Distribution stays off unless the macOS build explicitly opts in with
`BUZZ_BUILD_ISOLATED_RUNTIME=1` as a repository variable. The workflow
builds and signs the helper separately, adds it through Tauri's macOS files
map at `Contents/Helpers/IsolatedJS.app` and checks the signed DMG again.
Never sign nested code with the outer entitlements.

Before enabling distribution, verify on both Intel and Apple silicon with
a disposable Developer ID candidate that the signer preserves the nested
signature, the final package and updater archive pass strict validation,
and Gatekeeper and notarization succeed. Verify the actual packaged WebView
probe, raw byte transport, repeated renders, resource denial, fallback and
reaping during reload and quit. Repeat with a missing, modified or wrongly
entitled helper and confirm no service appears. Ad hoc checks alone cannot
establish those results.
