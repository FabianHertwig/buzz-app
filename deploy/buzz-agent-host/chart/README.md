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
goose's `GOOSE_PROVIDER`, `GOOSE_MODEL` and provider key. Each tool is given
only its own variables (`GOOSE_*` and provider keys, `CODEX_*` and
`OPENAI_*`, `CLAUDE_*` and `ANTHROPIC_*`) plus `PATH`, `HOME`, locale, TLS
and proxy settings.
