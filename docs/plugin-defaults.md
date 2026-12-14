# Decision: bundled plugins follow their default until someone chooses

Accepted: 2026-12-07. Replaces the 2026-11-03 decision that froze each
profile's state the first time it saw a plugin.

A bundled plugin is On, Off, or unset. Turning it on or off in Settings saves
that choice, and it outlasts later default changes even when it matches the
current default. An unset plugin follows the default of the running release, so
changing a shipped default reaches everyone who never chose. Channels remains
required.

Disabling a plugin can stop behavior as well as remove navigation. Reminders
owns local due notifications, for example, and Workflows provides the controls
for workflows that run on the relay. Enabling one adds navigation and behavior.
Before changing a default, weigh what people who never chose gain or lose on
upgrade.

## Storage contract

Browser `buzzodz.plugins.v1` and native `bundledOverrides` hold only choices; a
missing entry is unset. Use the existing plugin settings stores and native
registry lock. Do not add activation-time usage queries or a second preference
owner.

The record format is unchanged, so earlier releases still read it. Those
releases fill in every missing entry with their own defaults when they open a
profile, and this release then reads those entries as choices.

When a bundled plugin replaces an installed one, the install's on/off carries
over as a choice. Reset clears every choice.

## Profiles saved before choices were tracked

Earlier releases saved every bundled plugin's resolved state, so a saved value
cannot show whether someone chose it. On first read, this release treats a saved
value that matches the current default as unset, and one that differs as a
choice. Someone who chose the value that is now the default loses that choice,
and will follow a later change to that default.

This cleanup runs once per profile. A `choices-only` marker beside
`registry.json`, or the `buzzodz.plugins.v1.choices-only` browser key, records
that it ran. The marker stays out of the settings record because earlier
releases reject or drop unknown fields there. Fresh profiles get the marker on
their first read.

Profiles from before any plugin state was saved keep the defaults they had then:
Bestie Off, Reminders and Workflows On. Both stores read these from
`src/plugins/legacy-defaults.json`. They are saved as choices. Detect such a
profile before initialization creates local state:

- Native: the plugin-profile directory already exists. Older catalog reads made
  that directory and its lock file even if no `registry.json` was saved.
- Browser: plugin settings or a `buzz-client.v1:<viewer>` record already exists.
  The app reads the plugin catalog before initializing client storage.

A new device, new local profile, or cleared browser storage counts as fresh,
even if the account has older relay data.

Corrupt or unreadable settings require recovery. A native read that cannot save
the cleanup still serves the resolved state and retries on the next read.
Explicit edits and resets still report write failures. The browser requires its
write before it returns a usable catalog.

## Required checks for a default change

Cover fresh first launch and reopen, an untouched profile following the new
default, explicit On and Off kept across the change, and reset. Keep these in
the storage tests.
