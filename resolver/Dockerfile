FROM node:22-alpine AS builder

WORKDIR /workspace

RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY resolver ./resolver
RUN corepack pnpm install --frozen-lockfile --filter @oversync/resolver... --filter !@oversync/contracts
RUN corepack pnpm --filter @oversync/sdk build
RUN corepack pnpm --filter @oversync/resolver build
RUN corepack pnpm --filter @oversync/resolver deploy --prod /app

FROM node:22-alpine AS runtime

WORKDIR /app

ENV NODE_ENV=production
COPY --from=builder /app ./
# Standard OCI labels (issue #400). Declared after the last RUN so a new
# revision does not invalidate cached layers. CI overrides the defaults with
# --build-arg; enforced by scripts/lib/dockerfile-oci-labels.mjs.
ARG OCI_SOURCE=https://github.com/karagozemin/OverSync
ARG OCI_REVISION=unknown
ARG OCI_VERSION=dev
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.revision="${OCI_REVISION}" \
      org.opencontainers.image.version="${OCI_VERSION}" \
      org.opencontainers.image.licenses="MIT"
USER node
ENV NODE_ENV=production
ENTRYPOINT ["node", "dist/index.js"]
CMD ["run"]
