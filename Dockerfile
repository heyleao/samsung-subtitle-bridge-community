ARG NODE_IMAGE=node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
FROM ${NODE_IMAGE} AS base
ARG FFMPEG_VERSION=8.1.3-r0
RUN apk add --no-cache ffmpeg="${FFMPEG_VERSION}" ca-certificates
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json tsconfig.json ./
COPY vendor/ ./vendor/
RUN npm ci --ignore-scripts
COPY src/ ./src/
RUN npm run build && npm run typecheck && npm audit --omit=dev

FROM build AS production-dependencies
RUN npm prune --omit=dev --ignore-scripts

FROM base AS runtime
RUN rm -rf /usr/local/lib/node_modules/npm /opt/yarn-* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/yarn /usr/local/bin/yarnpkg
ENV NODE_ENV=production ADDON_CONFIG=/run/secrets/addon_config.json
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/vendor/mkv-core/package.json ./vendor/mkv-core/package.json
COPY --from=build /app/vendor/mkv-core/dist ./vendor/mkv-core/dist
COPY --from=build /app/vendor/mkv-core/LICENSE ./vendor/mkv-core/LICENSE
COPY LICENSE ./LICENSE
USER 1000:1000
EXPOSE 7019
CMD ["node", "dist/src/server.js"]
