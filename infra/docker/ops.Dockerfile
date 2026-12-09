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
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/integrations/package.json packages/integrations/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/ui/package.json packages/ui/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --prod --frozen-lockfile && \
    pnpm --config.allow-unused-patches=true --filter @bm/database deploy --prod --legacy /out

FROM postgres:18.6-bookworm@sha256:1c59e2c3c818eaa0f0628f695b36e7c9e362d6b219b36a54a32df645cbd7e1af AS runtime
ARG VCS_REF=unknown
ARG TARGETARCH
LABEL org.opencontainers.image.source="https://github.com/abdulrahmanmuhamad/business-management" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VCS_REF}"
# Official FiloSottile/age v1.2.1 release assets; exact downloaded bytes and
# provenance are recorded in docs/runbooks/tenant-selective-recovery.md.
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates curl xz-utils && \
    rm -rf /var/lib/apt/lists/* && \
    case "$TARGETARCH" in \
      amd64) age_sha256=7df45a6cc87d4da11cc03a539a7470c15b1041ab2b396af088fe9990f7c79d50 ;; \
      arm64) age_sha256=57fd79a7ece5fe501f351b9dd51a82fbee1ea8db65a8839db17f5c080245e99f ;; \
      *) echo 'Unsupported reviewed age architecture.' >&2; exit 1 ;; \
    esac && \
    curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
      "https://github.com/FiloSottile/age/releases/download/v1.2.1/age-v1.2.1-linux-${TARGETARCH}.tar.gz" --output /tmp/age.tar.gz && \
    printf '%s  /tmp/age.tar.gz\n' "$age_sha256" | sha256sum --check --strict && \
    tar --extract --gzip --file /tmp/age.tar.gz --directory /tmp --no-same-owner && \
    install --mode=0755 /tmp/age/age /tmp/age/age-keygen /usr/local/bin/ && \
    test "$(age --version)" = v1.2.1 && rm -rf /tmp/age /tmp/age.tar.gz
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack
ENV NODE_ENV=production BM_RELEASE_SHA=${VCS_REF}
WORKDIR /opt/bm
COPY --from=dependencies /out/node_modules ./node_modules
COPY package.json ./package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/database/migrations ./packages/database/migrations
COPY packages/database/scripts ./packages/database/scripts
COPY scripts/bootstrap-first-business.mjs ./scripts/bootstrap-first-business.mjs
COPY scripts/enroll-first-owner.mjs ./scripts/enroll-first-owner.mjs
COPY scripts/environment.mjs scripts/pnpm-command.mjs ./scripts/
COPY apps/worker/src/config.ts ./apps/worker/src/config.ts
COPY apps/web/lib/auth-environment.ts ./apps/web/lib/auth-environment.ts
COPY infra/staging/ops ./infra/staging/ops
RUN groupadd --system --gid 10001 bm && useradd --system --uid 10001 --gid bm --home /opt/bm bm && \
    chown -R bm:bm /opt/bm
USER 10001:10001
ENTRYPOINT ["/bin/bash"]
