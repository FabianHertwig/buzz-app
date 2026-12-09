# Bestie

Bestie is the account-saved default agent. The selection is the private
`main-agent` record shared with Solo's default-agent owner; this plugin adds
settings and lifecycle maintenance, not another selection store.

## Getting started

Bestie starts On for fresh local installs. Upgrades preserve existing saved
choices and retain Off for existing profiles without a saved Bestie choice.
The browser and native plugin storage owners persist that decision; a deliberate
plugin-settings reset uses the current On default. This enables Bestie settings and legacy conversation entry,
not automatic agent creation or messaging. See [plugin defaults](../../../docs/plugin-defaults.md).

### Conversation

The existing one-to-one DM lives in Direct messages. Pinned agents start
separate temporary chats and do not replace that DM's history or drafts.
The retired `buzz.bestie/bestie` page remains registered for saved navigation
and plugin links, resolving in place to the ordinary conversation owner.
Persisted thread and inline-thread routes open over the ordinary DM composer;
panel routes retain their channel and content address. Unqualified entry finds the newest verified, unarchived,
non-cached exact DM, or opens it through the shared direct-message service.

There is no special sidebar row, unread projection or search destination.
Bestie settings and background effects remain registered; selection, memory,
channel membership and check-in timers are unchanged.

### The Bestie tab

The agent you made your Bestie (with **Make my bestie** in Agents) gets a
**Bestie** tab on its agent page. **Change** picks
another agent and asks before replacing your Bestie. A remote agent, hosted or
on another device, can be your Bestie too. Change, **Make my bestie** and **Make
my Bestie again** offer it, and say before saving that some bestie features
aren't available with remote agents, as **Choosing a Bestie** does: one
question, the replacement's, when it replaces your Bestie. A Bestie on another
device shows no tab, as its instructions and timers aren't on this device; its
card's **Remove as bestie** still removes it, as that saves only to your
account. A
hosted Bestie shows the tab, and its provider can hold its instructions: where
it does (Builderlab does), **Remembers you** reads and saves them through the
provider, as a local agent's synced instructions are, and the row says why
when they can't be read or saved, such as when they would pass the provider's
length limit or you aren't signed in to it. Reading them never starts the
provider's sign-in. A save replaces only the copy the tab shows: if they were
changed elsewhere since, it saves nothing, says so and shows the newer copy.
**Check-ins** stay unavailable for it, as hosted agents have no
Attention timers; a hosted agent whose provider holds no instructions shows
both rows as unavailable. A remote Bestie doesn't start with Remembers you
on. Once it is no longer Bestie, its provider is read once per connection if
this device saw it as Bestie, and it shows **Former Bestie** while its memory
section is on or it is in one of your private channels. If its latest read
fails, even after an earlier one found memory off, the tab stays until a read
succeeds, so its Retry can read again; a read that
started before the newest one recorded never replaces it. **Remove as Bestie**,
in the tab or as **Remove as bestie** in the agent card's menu, asks, then saves
no Bestie to your account: the agent stays, its check-ins stop, and its memory
section and private channels stay, which its Former Bestie tab can turn off.
Both need an account to save none to.

**Cost, last 7 days** is there only while the Usage plugin is on. It shows
what the agent's sessions on this device cost over the last seven days: a bar
for each day, today last, the total, and **Open Usage**, which opens Settings →
Usage (not filtered to this agent; Usage keeps its own filters). With Usage off,
its settings card is not registered, so neither tab shows the row and nothing is
read; turning Usage off stops a read under way. It reads the sessions when the tab opens, through the same
agent-type `usage` read and the same estimate as the Usage plugin (`stats()`
and its price data are imported from it), and keeps nothing: no stored state, no
sync. A cost is an estimate from the harness's own record or its token counts at
published prices, not a bill, and it says so when some of it is unknown. A
hosted agent, an agent on another device and an agent whose type reports no
usage show the row as not available; a read that fails says so quietly with
**Retry**, and nothing else in the tab waits for it.

