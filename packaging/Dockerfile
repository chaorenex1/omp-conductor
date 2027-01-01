FROM node:22-bookworm AS linux-workspace
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends libfuse3-dev libssl-dev libsqlite3-dev \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /provider
COPY native/workspace/*.hpp native/workspace/main.cpp native/workspace/core.cpp native/workspace/fuse.cpp native/workspace/build.sh ./
RUN sh build.sh && strip build/omp-workspace

FROM node:22-bookworm AS app
WORKDIR /app
RUN npm install --prefix packaging --ignore-scripts --no-audit --no-fund \
      @oven/bun-linux-x64@1.4.4 resedit@3.1.1 pe-library@2.0.3
COPY packaging/entry.mjs packaging/
COPY bin/launch.mjs bin/
# The runtime resolves the installed host's package exports on disk. Keep project
# configuration and dotenv loading off, but allow package.json resolution.
RUN --mount=type=cache,target=/root/.bun/install/cache set -eu; for platform in linux windows; do \
      if [ "$platform" = windows ]; then out=win32-x64/omp-conductor.exe; else out=linux-x64/omp-conductor; fi; \
      packaging/node_modules/@oven/bun-linux-x64/bin/bun build --compile --target=bun-$platform-x64 \
        --no-compile-autoload-dotenv --no-compile-autoload-bunfig --no-compile-autoload-tsconfig \
        --compile-autoload-package-json --outfile="runtime/$out" packaging/entry.mjs; \
    done
COPY assets/ assets/
COPY packaging/windows.mjs packaging/
COPY package.json ./
ARG RELEASE_VERSION
RUN set -eu; if [ -n "$RELEASE_VERSION" ]; then npm pkg set version="$RELEASE_VERSION"; fi; \
    node packaging/windows.mjs runtime/win32-x64/omp-conductor.exe "$(node -p 'require("./package.json").version')"

FROM app AS package
COPY --from=linux-workspace /provider/build/omp-workspace native/workspace/dist/linux-x64/omp-workspace
COPY --from=windows /omp-workspace.exe native/workspace/dist/win32-x64/omp-workspace.exe
COPY native/workspace/package.mjs native/workspace/
COPY bin/ bin/
COPY src/ src/
COPY prompts/ prompts/
COPY README.md ./
RUN node native/workspace/package.mjs --stage-release && mkdir /out \
    && npm pack --ignore-scripts --pack-destination /out --silent

FROM scratch
COPY --from=package /out/ /
