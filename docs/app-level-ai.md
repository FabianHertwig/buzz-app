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

You would always be told about it and could turn it off. Without it, everything
works as it does today.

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

## Choosing who answers

A new section in Settings lists your communities. Each has a menu with **Off**
and the harnesses connected on this computer that can do this. What it starts on
is [question 1](#1-does-buzz-ask-first-or-tell-you-the-first-time).

- **Your choice is the only one used.** If that harness can't answer, the
  request fails. Buzz never tries another one, because your text would go
  somewhere you didn't pick. Decisions follows the same rule.
- **You choose the harness and it chooses the model.** Each uses a small, fast
  model, or its default if your account doesn't have one.
- **It uses your own account,** through the harness's sign-in on this computer.
- **The setting says what is sent, and to whom.**

With nothing connected, or in a browser that can't run a harness, there is
nothing to turn on. Names work as they do today.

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
between them. The harness plugins are the first providers. The features that use
it stay in their own plugins.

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
  /** The community's relay URL. It picks the provider. */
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
a status and one `generate` function. The host owns the choice, limits, deadline
and cancelling, as it does for Decisions. There is no streaming, conversation,
output schema or model picker, because naming needs none of them.

### Alternatives considered

| Option | For | Against |
| --- | --- | --- |
| **A. New sibling service** (recommended) | Clear consent, and providers do one job | A third service with similar routing code |
| B. Add a "write text" question to Decisions | One service and one setting | Its providers return checked judgments with probabilities, not prose. Someone who allowed judgments would also be allowing writing |
| C. Open up the model call that safety reviews use | Already on main for Claude Code, Codex, goose and Pi | Built for a stricter job, as below |

Option C deserves a close look.
[`ReviewModelProvider.complete`](../src/features/agent-protection/models.ts) is
already a tool-free call that takes instructions and input and returns text. But
Codex and goose run it only in a worker supplied by a protection plugin, and
Claude Code runs it only with a saved API key, not an ordinary sign-in. Those
limits are right for safety reviews and would exclude many people here. Reuse
its code where it fits, and don't loosen it.

A could share its per-community routing with Decisions. That should be a
follow-up refactor and not hold up this proposal.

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

1. **The capability, hooked up to channel naming:** the service, its setting, one
   provider, and naming for conversations that start with a temporary name. Today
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

### 1. Does Buzz ask first, or tell you the first time?

A setting that is off and only in Settings would rarely be found. Turning it on
without a word would surprise people. Two ways to handle it:

- **Ask once.** The first time Buzz could name something, it asks, naming the AI
  it would use and what it would send. Nothing is sent before you say yes. If you
  say no, it doesn't ask again.
- **Tell once.** It is on when you have a harness connected. The first time it
  names something, a small note says which AI did it, with Undo and a way to turn
  it off.

Telling is smoother, and you already use that AI. But your first message in a
channel with only people was written for them, not for an AI, and Undo can't take
back what was sent.

**Recommendation:** ask once, with your connected harness already picked. One
answer covers every channel you create in that community. Either way, send only
text the creator wrote, never other people's messages or the member list. That
text can still quote or name someone, so the wording should say what is sent.

### 2. Is it fine to spend the person's own plan or credits?

A name is a tiny request, but it isn't free. The Usage plugin reads the
harness's saved sessions, so it would miss requests that save none.

**Recommendation:** yes. Say so in the setting and in the first-time message, and
count these requests in Usage separately from agents.

### 3. Can it change something other people see?

Everyone in a channel sees its name.

**Recommendation:** yes, for a channel you created, once, and only while it still
has its automatic name. Anything else shows you a suggestion first. Names
for threads would stay on your device until the relay supports them.

### 4. Whose settings apply, and what if a community routes its AI?

Some organizations send agents' requests through an
[agent gateway](configuration.md#agent-gateway). A request with no agent has no
place in that contract today.

**Recommendation:** the channel's creator uses their own setting for
that community, on that device. Where a gateway covers the community, offer a
harness only if its requests can follow the same route. Otherwise show it as
unavailable, with the reason. Don't quietly go around the gateway.

### 5. Which plugins can use it?

Any plugin that can ask could spend your money.

**Recommendation:** start with plugins that ship with Buzz. Before opening it to
others, show which plugin asked and let people turn each one off. Plugins run
with full trust, so this is about clarity and cost, not a security boundary.

### 6. What is it called in Settings?

"App-level AI" describes how it is built, not what it does.

**Recommendation:** **Writing help**, with the line "Lets Buzz suggest short
text, such as names, using AI you've connected."

## What approval means

Approving this agrees to a separate service (option A), the rules above, and the
answers to questions 1 to 5. Limits, names and screen designs can still change in
the pull requests that build it.
