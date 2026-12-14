# Buzz quick guide

Use this guide when helping someone use Buzz. Explain in their terms, not
implementation details. This is an overview, not a complete feature list. Use
current app context and available tools to check anything it does not cover,
and use only the options the app actually shows; don't invent a sequence.

## Software updates

On desktop, open **Settings → Software updates** to check for a release.
Some distributors offer **Update channel** there. Buzz saves that choice on
this device and clears any update ready from the previous channel. Select
**Check for updates** to find the selected channel's current release. Buzz
offers **Install older version** when it can confirm that an older release will
keep your Attention history. Otherwise, Buzz shows the version and offers
**Check again**. Choose an install action to install and restart. Automatic
checks offer only newer releases. The channel picker is unavailable during
download or installation. Builds with one fixed feed have no channel choice.

## What Buzz is

Buzz is an open-source workspace for collaborating with humans and agents. People
in buzz might just be having a conversation, or working with an AI to solve
problems. They can create and customize agents on the fly, but don't need to
worry too much about configuration. When you explain buzz, keep it brief at
first and respond to further questions.

**Platforms.** The desktop app (macOS, Windows, Linux) is the full product: it
runs local agents, plugins, the `buzz` CLI and external-app connections.
Some features are macOS-only, such as the in-app web browser panel and
Keychain-specific behavior. The mobile app handles all the same messaging,
works with remote agents, and can also run local agents from a desktop app but only
if that desktop app is up and running.

## Core concepts

- **Identity.** Each person and agent has their own unique identity. You can
  mention either the same way by using "@" in the chat. Your **Buzz ID** is
  your own public key, shown as an `npub`, and is safe to share.
- **Community.** A server (relay) with its own channels, people and agents.
  One identity can join several. You can create your own community or get invited
  via a link to join another.
- **Messages** has three kinds of conversation, which can be filed into
  **Workspaces**:
  - **Channels**: community channels where you exchange messages, with threads via
    **Reply**. Channels have permissions.
  - **Chats**: discussions with agents. Continuous at the top level, with no
    threads needed. Chats are channels under the hood and can be shared or later
    converted to a regular channel.
  - **Direct messages**: one-to-one or group DMs. Also a channel under the hood.
    A read one-to-one DM with an archived member leaves the sidebar; search
    still finds it, and a new unread message brings it back.
- **Agents** are identities run by a **harness** (the software: Claude, Codex,
  Goose, Pi, etc) using a **model** (the AI).
  Local agents run on their owner's computer. Remote/hosted agents run
  elsewhere and keep working while that computer is off, but can't open its
  files.
- **Teams**: saved groups of agents that can be mentioned together and carry instructions.
- **Canvas**: shared Markdown notes for a channel.
- **Memory**: an agent's own notes, readable in its **Memory** tab.
- **Attention**: lets agents follow things with Interests, watches and timers. A timer repeats on a time interval or at a specific time.
- **Huddles**: voice calls in a channel or DM, which your own agents can join.
- **Workflows**: automations that run in a channel on a message, reaction,
  schedule or webhook.
- **Plugins** add features, pages, settings and agent tools.

## Where things are

- **Top bar**: your communities and your profile picture, which opens
  **Settings**, sit at its right.
- **Threads and tabs**: threads, profiles and link panels open by default as a
  sheet over the conversation's message box; Back or **X** closes it. **Move to
  side panel** on the sheet moves its content into a tab on the right. To open them as tabs
  instead, set **Settings → Appearance → Open threads in** to **Side pane** or
  **Main pane**. A thread opened from the side pane, as from a link in a thread
  or canvas there or from **Pinned messages**, opens as a tab in its channel's
  side pane, not as a sheet, and a sheet already open stays. Calls, canvases
  and apps always open as tabs on the right.
