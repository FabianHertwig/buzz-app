# Plugins

## What they're for

Plugins let people and agents build new product experiences in Buzz with code,
without changing the app. A designer can build an experimental Channels page on
real data, a team can add a rich integration to conversations, and someone with
the installed app can extend it on the fly, with no upstream contribution and no
dev server.

A plugin can be substantial: several pages, panels, settings and agent tools. It
builds with ordinary React components, the session's shared data (channels,
messages, profiles, agents) and a small set of extension points. The app keeps
navigation, Settings, installation and error boundaries, so a plugin whose page
fails to render doesn't take the rest of the app with it.

Bundled plugins and installed ones use the same contracts. Much of the app
(Channels, Agents, Inbox, GitHub, the agent harnesses) is built as bundled
plugins, and those are the best examples.

## Cordis in brief

Plugins run on Cordis (`@deepseek-ai/cordis`), a small library for services and
lifetimes. Each plugin gets a Cordis context, `ctx`:

- **Services.** The app provides everything through named services: `pages`,
  `react`, `shortcuts`, `notifications`, and so on. A plugin lists the ones it
  needs in `inject`, and its `apply(ctx)` runs only once all of them are
  available.
- **Lifetimes.** Everything a plugin registers through `ctx` belongs to it. When
  the plugin is disabled or replaced, or a service it needs goes away, Cordis
  cleans all of it up. Wrap anything else you start (timers, listeners,
  processes) in `ctx.effect(() => cleanup)`, and it's cleaned up the same way.

So a plugin never has to track its own teardown, and an update can swap it out
while the app runs.

## Stability

**Treat every specific as unstable.** The API is a preview tied to the host
version, nothing is promised across versions, and the author types are versioned
`0.0.0-preview.2`. The code is the reference: the author types in
[`src/plugins/author.ts`](../src/plugins/author.ts) and the bundled plugins in
`src/bundled/`.