**Remembers you** adds memory rules to the agent's instructions, in a section
marked `<!-- buzz:bestie/memory v3 -->` … `<!-- /buzz:bestie/memory -->`, and
turning it off removes that section. The section is the memory map and its
rules, which every turn needs: each slug with its size and who writes it
(`core`, `mem/user`, `mem/memory`, `mem/entities/<type>/<id>` cards,
`mem/hypotheses`, `mem/notes/YYYY-MM-DD`, `mem/heartbeat`), add-then-organize
(each card write is linked from that day's note, which is how Nightly review
finds it), what is a fact and what a guess, and checking a fact against its source before
relying on it. Sizes are asked for in the text; nothing enforces them yet. An
agent with an earlier version's section has it replaced where it is by the
current one, whenever the account's Bestie is known, but only while its text is
still that version as it shipped; an edited one stays until Remembers you is
turned off and on again.
Nightly review never drops what v1 kept in `mem/memory`: before it rebuilds
the index, it moves each claim there that is not a card line, a "Now" line or
a lesson to its card, or to `mem/hypotheses` if it is a guess. The switch is on while the section is
there, whatever you edit inside it or type next to its markers. Off removes
it with your edits inside it, and keeps text you put before its opening
marker or after its closing one. If you edit, remove or copy one of its
markers, the row says the section was edited instead of showing a switch, so
it never adds a second one. **Restore** puts back the original section in
place of its two markers and what lies between them, when they still show
where it starts and ends; otherwise fix its markers in Instructions. Off
deletes no memory, and the agent's core memory is still in every prompt; to
clear a memory, ask Bestie to forget it.

**Private channels Bestie can read** lists the private channels you share with
Bestie, each with **Remove**, which asks first, as the Members dialog does.
**Add to a channel** (**Choose…**) and **Add to
all my private channels** add it to the private channels you are in, most
recently active first; each channel's members see that you added it. Bestie
joins as a guest, so it reads the channel but can't post there. Each
action has a row of its own, so in a narrow panel its button wraps under it.
Until your channel list has loaded in full, the section says so instead of
saying Bestie is in none: a failed read offers **Retry**, the channels already
known keep their rows, and **Add to all** waits for the full list. A channel
known only from a cached list offers no change until it is read again.
When a row or the Add rows leave with focus in them, focus moves to the
control now in their place, or to the section heading if none is left, unless
you already moved it elsewhere.
Changing your Bestie stops an **Add to all** still under way.
Public channels
need nothing: agents read them already. Adding Bestie to new channels you
create is not set up yet.

**Check-ins** need Remembers you, and turning memory off turns them off too.
There are two, each its own switch, and neither needs the other. A check-in is
an Attention Interest, whose instructions hold its steps, and a timer that
wakes Bestie in your DM with it. It adds nothing to the instructions every turn
carries, so a chat turn doesn't carry the steps. The Watching tab shows the
timers. Off removes the Interest and the timer. It reads as on only while both
are there.

- **Hourly notes** (`bestie-notes`, every hour) reads what is new in the
  channels Bestie is a member of, since a mark for each channel in
  `mem/heartbeat`. It never joins a channel or adds itself to one, so it reads
  your DM and the private channels you added it to, and no others. If no
  channel has anything new, none is new to it and no follow-up is due, it stops:
  no memory write, no receipt, no message. Otherwise it appends quoted lines,
  each with its source, to `mem/notes/YYYY-MM-DD`, and dated lines to the
  entity cards they are about. It messages you in the DM only when a follow-up
  you asked for is due.
- **Nightly review** (`bestie-dream`, once a day, about 03:00 on this device)
  is silent. It checks the claims it changes against their source messages,
  promotes a hypothesis to a fact only when you confirmed it or it has three
  observations on three days and none against, retires one on a contradiction,
  keeps `mem/user` to 4 KB, organizes the cards, rebuilds the index and its
  "Now" section in `mem/memory`, and adds a short reflection to the day's
  notes. It never sends a message. It does not need Hourly notes.

The timers run while Buzz is open and the Watching plugin is on: this plugin
doesn't call `controlAttention()`, so turning Watching off still turns
Attention off for every agent. While a timer can't run, its row says it is
paused, and a timer paused on its own in the Attention tab says to turn the
switch off and on again to restart it. A check-in whose Interest or timer was
deleted shows **Remove** for what is left. After a sleep a timer runs once, not
once for each missed run. Nightly review is armed at the latest 03:00 here, so
its first run is the next 03:00; after each run Attention schedules the next
one a day later, so a run made late by a sleep moves later until the timer is
turned off and on again. Each check-in is a feature in `features.ts`, so
another kind is one more entry.

