FROM node:22-alpine AS build

WORKDIR /app
RUN corepack enable

# Install the resolver with its in-repository SDK dependency from the workspace
# root. The resolver manifest uses workspace:* and cannot be installed alone.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/sdk/tsconfig.json packages/sdk/tsconfig.json
COPY resolver/package.json resolver/package.json
COPY resolver/tsconfig.json resolver/tsconfig.json
RUN pnpm install --frozen-lockfile --filter @oversync/resolver...

COPY packages/sdk/ packages/sdk/
COPY resolver/ resolver/
RUN pnpm --filter @oversync/sdk build \
  && pnpm --filter @oversync/resolver build

FROM node:22-alpine AS production-dependencies

WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY resolver/package.json resolver/package.json
RUN pnpm install --frozen-lockfile --prod --filter @oversync/resolver...

FROM node:22-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV HEALTHCHECK_PATH=/health
ENV HEALTHCHECK_INTERVAL=30s
ENV HEALTHCHECK_TIMEOUT=5s
ENV HEALTHCHECK_RETRIES=3
ENV HEALTHCHECK_START_PERIOD=10s

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=production-dependencies --chown=node:node /app/resolver/node_modules ./resolver/node_modules
COPY --from=production-dependencies --chown=node:node /app/packages/sdk/node_modules ./packages/sdk/node_modules
COPY --from=build --chown=node:node /app/resolver/package.json ./resolver/package.json
COPY --from=build --chown=node:node /app/resolver/dist ./resolver/dist
COPY --from=build --chown=node:node /app/packages/sdk/package.json ./packages/sdk/package.json
COPY --from=build --chown=node:node /app/packages/sdk/dist ./packages/sdk/dist

# Standard OCI labels (issue #400). Declared after dependency layers so a new
# revision does not invalidate cached installs. CI supplies the build args.
ARG OCI_SOURCE=https://github.com/karagozemin/OverSync
ARG OCI_REVISION=unknown
ARG OCI_VERSION=dev
LABEL org.opencontainers.image.source="${OCI_SOURCE}" \
      org.opencontainers.image.revision="${OCI_REVISION}" \
      org.opencontainers.image.version="${OCI_VERSION}" \
      org.opencontainers.image.licenses="MIT"

USER node
WORKDIR /app/resolver
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const p=process.env.PORT||8080,path=process.env.HEALTHCHECK_PATH||'/health';const r=require('http').get({host:'127.0.0.1',port:p,path,timeout:4000},res=>process.exit(res.statusCode>=200&&res.statusCode<300?0:1));r.on('timeout',()=>{r.destroy();process.exit(1)});r.on('error',()=>process.exit(1));"]

ENTRYPOINT ["node", "dist/index.js"]
CMD ["run"]
