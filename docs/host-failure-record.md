# Host failure record

The host failure record is off by default. On a signed macOS Beta build, set
`BUZZ_HOST_FAILURE_RECORD=1` in the app process environment at launch to keep a
local record of failures. It works independently of performance capture.

## What the file contains

The first JSON line contains only `last_flush_ms`, the host's UTC Unix time in
milliseconds when it took the published snapshot. The remaining lines
are in order of their most recent occurrence. Each line has these five fields.

| Field | Allowed values |
| --- | --- |
| `kind` | `window_read`, `window_send`, `agent_relay`, `auth`, `socket`, `host_process`, `web_process`, `app` |
| `outcome` | `failed`, `network`, `timeout`, `refused`, `rate_limited`, `client_error`, `server_error`, `unexpected_status`, `closed`, `capacity`, `terminated`, `started`, `stopped`, `panic` |
| `first_ms`, `last_ms` | Host UTC Unix milliseconds. The first and most recent occurrence. Unsigned 64-bit integers. |
| `count` | An unsigned 32-bit occurrence count from 1 through 4,294,967,295. |

All strings are fixed enum values. The host keeps only HTTP failure classes.
It discards status numbers, socket close codes, channel IDs, pubkeys, URLs,
tokens, paths, request and response bodies, message text, and panic details.

## Retention and restart

The ring holds 400 rows at most. The published file uses at most 61,440 bytes
(60 KiB), including its first line. A write stages up to one extra 60 KiB
copy beside it. A later write replaces staging data left by an abrupt stop.
The host drops the oldest rows to meet these limits. Repeated occurrences of the same kind and outcome merge if
at most ten minutes have passed since the last occurrence and no app or page
lifecycle marker intervened. Lifecycle rows always keep their own position.
There is no age-based expiry.

The host reloads the saved rows on startup and saves a start marker. A dedicated
thread checks for changes every five seconds. A clean exit requests a save
immediately. The panic hook attempts an immediate save if it can take the
record locks. An abrupt host kill can lose everything after the
last successful flush, normally up to five seconds. Failed or delayed I/O can
extend that gap. A host kill, an OS crash, or a panic before record setup may
produce no terminal marker.

An `app` / `stopped` row marks a clean exit after shutdown. An `app` / `started`
row with no later stop has a potentially incomplete tail.

The WebKit process-end hook depends on [the shared recovery handler](https://github.com/block/buzz-app/pull/4995).
Once wired, it will save a `web_process` / `terminated` row before recovery.
The next `web_process` / `started` row will trigger a save to record the new
document load. An intervening app start shows that the host relaunched.
A document load marker establishes that the new page started loading.

## Access and consent

The file is `relay-failures.jsonl` in the desktop bundle's app data directory,
as resolved by Tauri. On macOS that is
`~/Library/Application Support/<bundle identifier>/relay-failures.jsonl`.
The current snapshot and its staging file use mode `0600` on Unix. The
desktop account and processes with its access can read them. This includes a
local agent with shell access under the same account. OS administrators and
accounts granted access by filesystem policy may also have access. Windows uses the access control inherited from the
account's app data directory.

Stable and Beta builds can share the same bundle identifier and app data
directory. If two opted-in Beta hosts share that directory, the first to
acquire the file lease keeps the record. The second prints one line to
standard error and continues without recording for that run. [Release channels](releases.md#distributor-channel-selection)

If the saved record is something other than a regular file, or its Unix
permission bits differ from `0600`, the host leaves it in place and disables
recording for that run. The host prints `Could not start the host failure record`
to standard error. There is no in-app signal or automatic repair.

The host reads the opt-in at startup. The packaged version must have a
`beta.N` prerelease with a positive integer `N`. macOS then verifies the running
app's Apple Developer ID signature. The check accepts any valid Developer ID
Application signer. Stable, preview, development, unsigned
and other platform builds cannot enable the recorder with the launch flag.
With recording off, the host leaves existing files alone and starts no writer.

To set the variable for a GUI launch, use the macOS `open --env` option with
your installed Beta app path. Start from a closed app so macOS starts a new
process. This example uses the default install path.

```sh
open --env BUZZ_HOST_FAILURE_RECORD=1 -a "/Applications/Buzz Beta.app"
```

The command uses the macOS `open` interface. A live GUI launch with the flag
has yet to be tested.

The record stays on the device. The app provides no command to fetch it. To
share it, the desktop account holder or someone with file access must copy
it. The timestamps may reveal when the app was in use.
