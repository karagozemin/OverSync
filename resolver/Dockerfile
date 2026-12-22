FROM node:20-alpine AS builder
WORKDIR /app
RUN corepack enable
# Build context is the repository root: @oversync/resolver depends on the
# @oversync/sdk workspace package, which npm cannot resolve on its own.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/sdk/package.json packages/sdk/
COPY resolver/package.json resolver/
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@oversync/resolver..."
COPY packages/sdk/tsconfig.json packages/sdk/
COPY packages/sdk/src packages/sdk/src
COPY resolver/tsconfig.json resolver/
COPY resolver/src resolver/src
RUN pnpm --filter @oversync/sdk build && pnpm --filter @oversync/resolver build

FROM node:20-alpine AS runtime
WORKDIR /app/resolver
RUN corepack enable
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/packages/sdk/package.json /app/packages/sdk/package.json
COPY --from=builder /app/packages/sdk/dist /app/packages/sdk/dist
COPY --from=builder /app/resolver/node_modules ./node_modules
COPY --from=builder /app/resolver/dist ./dist
COPY resolver/package.json ./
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
