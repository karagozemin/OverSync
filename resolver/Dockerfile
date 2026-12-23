FROM node:22-alpine AS builder
WORKDIR /workspace
RUN corepack enable
COPY . .
RUN pnpm install --filter @oversync/resolver... --frozen-lockfile
RUN pnpm --filter @oversync/resolver... build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /workspace/node_modules/.pnpm ./node_modules/.pnpm
COPY --from=builder /workspace/resolver/package.json ./resolver/package.json
COPY --from=builder /workspace/resolver/dist ./resolver/dist
COPY --from=builder /workspace/resolver/node_modules ./resolver/node_modules
COPY --from=builder /workspace/packages/sdk/package.json ./packages/sdk/package.json
COPY --from=builder /workspace/packages/sdk/dist ./packages/sdk/dist
COPY --from=builder /workspace/packages/sdk/node_modules ./packages/sdk/node_modules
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
WORKDIR /app/resolver
ENTRYPOINT ["node", "dist/index.js"]
CMD ["run"]
