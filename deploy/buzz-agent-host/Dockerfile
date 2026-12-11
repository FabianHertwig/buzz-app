# The plain buzz-agent-host image: Node, git, ca-certificates, ripgrep and
# the bundled host. It has no agent tools; operators add the ones they run
# (see chart/README.md). Build from the repository root:
#   docker build -f deploy/buzz-agent-host/Dockerfile -t buzz-agent-host .
FROM node:24-slim AS build
WORKDIR /src
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile && pnpm run buzz-agent-host

FROM node:24-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/dist-headless/buzz-agent-host.mjs /opt/buzz-agent-host/
ENV BUZZ_AGENT_HOST_DATA=/data
RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
ENTRYPOINT ["node", "/opt/buzz-agent-host/buzz-agent-host.mjs"]
CMD ["run"]