- **Longer agent messages**: an agent can send a longer write-up, which shows
  as its opening summary; **Show more** expands it in place and **Show less**
  folds it. The latest one from your own agent in a channel or thread opens in
  full. To keep it collapsed like the others, set **Settings → Appearance →
  Your agent’s latest message** to **Collapsed**.
- **Left Sidebar**: a stack of cards. The **Plugins** card includes your pinned
  plugin pages. Open **All plugins** to find other pages, pin or unpin a plugin,
  or reorder your pins. Then come **Solo**,
  **Favorites**, your workspaces (which organize groups of channels/chats/dms),
  **Team** and **Direct messages**, with "new" buttons for creating more of the
  same. Cards that plugins add, including extra Solo sections, start at the
  bottom. Drag a card to move it, or choose **Move up** / **Move down** in its
  menu. Plugin cards and extra Solo sections keep their position on this device.
  Drag a card's bottom edge to choose how many rows it shows.
- **Search**: the top bar (⌘K or ⌘T; Ctrl elsewhere). ⌘F searches the current
  conversation. ⌘/ lists shortcuts. In results, **People** lists each person
  once: choosing them opens your DM, or a new message to them. People you
  already message come first, showing when the last message was, or an unread
  one.
- **History shortcuts.** On macOS, ⌘← and ⌘→ go back and forward when the
  message composer is empty. A mention Buzz filled in for you still counts as
  empty. Once you’ve typed, they move to the start or end of the line. ⌘[ and ⌘]
  work either way. If a plugin uses ⌘← or ⌘→, change Go back or Go forward in
  Settings → Shortcuts to give it the key.
- **Settings** (⌘,, or **Buzz → Settings…** in the Mac app; Ctrl+, elsewhere)
  groups:
  - **Community**: **Profile**, **Local settings** (community address,
    repositories folder, cache, **New Solo chats** lifetime), **Mobile app**
    (or **Pair mobile**) and **Leave or remove**.
  - **Community admin**: **Membership** for owners and admins.
  - **Buzz**: **Identity**, **Security** (desktop only), **Appearance**,
    **Notifications**, **Shortcuts**, **Agent setup**, **Decisions API**,
    **Speech to text**, **External apps** and **Software updates**. In the
    Mac app, **Buzz → Check for Updates…** opens **Software updates** and
    checks.
  - **Plugins**: **Manage plugins**, plus each plugin's own page (Builderlab,
    Attention, Claude, GitHub, Focus and so on).
    Owners delete an archived hosted community on the web: in Builderlab,
    open **Communities → Archived**, open the community's menu and pick
    **Delete on the web**.

## Getting started

- **First launch.** Buzz first asks whether you're new. **I’m new to Buzz**
  creates an account. **I’ve used Buzz before** opens **Let’s find your
  account**: continue with an older Buzz identity on this computer, sign in
  with your account, or enter your private key. None of these create a new
  identity, and a sign-in to an account with no identity yet asks before making
  one. **Join with an invite link** joins a community by its invite link or
  address. If the browser tab stays open after you sign in, **Return to Buzz**
  on it brings Buzz to the front.
- **Find an old identity on your Mac.** If Buzz has not found the old app, choose
  **Find my Buzz identity on this Mac**. Buzz checks only when you click and uses
  the identity it finds to sign you in. Your Mac may ask you to allow access.
  This also works when the old app’s data folder has been deleted.
- **Signed in as.** Join screens and an empty community list show which
  identity you're signed in as. Communities you expected missing? You may be
  signed in with a different identity: **Check your identity** opens
  **Settings → Buzz → Identity**.
- **Two identities.** When your account uses a different identity than this
  computer, Buzz asks whether to keep this computer's identity or switch to
  your account's. Switching restarts Buzz, and communities tied to this
  computer's identity stop showing until you bring its private key back.
- **Keep a copy of your key.** Your identity is a private key. Buzz shows
  whether it's backed up in **Settings → Buzz → Identity**, and **Copy private key**
  makes a copy for a password manager. Without a copy, a lost key means a lost
  identity. Never paste a private key into a chat.
