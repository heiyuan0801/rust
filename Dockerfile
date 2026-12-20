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
      cargo build --release --locked --features "$CARGO_FEATURES" --bin prismgate; \
    else \
      cargo build --release --locked --bin prismgate; \
    fi \
    && strip /app/target/release/prismgate

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home --shell /usr/sbin/nologin prismgate \
    && mkdir -p /data \
    && chown prismgate:prismgate /data \
    && chmod 0700 /data

COPY --from=rust-builder /app/target/release/prismgate /usr/local/bin/prismgate

USER prismgate
WORKDIR /data
ENV PRISMGATE_HOME=/data \
    PRISMGATE_HOST=0.0.0.0 \
    PRISMGATE_PORT=8091

EXPOSE 8091
VOLUME ["/data"]

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${PRISMGATE_PORT}/health || exit 1

ENTRYPOINT ["/usr/local/bin/prismgate"]
