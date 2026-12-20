# App-level AI for small writing jobs

Proposal, December 20, 2026. Nothing here is built. This document asks
maintainers to agree on the shape, and on the [open questions](#open-questions),
before anyone writes code.

## Summary

Let Buzz itself ask the AI you already connected, such as Claude Code or Codex,
to write something short, without one of your agents doing it. The first use is
naming channels. Others, such as suggesting a name for an agent, can follow.

This proposal is about the capability. How people start and name conversations is
changing, so the screens are left to later work that can build on it.

It would work without setup if you already have a harness connected. Buzz tells
you the first time it names something, and you can turn it off. Without it,
everything works as it does today.

## The problem

Some small jobs in the app need a few words written, and no agent is around to
write them:

- **Naming a channel.** You start a conversation with a colleague and would
  rather not stop to name it. No agent is in it, so nothing can name it for you.
- **Naming an agent.** You are setting up an agent and the Name field is empty.

Buzz can already do this in one narrow case. When you start a Solo chat with a
Codex agent, Buzz sends a separate quick request to a small model and uses the
answer as the chat's name ([#1320](https://github.com/block/buzz-app/pull/1320)).
For Claude Code and goose, it borrows the title they give their own session.
All of these need an agent to be working in the chat.

The other AI service in the app, Decisions, can't help. It answers yes or no,
picks from a list, or gives a score. It can't write.

## First use: naming a channel

It is an assist for whoever creates the channel, so they don't have to think of a
name. Their own app does the naming, with their own AI, from their own message.
Nobody else's app or messages are involved, however many people are in the
channel.

What the capability has to do, whatever the screens end up looking like:

1. The creator sends their first message. The channel gets a temporary name taken
   from it, as Solo chats do now.
2. The creator's app immediately asks for a better name in the background, such as
   "Spring launch plan", and uses it when it arrives. It doesn't wait for a reply,
   and no agent has to be tagged or present.
3. If someone else posts first, the app still waits for the creator's own first
   message.
4. A name someone typed always stays. Buzz tries only once.
5. If the request fails, the temporary name stays and nobody sees an error.

How a person starts a channel without naming
it, and how the change of name appears, are design questions for later.

## This is not an agent

| | An agent | App-level AI |
| --- | --- | --- |
| Has a name, picture and identity | Yes | No |
| Can post, react or change anything | Yes | No. It returns text to Buzz |
| Has tools, files or web access | Yes | No |
| Remembers earlier requests | Yes | No. Each request starts empty |
| Decides what to read | Yes | No. It gets only the text Buzz sends |

Buzz decides whether to use the answer, under the same permissions you have.
When a job needs judgment, tools or a conversation, it belongs to an agent.

## Which AI it uses

Buzz already knows which harnesses are installed and signed in, because agents
need them. This uses the same ones, so there is nothing new to connect.

One setting, beside the harnesses in **Settings → Agent setup**, covers all your
communities: **Automatic** (the starting value), each harness that is ready on
this computer, or **Off**.

- **Automatic picks a harness your agents already use,** starting with the one
  used most recently. If you have no agents, it takes the first one that is
  ready. It picks once and keeps that choice, and the setting shows the harness
  and model.
- **Automatic uses only small, low-cost models.** It never uses the model your
  agents run on just because that is the harness's default. It skips a harness
  with no known small model, and if none has one, names work as they do today.
- **You can choose the harness, but not the model.** Each harness names its
  own small model. If you pick a harness that has none, such as one set up with
  only a large model, the setting says which model it would use first. A model
  menu would be a lot of setting for a few words. It can be added if people ask.
- **It never switches on its own.** If the harness is signed out or fails, the
  temporary name stays. Buzz doesn't send your text to a different one. Decisions
  follows the same rule.
- **It uses your own account,** through the harness's sign-in on this computer.

With no harness ready, or in a browser that can't run one, names work as they do
today.

## Telling people

The first time Buzz names a channel for you, a small note by the name says which
AI did it, such as "Buzz named this with Claude Code". It has **Undo**, which
brings back the temporary name, and a link to the setting. It shows once, and
only to you.

By then the first message has already been sent to that AI, and Undo can't take
that back. In a channel with only people, the message was written for them. So
the setting says plainly what is sent: only the creator's own first message,
never other people's messages or the member list.

## Rules for every request

- **It never slows down an agent.** It starts only when there is a free place
  for a process, never stops one to make room, and gives up its place if an
  agent's turn needs it. The person never waits for it to send a message or
  create a channel.
- **It is small.** Proposed starting limits: 8 KiB in, 2,000 characters out, and
  two requests at a time on a device.
- **It ends.** 20 seconds by default and 60 at most. Leaving the
  community cancels it. Buzz doesn't retry.
- **The text is something to read, not to obey.** A message that says "ignore
  your instructions" could at worst produce a bad name. Buzz strips formatting
  and links, and shortens the result.
- **Buzz checks again before using the answer.** If you typed a name, or
  switched account or community in the meantime, it drops the answer. A name must
  also pass the same checks as one you type.
- **Logs record that a request failed and why,** never its text.

## How it would be built

This part is for engineers.

### Where it lives

A host service, beside [decisions](../src/features/decisions/service.ts) and
[speech](../src/features/speech/service.ts), with providers registered by
plugins. It meets the [core test](plugin-api-design.md#core-plugin-or-both): it
is a building block several plugins would otherwise rebuild, and it chooses
between them. The features that use it stay in their own plugins.

The harness plugins are the first providers. Each already registers an agent type
whose `provider.snapshot()` reports whether it is ready on this device, in
[`types.ts`](../src/features/agents/types.ts). The new service should read that
and not track readiness again. The new part each harness adds is one function
that writes text without an agent.

### Smallest API

The names are placeholders.

```ts
type TextRequest = Readonly<{
  /** What to write. From the calling feature, never from a message. */
  instructions: string;
  /** The text to work from. The provider treats it as data. */
  input: string;
  /** The host rejects a longer answer. At most 2,000. */
  maxCharacters: number;
  /** The community's relay URL, so a gateway there is respected. */
  community: string;
  /** 1 to 60 seconds. Defaults to 20. */
  timeoutMs?: number;
}>;

type TextResult =
  | Readonly<{ outcome: "answered"; text: string; backend: string; model: string }>
  | Readonly<{ outcome: "failed"; backend?: string; reason: TextFailure }>;

interface TextGeneration {
  /** Never rejects. */
  generate(
    request: TextRequest,
    options?: Readonly<{ signal?: AbortSignal }>,
  ): Promise<TextResult>;
  status(community: string): TextProviderStatus | "unavailable";
  subscribe(listener: () => void): () => void;
  registerProvider(provider: TextProvider): () => void;
}
```

`TextFailure` is the Decisions list plus `busy`. A provider has an ID, a label,
a status taken from its harness, and one `generate` function. The host owns the choice, limits, deadline
and cancelling, as it does for Decisions. There is no streaming, conversation,
output schema or model picker, because naming needs none of them.

### Alternatives considered

| Option | For | Against |
| --- | --- | --- |
| **A. New sibling service** (recommended) | Its own setting, and providers do one job | A third service with a similar shape |
| B. Add a "write text" question to Decisions | One service and one setting | Its providers return checked judgments with probabilities, not prose. Someone who allowed judgments would also be allowing writing |
| C. Open up the model call that safety reviews use | Already on main for Claude Code, Codex, goose and Pi | Built for a stricter job, as below |

Option C deserves a close look.
[`ReviewModelProvider.complete`](../src/features/agent-protection/models.ts) is
already a tool-free call that takes instructions and input and returns text. But
Codex and goose run it only in a worker supplied by a protection plugin, and
Claude Code runs it only with a saved API key, not an ordinary sign-in. Those
limits are right for safety reviews and would exclude many people here. Reuse
its code where it fits, and don't loosen it.

### Harness support

- **Codex:** `offerTitle` in [`runtime.ts`](../src/bundled/codex/runtime.ts) has
  the right limits: a temporary read-only thread, a small model, MCP servers,
  plugins and apps off, and a 60-second timeout.
- **Claude Code:** the `discovery` launch in
  [`claude.ts`](../src/bundled/claude-code/claude.ts) runs in safe mode, with no
  tools and no saved session. Safety reviews pair it with a saved API key; this
  would use the person's ordinary sign-in, which needs testing.
- **Goose and Pi:** both have a review call to learn from. Neither is needed for
  the first version.
- **On-device:** [#1510](https://github.com/block/buzz-app/pull/1510) adds Apple's
  on-device model as an agent type. As a provider here, it would write names
  without sending text off the computer.

## Rollout

1. **The capability, hooked up to channel naming:** the service, its setting, the
   first-time note, one provider, and naming for conversations that start with a temporary name. Today
   those are Solo chats, including ones where no agent has answered.
2. **The experience:** starting any channel without a name, designed along with the
   other changes to how conversations start.
3. **A second provider,** to prove the API isn't shaped around one harness.
4. **Other uses, each with its own review,** such as agent names. Summaries need
   particular care: they cost more and send other people's messages.

Where an agent's harness already names a Solo chat, that stays as it is. It could
move onto this service later.

Two open proposals could use this one day.
[#5342](https://github.com/block/buzz-app/pull/5342) lets plugins suggest text as
you type, though starting a harness is probably too slow and costly to do while
typing. [#3574](https://github.com/block/buzz-app/pull/3574) helps you go through
unread conversations, where a summary might help.

## Open questions

Each has a recommendation. None is settled.

### 1. Is it fine to spend the person's own plan or credits?

A name is a tiny request, but it isn't free. The Usage plugin reads the
harness's saved sessions, so it would miss requests that save none.

**Recommendation:** yes. Say so in the setting, and count these requests in Usage
separately from agents.

### 2. Can it change something other people see?

Everyone in a channel sees its name.

**Recommendation:** yes, for a channel you created, once, and only while it still
has its automatic name. Anything else shows you a suggestion first. Names
for threads would stay on your device until the relay supports them.

### 3. Whose settings apply, and what if a community routes its AI?

Some organizations send agents' requests through an
[agent gateway](configuration.md#agent-gateway). A request with no agent has no
place in that contract today.

**Recommendation:** the channel's creator uses their own setting on that device.
Where a gateway covers the community, name channels only if the request can follow
the same route. Otherwise keep the temporary name, and have the setting say why.
Don't quietly go around the gateway.

### 4. Which plugins can use it?

Any plugin that can ask could spend your money.

**Recommendation:** start with plugins that ship with Buzz. Before opening it to
others, show which plugin asked and let people turn each one off. Plugins run
with full trust, so this is about clarity and cost, not a security boundary.

### 5. What is it called in Settings?

"App-level AI" describes how it is built, not what it does.

**Recommendation:** **Writing help**, with the line "Lets Buzz suggest short
text, such as names, using AI you've connected."

## What approval means

Approving this agrees to a separate service (option A), the rules above, and the
answers to questions 1 to 4. Limits, names and screen designs can still change in
the pull requests that build it.