**Upgrading from Every hour.** Earlier versions had one check-in, `Every hour`:
a `buzz:bestie/checkin.hourly` section of the instructions with all its steps,
and a timer, `watch/bestie-hourly-check-in`. Its steps added Bestie to each
private channel it had been added to, which Hourly notes no longer does. For
your Bestie, whenever the account's choice is known, the plugin turns on Hourly
notes and Nightly review in the DM the old timer ran in, when the old check-in
was on with memory, paused if its timer or Interest was paused in Attention.
That is one Attention change that removes the old Interest and timer before it
adds the new ones, so it saves whole or not at all, and an agent at its limit
of 250 watches and timers has the old timer's room. Then it removes the old
section, and replaces an earlier version's memory section where it is with the current
one, unless you edited it: one whose text differs from that version as it shipped, beyond line
endings and trailing spaces, stays as it is. A failure leaves what is left of the old check-in to try again. An old check-in that read as off,
such as one with only its timer left, is only removed. Another agent's is
stopped, as any former Bestie's. For an agent also in another community, only
the timers change, as its instructions are shared.

**Changing your Bestie.** Only your Bestie checks in: whenever the saved Bestie
is known, chosen here or read from your account, any other agent here has its
check-ins removed. Once your account is read to have saved no Bestie, as
**Remove as Bestie** does, every agent here has them removed. An account where
no Bestie was ever chosen changes nothing, as an agent here may be Bestie in
another community that shares its instructions. While the account is being read,
or can't be, nothing is removed either. A choice made on another device reaches
this one when it next reads your account, once per connection. Turning the
Bestie plugin off stops a removal under way before its next save. Its memory
section and channels stay. An agent this device makes Bestie starts with
Remembers you on; a choice synced from elsewhere changes nothing, so memory
turned off stays off. A former Bestie running here or hosted keeps a
**Former Bestie** tab while it has a Bestie section, or, if this device saw it
as Bestie, while it is in one of your private channels. The tab has the same switches, **Remove from all** for
its channels, and **Make my Bestie again**.

### Choosing a Bestie

Legacy unqualified entry reads the account choice before opening its DM or
showing the chooser. Connection, inventory and account failures offer recovery.
Setup remains opt-in and never sends an automatic message.

Once the account read confirms no saved Bestie and inventory/archive reads settle,
the chooser offers existing agents when available. When no eligible agents
are available, it shows **Create your first agent**, with matching character artwork, the description
“Buzz is better with your agents. Create one to get started.” and a **Create an
agent** action. That opens the shared creation form for name, avatar and provider
settings—not a separate onboarding creation path. When that form was opened
with a complete, empty identity inventory, finishing creation records local
first-agent provenance before refreshing or saving the Bestie choice. Refresh
and account-save retries retain it. Existing-agent choices, replacements and
archived identities do not establish first-agent provenance.

After the created agent is selected and its exact DM is verified, a local welcome
introduces Direct messages, pinned agents and Buzz help. It uses the
incoming-message layout, the agent’s avatar and the normal received bubble, without a visible
local-content disclaimer. It is still local decoration, not a sent message:
no relay event, model turn, unread state, timestamp or message actions.
The receipt is device-local, partitioned by account/community/agent and bound to
the first verified DM; a replacement DM does not inherit it. It remains at the
known beginning of history in the ordinary DM after sending or reopening. It is
hidden while older history remains. All ordinary DM entry points use the same
receipt.
Unavailable local storage omits this optional decoration without blocking creation.
Otherwise **Choose your bestie agent** lets the owner search eligible existing
agents with avatars, names and short public-key labels, or open the same form.
Known hosted agents and agents on another device remain eligible, but require
confirmation before saving: **Some bestie features aren’t available with remote
agents.** This also applies after creating one through Builderlab.
Cancel leaves the account choice unchanged and keeps any newly created agent.
Local choices save directly. Both paths save through `main-agent`, then hand off
to the canonical DM; this does not configure memory or check-ins for remote agents.
A finished agent deletion saves `agent: null` only when a fresh account read still
names that agent. Another choice already visible to that read is left alone.
This is a read/replace, not an atomic compare-and-swap: a choice made on another
device between the read and publish can still be overwritten. A cleanup failure
reports that the agent was deleted but its Bestie choice could not be cleared;
open Bestie to choose another.

Builderlab no longer owns a separate Bestie setup, agent, Solo chat, or
selection path.
