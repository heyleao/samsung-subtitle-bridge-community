ARG NODE_IMAGE=node:24.22.3-alpine3.24@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
FROM rust:1-alpine3.23@sha256:9577a4edf61be25721f5fa4006ad463b83ea52c0a17c6e6b673c72c794aee738 AS torrent-build
ARG CARGO_BUILD_JOBS=1
RUN apk add --no-cache git curl musl-dev make perl pkgconf ca-certificates
RUN cargo install cargo-auditable --version 0.7.7 --locked
WORKDIR /source
COPY torrent-engine/rqbit-hardening.patch /patches/hardening.patch
COPY torrent-engine/utp-ringbuf.patch /patches/utp-ringbuf.patch
COPY torrent-engine/rqbit.Cargo.lock /patches/Cargo.lock
RUN git init . \
    && git remote add origin https://github.com/ikatson/rqbit.git \
    && git fetch --depth=1 origin 4309d38769ef93f6ee4f01a1ab147009a197fa8f \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = 4309d38769ef93f6ee4f01a1ab147009a197fa8f \
    && git apply --unidiff-zero /patches/hardening.patch \
    && curl --fail --location --proto '=https' --proto-redir '=https' --tlsv1.2 https://static.crates.io/crates/librqbit-utp/librqbit-utp-0.7.0.crate --output /patches/librqbit-utp.crate \
    && echo '4f3bfdc73944bc76cab24d5690a98816770040a654c449edf5ff2b9ba22626aa  /patches/librqbit-utp.crate' | sha256sum -c - \
    && mkdir -p vendor/librqbit-utp \
    && tar -xzf /patches/librqbit-utp.crate -C vendor/librqbit-utp --strip-components=1 \
    && git apply --unidiff-zero --directory=vendor/librqbit-utp /patches/utp-ringbuf.patch \
    && cp /patches/Cargo.lock Cargo.lock \
    && echo '747c9a189318f91fbba5947e43b77db286bc5cc8ab8a9c5bd1de595f1c306b33  Cargo.lock' | sha256sum -c - \
    && test "${CARGO_BUILD_JOBS}" -ge 1 && test "${CARGO_BUILD_JOBS}" -le 4 \
    && cargo auditable build --locked -p rqbit --release --no-default-features --features rust-tls,disable-upload -j "${CARGO_BUILD_JOBS}"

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

FROM base AS bridge-runtime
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

# Optional independent backend. The default Compose explicitly builds runtime.
FROM bridge-runtime AS hosted
COPY --from=torrent-build /source/target/release/rqbit /usr/local/bin/rqbit
COPY torrent-engine/*.ts torrent-engine/blocked-peers.txt /app/torrent-engine/
COPY torrent-engine/RQBIT-LICENSE /app/licenses/RQBIT-LICENSE
ENV HOSTED_CONFIG=/run/secrets/hosted_config.json HOSTED_INVITE_FILE=/run/secrets/hosted_invite
ENTRYPOINT ["node", "--experimental-strip-types", "/app/torrent-engine/hosted-main.ts"]
CMD []
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "Promise.all(['http://127.0.0.1:7019/health.json','http://127.0.0.1:11470/health'].map(url=>fetch(url,{signal:AbortSignal.timeout(3000)}))).then(responses=>process.exit(responses.every(r=>r.ok)?0:1)).catch(()=>process.exit(1))"

FROM bridge-runtime AS runtime
