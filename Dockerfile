# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

FROM denoland/deno:2.9.10@sha256:1a0ab94dea00a082299e85063c19ffb821ab797f3c5f7539212a866bb1ebe34c AS frontend-build
WORKDIR /repo
ARG UGOITE_SOURCE_SHA=unknown
ENV UGOITE_SOURCE_SHA=${UGOITE_SOURCE_SHA}
ENV CARGO_TARGET_DIR=target/rust
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl build-essential nodejs \
  && rm -rf /var/lib/apt/lists/*
# Rust compiler authority is rust-toolchain.toml; read the channel instead of
# hardcoding a second version here so drift is visible as a diff.
COPY rust-toolchain.toml ./
RUN channel="$(sed -n 's/^channel *= *"\([^"]*\)".*/\1/p' rust-toolchain.toml)" \
  && test -n "$channel" \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$channel"
ENV PATH="/root/.cargo/bin:${PATH}"
RUN rustup target add wasm32-unknown-unknown
COPY deno.json deno.lock ./
COPY Cargo.toml Cargo.lock ./
COPY frontend ./frontend
COPY scripts ./scripts
COPY crates ./crates
COPY vendor ./vendor
COPY shared ./shared
COPY docs/brand/assets ./docs/brand/assets
RUN cd frontend && deno install --frozen --allow-scripts=npm:@tailwindcss/oxide,npm:esbuild,npm:sharp
RUN bash scripts/build-ugoite-wasm.sh release target/wasm/ugoite_wasm.release.wasm
RUN bash scripts/activate-ugoite-wasm.sh release
RUN UGOITE_STATIC_SPA=true deno task frontend:build
RUN deno run -A frontend/scripts/generate-static-index.ts \
  frontend/.output/public/_build/.vite/manifest.json \
  frontend/.output/public/index.html

FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS rust-build
WORKDIR /repo
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl build-essential \
  && rm -rf /var/lib/apt/lists/*
# Rust compiler authority is rust-toolchain.toml; read the channel instead of
# hardcoding a second version here so drift is visible as a diff.
COPY rust-toolchain.toml ./
RUN channel="$(sed -n 's/^channel *= *"\([^"]*\)".*/\1/p' rust-toolchain.toml)" \
  && test -n "$channel" \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "$channel"
ENV PATH="/root/.cargo/bin:${PATH}"
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY vendor ./vendor
COPY frontend/src/lib/tool-runtime/runner-csp.txt ./frontend/src/lib/tool-runtime/runner-csp.txt
RUN cargo build -p ugoite-server --release --locked
RUN cargo build -p ugoite-cli --release --locked

FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS runtime-base
WORKDIR /app
ARG UGOITE_SOURCE_SHA=unknown
ENV UGOITE_SOURCE_SHA=${UGOITE_SOURCE_SHA}
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --create-home --home-dir /nonexistent --shell /usr/sbin/nologin ugoite \
  && mkdir -p /data /app/static \
  && chown -R ugoite:ugoite /data /app
ENV UGOITE_STATIC_DIR=/app/static
ENV UGOITE_ROOT=/data
ENV UGOITE_SERVER_ADDRESS=0.0.0.0:8000
EXPOSE 8000
USER ugoite
ENTRYPOINT ["ugoite-server"]

FROM runtime-base AS runtime-source
COPY --from=rust-build /repo/target/release/ugoite-server /usr/local/bin/ugoite-server
COPY --from=rust-build /repo/target/release/ugoite /usr/local/bin/ugoite
COPY --from=frontend-build /repo/frontend/.output/public /app/static

FROM runtime-base AS runtime-prebuilt
COPY target/rust/release/ugoite-server /usr/local/bin/ugoite-server
COPY target/rust/release/ugoite /usr/local/bin/ugoite
COPY frontend/.output/public /app/static

# Keep the portable source-build image as the default Dockerfile target.
FROM runtime-source AS runtime
