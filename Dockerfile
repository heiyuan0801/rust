# syntax=docker/dockerfile:1

FROM node:24-slim AS frontend-builder
WORKDIR /app/frontend
RUN corepack enable
COPY frontend/package.json frontend/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY frontend/ ./
RUN pnpm build

FROM rust:1-bookworm AS rust-builder
WORKDIR /app
ARG CARGO_FEATURES=""
COPY Cargo.toml Cargo.lock build.rs ./
COPY src ./src
COPY migrations ./migrations
COPY web ./web
COPY --from=frontend-builder /app/frontend/dist ./frontend/dist
RUN if [ -n "$CARGO_FEATURES" ]; then \
      cargo build --release --locked --features "$CARGO_FEATURES" --bin wangguan-rs; \
    else \
      cargo build --release --locked --bin wangguan-rs; \
    fi \
    && strip /app/target/release/wangguan-rs

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin wangguan \
    && mkdir -p /data \
    && chown wangguan:wangguan /data \
    && chmod 0700 /data

COPY --from=rust-builder /app/target/release/wangguan-rs /usr/local/bin/wangguan-rs

USER wangguan
WORKDIR /data
ENV WG_HOME=/data \
    WG_HOST=0.0.0.0 \
    WG_PORT=8091

EXPOSE 8091
VOLUME ["/data"]

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${WG_PORT}/health || exit 1

ENTRYPOINT ["/usr/local/bin/wangguan-rs"]