A plugin that needs a newer host can say so: a manifest's `minBuzzVersion` stops
an older Buzz from installing it, updating to it or running it (see the
[authoring guide](plugin-authoring-guide.md#contract-rules)).

Some parts change less often than others:

- **Steadier:** the envelope (manifest, `inject`/`apply`, `ctx.effect`), owning a
  whole page or panel, host access grants, agent tools (`addTool`), shortcuts,
  notifications, settings cards, the host's UI controls, and opening plugin pages,
  Home and Settings.
- **In between:** decisions, and renderers for links and code blocks.
- **Expect breakage:** the relay session read model, conversation contributions,
  sidebar sections and rows, the conversation in view (`conversationFocus`),
  the Solo region and backdrops, agent hooks and the
  harness kit, artifact storage, the plugin installer, federated identity, the
  browser view, and where pages and panels are placed.

## Trust

**Installing a plugin means trusting its author completely.** Plugins aren't
sandboxed. They run as ordinary JavaScript inside the app, with the same reach as
the app's own code. A plugin can read anything the app can, act as you on the
relay, and reach your machine through the app. The manifest's access list
(commands, processes, network origins, files) says what a plugin means to use so
the host can wire it up. It isn't a boundary, and a plugin that wants to get
around it can. Install only plugins from authors you'd trust with your account
and your computer.

By default, unsigned plugins can run and supplied signatures are always verified.
Set `BUZZ_REQUIRE_PLUGIN_SIGNATURES=1` to require signatures, or use a
[plugin trust file](plugin-trust.md) to allow only signed plugins from specific
publishers. Manage the file with `buzzodz plugin trust`.

### Saved credentials

A plugin can declare credential slots in `host.secrets` for access review.
Buzz reads these permissions from the installed package and leaves them out
of the shared plugin list. Older versions can still manage other plugins,
but can't run a package that declares slots. After an update, use **Roll
back** to restore a compatible version if available. Entering a credential
isn't available yet.

Saved values live outside every app data folder, profile and
plugin home, under the OS account's home in
`.buzz-plugin-vaults/<build>/<home ID>/`, one folder per plugin home. Copies of
Buzz using the same plugin home share its saved credentials; a copy using
another plugin home never sees or removes them. Plugin profiles in one home
keep their values apart but share that home's keys and cleanup.

Buzz creates the vault folder on the first attempt to save a credential.
Once the folder exists, reading or managing credentials can create lock
files. Only saving can create a key. Buzz treats an absent vault folder as
empty and refuses an unsafe, unreadable or partially written vault.

`.buzz-plugin-vaults` may be a link to a folder of your choice, but the folders
Buzz makes inside it can't be links. On macOS and Linux, that folder and the
ones Buzz makes in it must be yours and writable by no other account, or saved
credentials are refused. Buzz checks those folders, not the path to them, so
choose a location whose path other accounts can't replace.

The first save binds the plugin home, permanently, to the app data location
that saved it. Only Buzz using that data folder can save, read, clear or reset
the home's credentials; another copy, or the `buzzodz` CLI, can still manage
plugins there. Neither Reset nor Sign out and erase removes that binding, even
after a failed first save. So if you keep a custom plugin home (`--home` or
`BUZZODZ_HOME`) but move or lose the app data folder that saved in it, that
home can't save or use credentials again. Buzz doesn't move or take over
another location's credentials.

Each value is encrypted with a key from the OS credential store that belongs
to that plugin home, build and signed-in identity, bound to its home, profile,
plugin, slot and request policy. The plugin, slot, profile hash and identity
stay readable so management can remove rows without any key; that metadata is
only checked for shape until a row is decrypted.

- A row whose key is missing, denied or wrong is unreadable, never treated as
  absent. Only an explicit reset clears it. Reading never creates a key.
- Changing a slot's request policy, disabling, uninstalling or recovering a
  plugin removes its saved values before the change applies. Changing only a
  label keeps them. While any credential is in use, plugin management may
  briefly report it's busy, even for an unrelated plugin.
- Sign out is recorded beside the app's data, shared by every copy using that
  data folder, and the next launch finishes it: it removes the departing
  identity's key and saved values from the plugin home bound there, and Sign out
  and erase removes every identity's. Credentials in a plugin home bound
  elsewhere are left alone, and so is anything first saved in a plugin home
  that held nothing when you signed out. Until the sign-out finishes, saved
  credentials refuse every use, and enabling, installing, updating, rolling
  back or recovering a plugin is refused too. Disabling and removing still
  work, and report when they couldn't remove saved values.
- If the copy whose data folder a plugin home is bound to signs out and
  doesn't finish, any copy using that plugin home finishes the recorded cleanup
  at launch, without taking over the credentials. If an older build started
  a separate sign-out there, open that copy to finish its own request.
- Older builds can finish the native sign-out or erase using the same marker.
  Saved plugin credentials stay unavailable until a newer Buzz finishes their
  cleanup. It preserves keys and data created after the native sign-out.
  If Buzz stops between writing the two records, reopen the newer Buzz to
  finish signing out. An older build may still miss the marker in that case.
  If that build signs out separately before the erase reaches it, Buzz
  warns you to request the erase again so it can protect any newer data.
  Sign out and erase is unavailable while `.buzz-foundation` is a link.
- If the human key or other required data couldn't be removed, Buzz stops
  before opening the account, even when it started from another data folder.
  The next launch retries the unfinished work.
- If Buzz can't read a pending sign-out, it doesn't start and removes nothing.
  Open the newest Buzz you've used: an older build can't read a newer build's
  record. If it still won't start, the record is damaged or its folders can't
  be trusted. Leave it in place and ask for help in the Buzz community.
  Deleting, renaming or changing the permissions of the record or vault folder
  can leave keys you meant to erase.
- If a plugin home's credentials folder can't be checked, or has lost a file
  its first save made, Buzz still opens, but that home's saved credentials are
  unavailable. Signing out still finishes: removing saved credentials is its
  only optional step. If a credential is in use, the credential store refuses,
  or the folder is damaged or missing, Buzz removes your key and local data as
  usual, warns that some saved credentials may remain, and opens without using
  any until it opens again. It won't try to remove them again, so restoring
  their storage, or signing in again later, could make them usable. If the
  plugin home itself can't be found when you sign out, its credentials are left,
  and Buzz may not warn. Restoring an older copy of these folders isn't
  detected: Buzz works from what it finds.
- On macOS and Linux, files and folders are synced before a first key is
  created, so an erase finds every key even after a crash or power loss. Windows
  flushes files but can't flush folder entries: after a Windows crash or power
  loss, a home's binding, a new owner's registration, a pending sign-out, its
  finished record, a saved change or a removal may be lost. Buzz then works
  from what the disk kept, so a key may outlive an erase, or a sign-out may need
  repeating.

Being in the same process also means a React error boundary can't contain an
infinite loop or undo a side effect. If a plugin freezes startup, launch with
`BUZZODZ_SAFE_MODE=1` to pause installed plugins for that launch.

## Writing one

Start with the [plugin authoring guide](plugin-authoring-guide.md). Agents also
get it as a tool inside Buzz. For a quick start without the app, see
[`examples/plugins`](../examples/plugins/README.md).

To add to the plugin API itself, or to decide whether a feature belongs in the
app or in a plugin, read [designing plugin APIs](plugin-api-design.md).