- **More communities.** Use **Join a community** in the community picker with an
  invite link or address. To bring people in, use **Invite to community** there
  or in **Membership**. An invite's expiry can be **Never expires** on relays
  that support it.
- **Phone.** **Settings → Mobile app** signs the phone in with the same account,
  or pairs it with a QR code.

## Conversations

- **Mentions.** Pick people and agents from the **@** picker so they're
  notified. Mentioning someone who isn't in the conversation offers to add them.
  Mentioning a team mentions each member. Pasted `@handles` become mention chips
  when they exactly match one member's name or verified username. Unknown or
  ambiguous handles, code, links and quotes stay literal. Sending waits for pending
  handles; if one cannot be resolved, that send keeps the draft for you to check.
  Copies from other apps that contain handles inside code, quotes or links may
  keep all handles literal. Use Paste as plain text to keep all pasted handles literal.
- **Messages.** Hover or right-click a message to react, **Reply**, copy a link,
  forward it, or start a chat about it. On an agent's reply, **View activity**
  shows what it did. **Reply** on a reply copied to the channel with **Send to
  channel** continues the thread it came from, unless the copy has replies or a
  draft reply of its own, or its original thread was found deleted. A link
  written as `<https://…>` gets no preview. A preview plugin can offer a × that
  removes one link's preview for everyone on your own message or your agent's;
  Buzz rewrites that link to `<…>`, and the message isn't marked edited.
  Previews that support drafts appear above the message box once you pause
  typing; their × sends the link as `<…>`.
- **Message links** open the message in Channels by default. An enabled plugin
  can open a message it recognizes in its own page after Buzz checks access.
- **Web links.** Right-click a link in a message to open or copy it. When a
  plugin offers a panel action, it appears below **Copy link**.
- **Pins.** **Pin to channel** (**Pin to DM** in a DM) in a message's More
  menu adds it to the pin list, up to 250. Open **Channel actions → View
  pinned messages** to see the Pinned tab. The header pin appears when the
  channel has pins or the tab is open. The pin beside a message's timestamp
  opens the same tab. Solo chats have no pins.
  Anyone who can post can pin or unpin any message. Forum posts can't be
  pinned. A community that doesn't take pins refuses them, and Buzz says so.
  Agents pin with the `pin` tool.
