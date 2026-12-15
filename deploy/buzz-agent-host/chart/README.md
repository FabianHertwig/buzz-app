# buzz-agent-host chart

An example chart that runs `buzz-agent-host run` with its data on a
persistent volume. Set `relayUrl` to the community's relay and `image` to an
image with the agent tools you run.

## Installing agent tools

The plain image (`deploy/buzz-agent-host/Dockerfile`) has no agent tools.
Build your own image on top of it with the tools you use, pinned to a
version; buzz-agent-host never downloads or updates them:

```dockerfile
FROM buzz-agent-host
USER root
RUN npm install -g @openai/codex@<version> @anthropic-ai/claude-code@<version>
# goose: copy a release binary you have checked into /usr/local/bin/goose
USER node
```

Each tool is found on `PATH`, or at `GOOSE_BIN`, `CODEX_BIN` or `CLAUDE_BIN`.

## Credentials

Put each tool's credentials in a Secret and name it in `envFromSecret`, for
example `OPENAI_API_KEY` for Codex, `ANTHROPIC_API_KEY` for Claude Code and
goose's `GOOSE_PROVIDER`, `GOOSE_MODEL` and provider key. Every tool gets the
container's full environment except `BUZZ_*` and `NOSTR_*`
variables, so any variable set here (for example a
`GITHUB_TOKEN` for `gh`) reaches every agent.

## Decisions (Jev)

Message watches can carry a classifier that filters matches for relevance.
On this host it runs on TypeSafe's Jev only when the Secret sets
`BUZZ_TYPESAFE_API_KEY`, a TypeSafe key separate from the agents' model
keys. The host answers only for `relayUrl`'s community, removes the
variable from its environment at startup, and never passes it to an agent
tool. With it set, the host sends TypeSafe each classified message's text,
its context and the classifier's instructions, as the Buzz app's Jev does,
and agents also get the `decisions_ask` tool, which sends TypeSafe whatever state and questions the agent passes it, apart from any watch. Without it, or when TypeSafe
fails, a classified watch wakes its agent on every matching message, and the
watch reports why it wasn't filtered.
