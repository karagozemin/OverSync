FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@8.15.0 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/sdk/tsconfig.json packages/sdk/tsconfig.json
COPY packages/sdk/src packages/sdk/src
COPY resolver/package.json resolver/package.json
COPY resolver/tsconfig.json resolver/tsconfig.json
COPY resolver/src resolver/src

RUN pnpm install --frozen-lockfile --filter @oversync/resolver...
RUN pnpm --filter @oversync/sdk build
RUN pnpm --filter @oversync/resolver build
RUN pnpm deploy --filter @oversync/resolver --prod /app/deploy

FROM node:22-alpine AS runtime
WORKDIR /app
COPY --from=builder /app/deploy ./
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
