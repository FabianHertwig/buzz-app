# ACP agents

Create agents that run any harness speaking the Agent Client Protocol (ACP) and answer you in Buzz. Each conversation continues its own agent session.

## Getting started

1. Install and sign in to your harness yourself; Buzz doesn't include it.
2. Go to **Agents** and create an agent with **ACP agent** as its **Harness**.
3. Open the agent's **Settings**, pick a preset or enter the command that starts your harness, and choose **Save**.
4. Review the exact command and choose **Confirm command**. Any later change to the command needs confirming again.
5. Mention your agent in a conversation to give it work.

---

## How it compares with the built-in harnesses

| Buzz feature | ACP agents |
|---|---|
| Plugin tools | Supported: served with the Buzz tools to every session |
| Plugin lifecycle hooks | Not supported: no hook runs around tools or turns |
| Plugin notes and wakes | Supported: notes are added to each prompt, and wakes run turns |
| Base and plugin prompt sections | Supported: sent as ACP's system prompt when the harness accepts one, otherwise ahead of the first message |
| Protection policies | Not supported: an agent with one refuses to run (fails closed) |
| Memory (`core`) | Supported: included in a new session's prompt |
| Resume | Through `session/resume` or `session/load`, whichever the harness offers |
| History transcripts | Only when the harness advertises `loadSession` |
| Session compaction | Not supported: refused |
| Messages during a turn | Queued for the next turn, not steered into the running one |
| Session scope | Thread or channel; no community-wide session |
| Conversation folders | Supported |
| Harness MCP servers | Loaded from its own configuration, next to the Buzz tools |
| Model and effort | The options the harness offers |
| Auto models | Not supported |
| Instructions changed mid-session | The next turn starts a new session |
| Usage and cost | Not reported; only context size, when the harness sends it |
| Gateway forwarding | Not supported |
| Voice in huddles | Not supported |
| Device-wide environment list | Not used: only the agent's own environment variables |
| Sign-in | Done outside Buzz; a signed-out harness gets a fresh process on the next message |
| Permission prompts | During a turn, "allow once", or "allow always" when that is all it offers; refused otherwise |
