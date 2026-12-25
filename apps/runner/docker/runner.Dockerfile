# The runner image sandboxes boot from (SANDBOX_PROVIDER=docker and openshift; architecture 4.8, 4.9).
# Build it with `pnpm sandbox:image` (apps/runner/docker/build-image.sh). No secrets, keys or tokens
# here: the sandbox gets its run token and URLs as environment variables when it's created.

# The engine, Claude Code and the Codex CLI are pinned to exact versions (architecture 4.9; PRD
# §8.9: the unmodified Claude Code and Codex CLIs). Keep GRAPH_EXECUTION_VERSION equal to the version of the runner's
# `graph-execution` dependency in apps/runner/package.json. Until that version is on npm, the
# engine is installed from its tarball (`graph-execution-<version>.tgz`), which the build context
# holds next to this file (build-image.sh copies it there).
ARG GRAPH_EXECUTION_VERSION=2.0.8
ARG CLAUDE_CODE_VERSION=2.1.329
# `npm view @openai/codex version` when pinned; `codex login --with-api-key` exists in it.
ARG CODEX_VERSION=0.171.0
ARG NODE_MAJOR=22

# The demo tools (run demo PRD, "Sandbox image"): Playwright with its Chromium, ffmpeg, and
# tesseract with English data. Playwright is an exact npm version; the apt packages are exact
# Debian versions. The base image's Debian release decides which apt pins apply (bookworm or
# trixie); the build fails on any other release. Debian drops a version from its mirror when it
# ships a newer one: bump the pin when apt can't find it. List the current versions with
# `docker run --rm debian:bookworm bash -c 'apt-get update -qq && apt-cache policy ffmpeg tesseract-ocr tesseract-ocr-eng'`.
ARG PLAYWRIGHT_VERSION=1.65.1
ARG FFMPEG_VERSION_BOOKWORM=7:5.1.9-0+deb12u1
ARG TESSERACT_VERSION_BOOKWORM=5.3.0-2
ARG TESSERACT_ENG_VERSION_BOOKWORM=1:4.1.0-2
ARG FFMPEG_VERSION_TRIXIE=7:7.1.5-0+deb13u1
ARG TESSERACT_VERSION_TRIXIE=5.5.0-1+b1
ARG TESSERACT_ENG_VERSION_TRIXIE=1:4.1.0-2

# Debian; the unprivileged user `user` is created below. OpenShift runs the image as a random UID in
# group 0 instead, so `user` is in that group too, and what it may write, the group may write.
FROM debian:bookworm

ARG GRAPH_EXECUTION_VERSION
ARG CLAUDE_CODE_VERSION
ARG CODEX_VERSION
ARG NODE_MAJOR
ARG PLAYWRIGHT_VERSION
ARG FFMPEG_VERSION_BOOKWORM
ARG TESSERACT_VERSION_BOOKWORM
ARG TESSERACT_ENG_VERSION_BOOKWORM
ARG FFMPEG_VERSION_TRIXIE
ARG TESSERACT_VERSION_TRIXIE
ARG TESSERACT_ENG_VERSION_TRIXIE

USER root

# Login shells keep the PATH they're given. Setup commands and tests run with `bash -lc`, and
# Debian's /etc/profile sets PATH outright for every login shell, dropping the image's runtimes
# (ENV PATH below) and the version the runner picked for the repo (Node 20 first, ...). Its
# default stays for a shell that starts with no PATH.
RUN sed -i 's/^if \[ "\$(id -u)" -eq 0 \]; then$/if [ -n "${PATH-}" ]; then\n  :\nelif [ "$(id -u)" -eq 0 ]; then/' /etc/profile \
 && grep -q '^if \[ -n "${PATH-}" \]; then$' /etc/profile \
 && test "$(PATH=/gx-check/bin:/usr/bin:/bin bash -lc 'echo $PATH')" = /gx-check/bin:/usr/bin:/bin

# Node 22, git, certificates, and build tools for native npm modules (node-pty).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg git build-essential python3 \
 && curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

# The runner, npm and corepack's pnpm (which needs Node 22) must run on this Node: no other Node
# may come first on PATH.
RUN node --version | grep -q "^v${NODE_MAJOR}\." \
 && test "$(command -v node)" = /usr/bin/node

