# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:24.21.0-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6
FROM ${NODE_IMAGE} AS dependencies
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.3.4 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY apps/web/package.json apps/web/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/integrations/package.json packages/integrations/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM dependencies AS build
ARG VCS_REF=unknown
ENV CI=true BM_ENV=development \
    DATABASE_URL=postgresql://build_runtime:build_runtime@127.0.0.1/build \
    BETTER_AUTH_SECRET=build-only-synthetic-secret-000000000000000000000 \
    BETTER_AUTH_URL=http://localhost:3000 AUTH_RP_ID=localhost \
    AUTH_RP_ORIGIN=http://localhost:3000 AUTH_MAIL_MODE=capture \
    AUTH_TEST_CAPTURE_TOKEN=build-only-synthetic-capture-token \
    NEXT_TELEMETRY_DISABLED=1
COPY tsconfig.base.json ./
COPY apps ./apps
COPY packages ./packages
RUN pnpm --filter @bm/domain build && pnpm --filter @bm/contracts build && \
    pnpm --filter @bm/integrations build && pnpm --filter @bm/database build && \
    pnpm --filter @bm/web build

FROM ${NODE_IMAGE} AS runtime
ARG VCS_REF=unknown
LABEL org.opencontainers.image.source="https://github.com/abdulrahmanmuhamad/business-management" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VCS_REF}"
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0 \
    BM_RELEASE_SHA=${VCS_REF}
WORKDIR /app
RUN groupadd --system --gid 10001 bm && useradd --system --uid 10001 --gid bm --home /app bm
COPY --from=build --chown=bm:bm /workspace/apps/web/.next/standalone ./
COPY --from=build --chown=bm:bm /workspace/apps/web/.next/static ./apps/web/.next/static
USER 10001:10001
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
