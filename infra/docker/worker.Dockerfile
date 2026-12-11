# syntax=docker/dockerfile:1.7
ARG NODE_IMAGE=node:24.21.0-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6
ARG PYTHON_IMAGE=python:3.12.14-slim-bookworm@sha256:392307d22300de8b5986851a12d9176dfc0fc073e65bf6523ebd7dcbeb23564e
FROM ${PYTHON_IMAGE} AS ocr
# Immutable Debian snapshot; apt verifies signed metadata and package hashes.
# OpenCV's wheel needs GL/glib; ONNX needs the GNU C++/OpenMP runtimes.
RUN rm -f /etc/apt/sources.list.d/debian.sources && \
    printf '%s\n' 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/20261015T000000Z/ bookworm main' > /etc/apt/sources.list && \
    apt-get update && apt-get install -y --no-install-recommends \
      libgl1=1.6.0-1 libglib2.0-0=2.74.6-2+deb12u9 \
      libgomp1=12.2.0-14+deb12u1 libstdc++6=12.2.0-14+deb12u1 && \
    rm -rf /var/lib/apt/lists/*
COPY scripts/pnc-ocr-linux.lock /opt/pnc-ocr/requirements.lock
RUN python3.12 -m pip install --no-cache-dir --only-binary=:all: --require-hashes \
      --target /opt/pnc-ocr/packages -r /opt/pnc-ocr/requirements.lock
# The deployed adapter resolves ../../../scripts from /app/dist to /scripts.
COPY --chmod=0555 scripts/pnc-rapidocr.py /scripts/pnc-rapidocr.py
COPY --chmod=0444 scripts/verify-pnc-ocr-container.mjs /opt/pnc-ocr/verify-container.mjs
RUN chmod -R a+rX,go-w /opt/pnc-ocr /scripts && \
    python3.12 -I -B /scripts/pnc-rapidocr.py /opt/pnc-ocr/packages --verify

FROM ${NODE_IMAGE} AS dependencies
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
WORKDIR /workspace
RUN corepack enable && corepack prepare pnpm@12.3.4 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY apps/worker/package.json apps/worker/package.json
COPY packages/api-client/package.json packages/api-client/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/database/package.json packages/database/package.json
COPY packages/domain/package.json packages/domain/package.json
COPY packages/integrations/package.json packages/integrations/package.json
COPY packages/testing/package.json packages/testing/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY apps/web/package.json apps/web/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM dependencies AS build
COPY tsconfig.base.json ./
COPY apps/worker ./apps/worker
COPY packages ./packages
RUN pnpm --filter @bm/domain build && pnpm --filter @bm/contracts build && \
    pnpm --filter @bm/integrations build && pnpm --filter @bm/database build && \
    pnpm --filter @bm/worker build && \
    pnpm --config.allow-unused-patches=true --filter @bm/worker deploy --prod --legacy /out

FROM ${NODE_IMAGE} AS node-runtime
FROM ocr AS runtime
ARG VCS_REF=unknown
LABEL org.opencontainers.image.source="https://github.com/abdulrahmanmuhamad/business-management" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.version="${VCS_REF}"
ENV NODE_ENV=production BM_RELEASE_SHA=${VCS_REF}
COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
RUN groupadd --system --gid 10001 bm && useradd --system --uid 10001 --gid bm --home /app bm
COPY --from=build --chown=bm:bm /out ./
USER 10001:10001
# Fails the real image build if this user cannot load any library/model/script.
RUN --network=none node --version && \
    tar --version >/dev/null && gzip --version >/dev/null && \
    /usr/local/bin/python3.12 -I -B /scripts/pnc-rapidocr.py /opt/pnc-ocr/packages --verify
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/ready',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