# ffmpeg and tesseract (English), at the exact versions of the base image's Debian release.
RUN . /etc/os-release \
 && case "$VERSION_CODENAME" in \
      bookworm) FFMPEG="$FFMPEG_VERSION_BOOKWORM"; TESSERACT="$TESSERACT_VERSION_BOOKWORM"; TESSERACT_ENG="$TESSERACT_ENG_VERSION_BOOKWORM" ;; \
      trixie) FFMPEG="$FFMPEG_VERSION_TRIXIE"; TESSERACT="$TESSERACT_VERSION_TRIXIE"; TESSERACT_ENG="$TESSERACT_ENG_VERSION_TRIXIE" ;; \
      *) echo "No ffmpeg/tesseract pins for Debian '$VERSION_CODENAME': add them to runner.Dockerfile" >&2; exit 1 ;; \
    esac \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      "ffmpeg=${FFMPEG}" "tesseract-ocr=${TESSERACT}" "tesseract-ocr-eng=${TESSERACT_ENG}" \
 && rm -rf /var/lib/apt/lists/* \
 && ffmpeg -version >/dev/null \
 && tesseract --list-langs | grep -qx eng

# Playwright, installed globally and resolvable from any folder through NODE_PATH, so the
# agents' scripts can `require('playwright')` without a local install. Its Chromium (with the
# headless shell and Playwright's own ffmpeg for video) and Chromium's system libraries are
# installed here, into a fixed folder every user can read: the sandbox never downloads a browser.
ENV NODE_PATH=/usr/lib/node_modules
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
RUN npm install -g playwright@${PLAYWRIGHT_VERSION} \
 && test "$(npm root -g)" = "$NODE_PATH" \
 && npx --yes playwright@${PLAYWRIGHT_VERSION} install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
 && cd / && node -e "require('playwright').chromium.launch().then((b) => b.close())"

# The repos' runtimes (runner/src/toolchain): one version each of Node, Python, Java and Ruby, the
# defaults a repo that asks for nothing gets: the image's Node 22, Python 3.12, Java 21 and Ruby
# 3.4, linked at /opt/gx/runtimes/<runtime>. A repo that asks for another version (.nvmrc,
# .python-version, pom.xml, ...) gets it downloaded by mise in the sandbox's download window, and
# the run's later sandboxes reuse that download (runner/src/toolchain/downloads.ts). Only the
# defaults are here, to keep the image small.
# Go, Rust (rustup), Bun and PHP (Composer) are here too; Go and rustup fetch the versions a repo
# pins themselves. Everything installs as `user` into folders it owns, so the sandbox can add
# versions. Pnpm and Yarn come from corepack: their versions are cached in COREPACK_HOME, which
# every Node's corepack shares (the runner fetches a repo's `packageManager` before installing).
ARG MISE_VERSION=2026.12.5
ARG MISE_SHA256_X64=144e9d71401f86e975375a1b466e8ee419f2e0c3f7a5d5d217e436545e1cc624
ARG MISE_SHA256_ARM64=6a229559d0f862ab0d336bea6878fe969b4833c3ee334506fb1c9b20c65365c6
ARG PNPM_VERSION=11.22.0
ARG YARN_VERSION=1.22.22
# Maven for Java repos without `mvnw` (Gradle repos bring `gradlew`).
ARG MAVEN_VERSION=3.9.16
ARG MAVEN_SHA512=831a8591fe20c8243b1dbe7d71e3244f31d1665b0804b2e825e38cbbe5ce0cafb8338851f90780735568773e0a6cd07bbec107cda0b896b008b861075358b6f6
ENV MISE_DATA_DIR=/opt/mise \
    MISE_CACHE_DIR=/tmp/mise-cache \
    COREPACK_HOME=/opt/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    RUSTUP_HOME=/opt/rustup \
    CARGO_HOME=/opt/cargo \
    JAVA_HOME=/opt/gx/runtimes/java
# None of these folders holds a `node`: /usr/bin's Node stays the first on PATH.
ENV PATH=/opt/gx/runtimes/python/bin:/opt/gx/runtimes/java/bin:/opt/maven/bin:/opt/gx/runtimes/ruby/bin:/opt/gx/runtimes/go/bin:/opt/gx/runtimes/bun/bin:/opt/cargo/bin:${PATH}

# Ruby's build libraries, PHP with Composer, and unzip (Bun, Composer).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libssl-dev libyaml-dev zlib1g-dev libffi-dev libreadline-dev libgmp-dev \
      php-cli php-curl php-mbstring php-xml php-zip composer unzip xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && php --version && composer --version

# The image's corepack (the runner runs on this Node): pnpm and yarn shims in /usr/bin.
RUN corepack enable

RUN id -u user >/dev/null 2>&1 || useradd --uid 1000 --gid 0 --create-home --shell /bin/bash user \
 && mkdir -p "$MISE_DATA_DIR" "$COREPACK_HOME" "$RUSTUP_HOME" "$CARGO_HOME" /opt/gx/runtimes \
 && chown user:0 "$MISE_DATA_DIR" "$COREPACK_HOME" "$RUSTUP_HOME" "$CARGO_HOME" /opt/gx/runtimes

# `mise --version` (as root) creates MISE_CACHE_DIR, so it is removed again: the installs below
# run as `user` and must create it themselves.
RUN case "$(dpkg --print-architecture)" in \
      amd64) ARCH=x64; SHA="$MISE_SHA256_X64" ;; \
      arm64) ARCH=arm64; SHA="$MISE_SHA256_ARM64" ;; \
      *) echo "No mise build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/mise \
      "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-${ARCH}" \
 && echo "${SHA}  /usr/local/bin/mise" | sha256sum -c - \
 && chmod 755 /usr/local/bin/mise \
 && mise --version \
 && rm -rf "$MISE_CACHE_DIR" \
 && curl -fsSL -o /tmp/maven.tgz \
      "https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/${MAVEN_VERSION}/apache-maven-${MAVEN_VERSION}-bin.tar.gz" \
 && echo "${MAVEN_SHA512}  /tmp/maven.tgz" | sha512sum -c - \
 && mkdir /opt/maven && tar -xzf /tmp/maven.tgz -C /opt/maven --strip-components=1 \
 && rm /tmp/maven.tgz

USER user
RUN cd /tmp \
 && export MISE_YES=1 \
 && mise install python@3.12 java@temurin-21 ruby@3.4 go@latest bun@latest \
 && ln -sfn "$(mise where python@3.12)" /opt/gx/runtimes/python \
 && ln -sfn "$(mise where java@temurin-21)" /opt/gx/runtimes/java \
 && ln -sfn "$(mise where ruby@3.4)" /opt/gx/runtimes/ruby \
 && ln -sfn "$(mise where go@latest)" /opt/gx/runtimes/go \
 && ln -sfn "$(mise where bun@latest)" /opt/gx/runtimes/bun \
 && rm -rf "$MISE_CACHE_DIR" \
 && curl -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain stable \
 && corepack prepare "pnpm@${PNPM_VERSION}" --activate \
 && corepack prepare "yarn@${YARN_VERSION}" --activate \
 && chmod -R g=u "$MISE_DATA_DIR" "$COREPACK_HOME" "$RUSTUP_HOME" "$CARGO_HOME" /opt/gx/runtimes

# The checks, as the sandbox user: the defaults are on PATH, Node is still the image's own, and
# pnpm starts without the network (the bug that stopped runs: pnpm had been prepared for root
# only, and the sandbox's corepack couldn't download it through the proxy). Then the same from a
# login shell, the way the runner runs setup commands and tests (`bash -lc`): every tool is found,
# and a version the runner put first on PATH stays first.
RUN cd /tmp \
 && test "$(command -v node)" = /usr/bin/node \
 && COREPACK_ENABLE_NETWORK=0 pnpm --version | grep -qx "${PNPM_VERSION}" \
 && COREPACK_ENABLE_NETWORK=0 yarn --version | grep -qx "${YARN_VERSION}" \
 && python3 --version | grep -q "^Python 3\.12\." && pip --version \
 && java -version 2>&1 | grep -q '"21\.' && mvn --version | grep -q "${MAVEN_VERSION}" \
 && ruby --version | grep -q "^ruby 3\.4\." && gem --version \
 && go version && bun --version && cargo --version && php --version >/dev/null \
 && bash -lc 'for t in node npm pnpm yarn python3 pip java mvn ruby gem bundle go bun cargo rustc php composer; do command -v "$t" >/dev/null || { echo "$t is missing from a login shell" >&2; exit 1; }; done' \
 && bash -lc 'python3 --version' | grep -q "^Python 3\.12\." \
 && test "$(PATH=/gx-check/bin:$PATH bash -lc 'echo ${PATH%%:*}')" = /gx-check/bin
USER root

# The unmodified Claude Code and Codex CLIs, and the engine's CLI, at exact versions.
COPY graph-execution-${GRAPH_EXECUTION_VERSION}.tgz /tmp/
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && npm install -g @openai/codex@${CODEX_VERSION} \
 && npm install -g /tmp/graph-execution-${GRAPH_EXECUTION_VERSION}.tgz \
 && rm /tmp/graph-execution-${GRAPH_EXECUTION_VERSION}.tgz \
 && claude --version && codex --version && test "$(graph-execution --version)" = "${GRAPH_EXECUTION_VERSION}"

# The built runner and its production node_modules (`pnpm deploy --prod`, see build-image.sh).
COPY runner-out/ /opt/gx/runner/
# node-pty was installed on the build machine and has no Linux prebuilds: compile its native
# part for this image with npm's own node-gyp. Not `npm rebuild`, which also runs its `prepare`
# (a TypeScript build: `lib/` is already compiled, and tsc isn't installed here).
RUN cd /opt/gx/runner/node_modules/node-pty \
 && node "$(npm root -g)/npm/node_modules/node-gyp/bin/node-gyp.js" rebuild \
 && node scripts/post-install.js \
 && cd /opt/gx/runner && node -e "require('node-pty')" \
 && ln -sf /opt/gx/runner/dist/main.js /opt/gx/runner/main.js

# The unprivileged user the runner and the agents run as, and the run's work folder.
RUN id -u user >/dev/null 2>&1 || useradd --uid 1000 --gid 0 --create-home --shell /bin/bash user \
 && mkdir -p /home/user/work \
 && chown -R user:0 /home/user \
 && chmod -R g=u /home/user

# A random UID has no entry in /etc/passwd to take its home from.
ENV HOME=/home/user
USER user
WORKDIR /home/user/work
# The sandbox user can launch the baked-in Chromium, from outside any project.
RUN cd /tmp && node -e "require('playwright').chromium.launch().then((b) => b.close())"