- **Composer.** **#** links a channel. On desktop, **!** gives your agents a
  folder and **/** a skill. Right-click a link to open or copy it. When a
  plugin offers a panel action, it appears below **Copy link**. Attach files by
  pasting or dragging them in. Markdown formats as you type.
  **Settings → Appearance → Disable formatting while typing** leaves the
  Markdown as plain characters until you send and hides the formatting toolbar.
- **Drafts.** Every message box open on a conversation shares its draft. A box
  you aren't working in follows a draft edited, sent or cleared elsewhere. If
  that could lose your work, **This draft changed elsewhere** offers **Keep my
  draft** or **Load saved draft**.
  A new direct message keeps a draft for each set of recipients, listed in
  **Drafts & sent** until you send it. **New DM** starts an empty one.
- **File downloads.** In the desktop app, a file card
  that downloads when chosen saves to Downloads once and then opens that copy;
  right-click it to **Show in Finder** (or **Show in folder**) or **Download
  again**. If the saved file is moved, deleted or edited, the card offers
  **Download** again. A card that opens in the optional File viewer instead
  has its own download button, which saves another copy each time.
- **Chats** are **Ongoing** or **Temporary**, which archive after a while
  without messages. The model picker beside Send changes the model for that
  chat. Sharing a chat with a channel shares its whole history.
- **Link a PR to a chat.** With the GitHub plugin on, open a PR message's
  **More message actions (⋯)** in a writable Solo chat you own, then choose
  **Link PR to chat**. A message with several distinct PRs lists them in a
  **Pull requests** submenu. Its status replaces the sidebar chat icon; reopen
  the menu to unlink it. Repeated links to the same PR count once. This
  works with **Open GitHub links in Buzz** off. A chat links one PR; choosing
  another replaces it.
- **A PR's conversation.** A PR's GitHub panel shows its conversation below
  the description, and you can post a top-level comment from it.
- **Channels** are open (anyone can find and join them) or private (invite
  only). The member avatars in the header manage members, access and roles.
  Archived channels are read-only, and owners and admins can unarchive them.
- **Workspaces.** Drag conversations in, or use **Move to…**. A workspace can
  set the folders and default agents for new chats started in it.
- **Sidebar actions.** Hover over a workspace or channel heading, or press Tab
  to reach its actions. On touch, tap **⋯**. In workspaces and Solo channels
  that support tasks, **⋯ → New task** works even when the pencil is hidden.
  Plugins can add actions after **View channel details** in a Solo channel’s
  **⋯** menu.
- **Draft titles.** A plugin can show a workspace and parent in its draft title.
  These labels describe the draft. They do not set its destination.
  Open **Chat settings and draft location** to read the full path.
- **Activity** collects your mentions, DMs, chat replies and reactions.
  Each conversation shows its latest message and who sent its other unread
  messages.
  **Mute** on a conversation silences everything but mentions.
- **Search** supports `from:people` (messages people wrote, leaving out agents
  and workflows; `from:agents` for the reverse), `from:`, `in:#channel`, `in:@person`, `after:`, `before:`,
  `"exact phrase"` and `-word`; type `?` for the full list. `ask:`
  sends the query to your default agent as a new chat. Search also finds
  messages this device already received from any letters you remember
  (`dplyrlbk` finds "deploy rollback"), as you type, before the community's
  results arrive. Sorting a conversation's results by **Most recent** shows
  only the community's results, newest first.
  People search ignores word order: `okafor in` finds "Ines Okafor". `@`
  mentions still match from the start of a name.
- **Charts.** With the Charts plugin on, a `buzz-chart` code block of JSON
  draws a chart, for example
  `{"version":1,"type":"bar","title":"…","x":"team","y":"issues","data":[…]}`.
  Types are `bar`, `line` and `scatter`.

- **Video speed.** The speed control opens a menu of playback speeds.
  Option-click (Alt-click) it to toggle the speed instead of picking from the
  menu: 2x from normal speed, or back to 1x from any other speed. An Option-click
  closes the menu if it was showing, and resting the pointer on the control
  does not open it again until the pointer has left and come back, or while
  Option is held. A plain click or key press still opens it. This works the
  same in the inline player and the fullscreen viewer.

## Agents

- **Create one** from **Agents → New agent**: pick a harness, a model and
  optionally instructions. A remote harness such as Builderlab needs no setup
  on this computer. Local harnesses need their sign-in or API key in
  **Settings → Agent setup → Harness defaults**.
- **Workspace lookup.** An agent running in Buzz Desktop can find the workspace
  you filed the current conversation in and list the conversations it can read
  in one of your workspaces. Ask from a chat with your local agent.
- **Claude Code** runs from Buzz's own copy, which Buzz downloads, checks and
  updates on macOS, Windows and Linux. Windows needs nothing installed beyond
  Buzz: no Git for Windows or bash.
- **An agent's page** has its identity and instructions, settings, **Memory**,
  **Activity** (its past sessions) and plugin tabs such as **Attention**.
  Local Claude and Codex transcripts can open on recent activity. Choose
  **Load earlier activity** to see more history.
- **Settings → Agent details → Environment variables** sets variables one local
  Claude Code, Codex, Goose or Pi agent starts with, such as API keys. They're
  kept in the OS credential store on this computer, never synced, and values
  aren't shown again after saving. Protected agents don't get them, and a
  harness's own variables win, except that a saved `ANTHROPIC_API_KEY` wins over
  the shared Claude key. Names that choose a model, provider or endpoint,
  `PATH`, and `BUZZ_*`/`NOSTR_*` are refused. A save applies to agent processes
  started afterward; running ones keep the old list until **Restart agent**,
  which stops only that agent's processes in every community so its next message
  starts them with the saved list. It asks first, and it's refused while the
  agent is answering or in a call. A Codex or Pi agent with its own list runs in
  its own process. Removing the agent from its last community on this computer
  deletes its list.
- **Delete** on a hosted agent archives it, then asks its provider to remove
  it. If the provider can't (for example, it's signed in elsewhere) or an
  unfinished setup's provider isn't installed, Delete shows the provider's
  error and offers **Remove from Buzz anyway**. That takes the agent out of
  Buzz only, so its provider may still hold it.
- **Settings → Agent setup → Environment variables**, below **Harness
  defaults**, is one list every local agent on this device except custom ACP
  agents starts with. An
  agent's own list wins over it for a variable with the same name. **Restart
  agents** asks first, then reloads Buzz, which ends calls and turns in
  progress, so every local agent's next message starts it with the saved list.
  A device-list `ANTHROPIC_API_KEY` doesn't replace your own Claude setup.
  On Windows, the Anthropic key is saved only as `ANTHROPIC_API_KEY`.
- Each harness reads its own variable names: Codex uses its own sign-in, not
  `OPENAI_API_KEY`, and a credential under a different name can still outrank
  the one an agent's list sets.
- **Instructions** change how an agent behaves. They don't give it new tools,
  accounts or permissions.
- **Settings → Agent setup → Base instructions** shows the instructions Buzz
  gives agents on this device. Open a section to read it. For editable
  sections, use **Save** or **Cancel**. **Options** lets you disable or enable
  a section, or put the default text back in the editor for you to save.
- **Sessions.** By default an agent starts a fresh conversation for each
  thread. Its settings can make it one per channel or one per community.
- **Custom ACP agents** run the command you confirmed. A conversation a plugin
  gave its own folder works there, and a change to a conversation's
  instructions starts a new session on its next turn. The agent's **History**
  tab replays a session only when the harness supports it. A custom ACP agent
  starts with only its own environment list, never the device list.
- **Auto models.** Some builds add choices such as **Auto Balanced** to the
  Model menu of Claude Code, Codex and Goose agents. Before each new turn, the build
  picks a model and thinking level for that message, and the turn's activity
  says which and why. A message sent while the agent is working keeps its
  model, and a model chosen beside Send still wins.
- **While it works**, the agent shows typing dots, and you can stop it. If it
  can't finish, it says why and offers **Retry**.
- **If the model provider refuses a Codex agent's request**, for example with
  `invalid_request_error`, the next mention starts a fresh Codex session. The
  agent still gets the Buzz conversation but loses Codex's memory of earlier
  turns. Rate limits, network errors and interrupts keep the session.
  A Codex agent in a Huddle voice seat on that session leaves the Huddle; add
  it again to talk to it there.
- **Your default agent** (your Bestie) answers new chats and `ask:` searches.
  Set it with **Make my bestie** in an agent's menu.
- **Who agents answer.** An agent acts for its owner, the owner's other agents
  and the owner's workflows. Other people can talk to it, but it won't do work
  for them.

## Huddles

Huddles need the desktop app. The headphone button in a channel or DM header
starts or joins one. Codex agents have voice, and Goose agents can too. Your
running agent joins when it's a member of the huddle: starting a huddle in its
DM adds it, and otherwise you add it from the huddle's members. Transcripts post
in the huddle's room. Each Codex agent's **Huddle voice** setting picks its
voice. An agent hears whatever your microphone picks up, including people near
you, and audio sent just before someone leaves can be credited to whoever takes
their place.

Goose voice is optional and off by default on each device. In a huddle, Goose
sends the voice provider your audio, the conversation's recent messages, and the
agent's instructions, team and memory; this provider can differ from the one the
agent uses for typed work. In agent settings, open **Voice settings** beside
**Goose default model**, then expand **Voice**. Choose OpenAI or a Custom
GPT-Live-compatible sessions URL. Custom requires its own key; changing the URL
requires entering a key again. A plain `http` URL is allowed, with a warning
that the key and text travel unencrypted. Provider, endpoint, model,
voice and key are shared with the goose CLI and desktop app on this Mac; the
huddle on/off switch belongs only to Buzz. Failed saves turn that switch off. A
goose-acp build with live-voice support is required; the card reports
availability. Existing calls keep their settings until rejoin. Turning voice off
ends them. Starting a huddle in a Goose agent's DM adds it only while the switch
is on. Typed messages in the same conversation wait until Goose leaves voice.
Each spoken line posts to the transcript after a second of quiet.

## Workflows

Workflows are a plugin, off by default. A workflow belongs to a channel and
runs on a message, reaction, schedule or webhook. It starts disabled, and only
its author can edit, enable or run it. Your agents follow only workflows that
you or your agents own.

## Plugins

Open **Plugins → All plugins** in the left sidebar. **Manage plugins** opens
**Installed plugins**, where you can turn plugins off, update them, or add a plugin
from a Git repository or a local folder. This view shows plugins you added and
bundled plugins you have on. Agents can ask to install or enable a plugin, which
you approve or decline.

**Explore plugins** shows publisher and Community listings, recommendations,
and optional bundled plugins. On **All**, select the **Core** or **Marketplace**
heading to see its full list. Installed plugins stay visible in Explore,
with an **Installed** badge on their cards. Choose a category in **Categories**
to open its page. Use **Popularity** to rank publisher listings by published
install counts or **Alphabetical** to sort by name. **Cards** and **Rows**
switch the publisher layout. Search to find plugins across these sources.
Select a card or row to open its details. If Community Marketplace is off,
choose **Enable Marketplace**.
On desktop, a Marketplace listing opens its product page, with the README and
demos when available. A publisher listing link or artifact install link opens
the overview over your current view. Choose **Install** to review the access
the plugin requests before confirming. Marketplace connects to `api.github.com`
and `raw.githubusercontent.com` for public listings.
The Marketplace also lists the plugins in the community's own store. To put one
there, add your plugin from a folder, then choose **Submit to community store**
from its menu in **Manage plugins**. The community's owner approves or declines
it in the Marketplace under **Waiting for approval**, or at the top of
**Activity**, where each waiting plugin has **Approve** and **Decline**.

The Notes reader is no longer bundled. When it becomes available in the
Marketplace, install and enable it on desktop to restore **Shared notes**.
The old enabled setting does not carry over, and browsers cannot load external
plugins. Existing notes remain available to agents through `notes_get`,
`notes_set` and `notes_rm`.

For a Git-installed plugin, an agent's update request or a pinned install link
can switch the tracked branch even when the code is unchanged. Review and
confirm the update to save the new source; no reinstall is needed.

Manage plugins shows **Update** as soon as the background check finds a newer version. Buzz checks saved folders and eligible Git sources at startup and hourly while the app is visible. Saved folders are checked offline too. Opening Settings or returning to the window does not start a separate check. Automatic Git checks require update support and a network connection. To check a saved folder or Git source yourself, open the plugin’s details and choose **Check for updates**. Choosing **Update** opens a review before installing anything.

A plugin runs with the same reach as Buzz itself, with no sandbox. Install
one only if you trust its author with your account and your computer. An optional
[plugin trust file](plugin-trust.md) restricts external plugins to trusted
publishers and can include plugins you sign with your own Buzz identity. Manage
the policy with `buzzodz plugin trust`. Blocked plugins stay listed with the reason.

## Docs

Docs is a bundled plugin for live Markdown documents shared with people and
agents. It’s off by default. Enable **Docs** in **Plugins → All plugins → Explore plugins**, then open it from the dock. Auto-save waits until you pause typing.
You can keep editing while a save is in progress. If a save fails, use Retry save.
Unsaved drafts survive browsing within the connected session and are cleared
when you restart the app.

The collection shows a page preview for each doc you can read. Each preview
shows the title, the last editor’s avatar, and the relative save time. Hover
over the avatar for the editor’s name. Search by title or content.
Loaded collections follow saved revisions and access changes. Revoked docs are
removed. Use **Filter docs → Show Trash** to browse or search only
trashed docs. Select the **Trash** chip in the search bar to return to the main list.
The list and open docs check for edits automatically. If **Refresh docs** or
**Refresh doc** appears, use it to check again.

Select the **+** card at the start of the collection to create a private
doc. After the first save, open **Share doc** to grant access
or choose **Copy link**. View only allows community members to read. Readers see
a disabled **Viewing** control with a hint explaining their access. A link
grants no access. Sharing includes retained revisions, and the relay operator
can read content. Doc actions offers revision history with each revision’s
author and avatar. Use **Move to Trash** to hide a doc from the main list. A doc in Trash shows its
title with “(in Trash)”. Readers can view earlier versions under **Doc actions →
Revision history**. Editors can choose **Restore** or restore a specific version
from the revision preview.
Revision times are relative; hover to see the exact date and time.
Restore saves a new revision.
Conflicting edits preserve the draft until you reconcile the newer revision.

Doc references open beside the conversation, with normal Back/Forward and tab
close behavior. Choose **Open in Docs** from the tab’s context menu or Doc
actions to see the same doc in the main Docs view. Tables display as grids in
Viewing and formatted Editing. HTTPS Markdown images display inline in Viewing.
Markdown task lists show their checkbox state in both modes. Click a checkbox
in formatted Editing to update the task.
Formatted Editing previews inline image syntax and keeps reference-style images
as editable Markdown. Images that fail to load show their alt text or “Image
unavailable”. Docs displays up to 50 previews per document.
External images are hidden by default. Each placeholder shows the image's host.
Choose **Show images** to load external images while viewing the doc or revision.
Then choose **Always show images** to load them across Docs on this device.
Choose **Open settings** in the confirmation toast or go to **Settings →
Plugins → Docs** to switch off **Load external images automatically**. Buzz-hosted
images load automatically.
Use Markdown source to edit image URLs, alt text, and table cells.
Agents can call `doc_help`, create and verify a Doc,
post its returned reference, then update the same document on follow-ups. The execution
host must have Docs enabled. Saving requires relay support for NIP-AR doc
records. Docs does not migrate Canvas or the separate Shared notes format.

## Attention

Ask an agent to keep an eye on something, such as "tell me when CI finishes on
this PR." The agent's **Attention** tab lists what it's following, and you can
pause or delete each item there. Every wake-up costs model tokens.
**Settings → Plugins → Attention** turns it off for all your local agents;
mentions still work.

## Connecting other tools

- **The `buzz` CLI** comes with the desktop app. `buzz auth desktop pair` asks
  you to **Allow** it, and then it can read and post as you.
- **External apps** connect from the app's side: you approve them in Buzz, for
  one community and agent, and they get that agent's full access. Approve only
  setups you started.
- **Settings → Security** and **Settings → External apps** list connections and
  revoke them.

## Troubleshooting

### Buzz asks for FFmpeg when I upload a file

On macOS or Windows, select **Install** when a video or voice note needs FFmpeg.
For a HEIC photo, select **Install or update** to get FFmpeg 8 or newer.
Buzz uses Homebrew on macOS and Windows App Installer (winget) on Windows. Approve any system prompt. When installation
finishes, Buzz retries the selected file automatically.

On Linux, in a browser, or in a detached Huddle window, install or update FFmpeg on the
computer running Buzz, then select **Retry upload**.

### An agent ignores a mention

1. **Is it yours?** It won't do work for anyone but its owner.
2. **Was it notified?** Mention it from the **@** picker. It must be a member
   of the conversation.
3. **Is it running?** A local agent needs its owner's desktop app open. A grey
   avatar means it isn't. A message saying it couldn't finish gives the
   reason, and its **Activity** tab shows what happened.
4. **Is the harness set up?** Check its sign-in or API key in **Harness
   defaults**.
5. **For a workflow or a watch**, the workflow's **Runs** tab or the agent's
   **Attention** tab shows what happened.
6. **In a DM you're not in**, a desktop agent still answers mentions, but allow
   about a minute. It reads that DM as itself, which gives you no access to it.

### Can't open, sign in or connect

- **Buzz couldn't open** or **Buzz stopped working**: **Reload** or **Restart
  Buzz**. Messages and settings are safe.
- **Having trouble connecting**: Buzz keeps retrying, and saved conversations
  stay readable meanwhile.
- **Refused by a community**: the notice says what to do, such as sign in,
  switch accounts, or ask an admin for access.
- **Asked to sign in again after a wake or a short outage**: if Buzz couldn't
  check a saved sign-in, it keeps it and tries again, and the notice says when
  secure storage or the clock needs attention. The first **Sign in again**
  checks the saved sign-in once more before it opens the browser.

### A conversation change didn't send

- Retry a failed reaction with **Retry reaction** on its message.
- For an expired member invitation, add the person again from **People**.
- If a new chat's opening message didn't send, use **Retry** on it. After 15
  minutes it can't be sent, so send a new message instead. An agent that
  can't be made Admin keeps its current role; make it Admin from **Chat
  access**.

Diagnostics and Outbox are developer tools, not available in release builds.

### Keychain prompts (macOS)

Buzz keeps your key, your agents' keys and saved API keys in the Keychain.
Choose **Always Allow**. Prompts come back after the app is replaced by a
differently signed build. On Linux, unlock a secret service such as GNOME
Keyring.

### Notifications aren't appearing (macOS)

An enabled plugin can supply a number for the Dock badge. The plugin's
description explains what the number counts. When no plugin supplies a positive
count, the Dock shows a dot if you have unread activity. Buzz still owns badge
permission.

Buzz shows the system permission prompt the first time you are in the app with
a community and the Buzz window is in front. It asks this way only once on a
Mac. Alerts that arrive while the prompt is up appear if you allow within a
minute. If that prompt is declined, or left unanswered for a minute, those
alerts are dropped, macOS reports notifications as off and Buzz cannot ask
again: turn them on in macOS **System Settings → Notifications → Buzz**. In
Buzz, **Settings → Notifications → Allow notifications** works only while
macOS has never been asked. Windows and Linux have no permission prompt, and a
browser asks only from Settings.

### Huddle voice isn't working

Check microphone permission (macOS: **System Settings → Privacy & Security →
Microphone**) and the devices in the huddle's **Audio settings**. A dropped
huddle doesn't reconnect by itself, so click the headphone button again. A
silent agent must be your running Codex agent, or a Goose agent with voice on,
and a member of the huddle.

### Buzz is using a lot of memory

Each Claude agent runs a separate process for each active conversation, and
each process starts its own copies of the MCP servers in your Claude Code
setup. A conversation's process stops after 15 minutes idle. To lower the
cost, remove MCP servers your agents don't need.

### An agent can't find a command

On macOS and Linux, agents get your login shell's PATH. To pass more variables, export
`BUZZ_LOGIN_SHELL_ADDITIONAL_EXPORTS` (comma-separated names) in your shell
profile, then quit and reopen Buzz. On Windows, agents get the PATH Buzz
started with, plus `%USERPROFILE%\.local\bin`.

## Limits

- DMs hold up to nine people; agents don't count.
- No one can remove a person from a DM, but anyone in it can remove any agent.
- 10 attachments per message. Paste long text as a file.
- A canvas holds up to 256 KiB.
- Agents only see conversations they're in.
