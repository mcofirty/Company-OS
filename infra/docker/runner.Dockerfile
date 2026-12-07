# Environnement de travail d'un agent Claude Code (un conteneur par agent, voir ADR-083).
#   docker build -f infra/docker/runner.Dockerfile -t company-os-runner .
# Contient : le runner (prend les travaux à la passerelle interne, pilote Claude Code via le SDK
# Claude Agent) et les outils courants d'un poste de développement. Ne contient AUCUN secret :
# ni clé API (les appels au modèle passent par la passerelle), ni accès à la base.
FROM node:22.22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true COREPACK_HOME=/pnpm/corepack
RUN --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    corepack enable && corepack prepare pnpm@10.28.0 --activate
WORKDIR /app

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/runner/package.json apps/runner/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    pnpm install --frozen-lockfile --prod --filter @company-os/runner... \
    # Image Debian (glibc) : la variante musl du binaire Claude Code (≈ 400 Mo) est inutile.
 && rm -rf node_modules/.pnpm/@anthropic-ai+claude-agent-sdk-*-musl@*

FROM node:22.22-bookworm-slim AS runtime
# Outils de travail de l'agent (git, Python, recherche, archives). Pas de sudo, pas de Docker.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git curl jq ripgrep make unzip zip less procps \
      python3 python3-pip python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 && mkdir -p /data /shared && chown node:node /data /shared
ENV NODE_ENV=production \
    HOME=/data/home \
    WORK_DIR=/data/work \
    SHARED_DIR=/shared \
    CLAUDE_CONFIG_DIR=/data/claude \
    TMPDIR=/data/tmp \
    XDG_CACHE_HOME=/data/cache \
    npm_config_cache=/data/cache/npm \
    PIP_CACHE_DIR=/data/cache/pip \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    COREPACK_HOME=/data/cache/corepack \
    GIT_TERMINAL_PROMPT=0
WORKDIR /app
COPY --from=deps --chown=node:node /app /app
COPY --chown=node:node tsconfig.base.json ./
COPY --chown=node:node apps/runner apps/runner
COPY --chown=node:node infra/docker/runner-entrypoint.sh /usr/local/bin/runner-entrypoint.sh
USER node
# « Vivant » = processus du runner présent (il n'expose aucun port).
HEALTHCHECK --interval=20s --timeout=3s --retries=3 CMD kill -0 1 || exit 1
ENTRYPOINT ["/usr/local/bin/runner-entrypoint.sh"]
CMD ["apps/runner/node_modules/.bin/tsx", "apps/runner/src/main.ts"]
