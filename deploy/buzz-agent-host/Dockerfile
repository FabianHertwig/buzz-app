# The buzz-agent-host image: Node, the bundled host and the three harness
# CLIs it can run. Build from the repository root:
#   docker build -f deploy/buzz-agent-host/Dockerfile -t buzz-agent-host .
FROM node:24-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm run buzz-agent-host

FROM node:24-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git bzip2 \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex @anthropic-ai/claude-code \
  && curl -fsSL https://github.com/block/goose/releases/latest/download/download_cli.sh \
    | CONFIGURE=false GOOSE_BIN_DIR=/usr/local/bin bash
COPY --from=build /src/dist-headless/buzz-agent-host.mjs /opt/buzz-agent-host/
ENV BUZZ_AGENT_HOST_DATA=/data
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
ENTRYPOINT ["node", "/opt/buzz-agent-host/buzz-agent-host.mjs"]
CMD ["run"]
