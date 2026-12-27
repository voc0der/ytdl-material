# Fetching our utils
FROM ubuntu:26.04 AS utils
ENV DEBIAN_FRONTEND=noninteractive
# Use script due local build compability
COPY docker-utils/*.sh .
RUN chmod +x *.sh
# These fetch the newest ffmpeg 8.1 build and TwitchDownloader release. Docker reuses a cached
# step for as long as its text stays the same, which would keep what they fetched the first
# time, so a new REFRESH_DATE runs them again. The nightly build passes the day's date.
ARG REFRESH_DATE
# Running both binaries also proves they resolve their shared libraries.
RUN sh ./ffmpeg-fetch.sh && \
    /ffmpeg/bin/ffmpeg -hide_banner -version >/dev/null && \
    /ffmpeg/bin/ffprobe -hide_banner -version >/dev/null
RUN sh ./fetch-twitchdownloader.sh


# The system both servers run on.
FROM ubuntu:26.04 AS system
ARG DEBIAN_FRONTEND=noninteractive
ENV UID=1000
ENV GID=1000
ENV USER=youtube
ENV ALLOW_CONFIG_MUTATIONS=true

# The entrypoint runs the app as UID:GID, and the Ubuntu image already has an account at
# 1000:1000, so one is only created when a base image lacks it. It is never created at other
# IDs: files owned by IDs the base image does not use can stop rootless podman pulling the
# image (#643).
# The Ubuntu image ships Canonical's pebble service manager, which nothing here runs. It is
# a Go binary that only a new base image would update, so it goes rather than carrying the
# Go runtime's advisories into every scan of this image.
# Ubuntu publishes security fixes to its archive before it republishes the image, and
# installing packages leaves the ones the image already has at their old versions, so those
# are upgraded first. As in utils, a new REFRESH_DATE runs this step again, and with it every
# later step built on this stage: Node 26, npm 12, pm2, Deno and the Python packages.
ARG REFRESH_DATE
RUN { getent group "$GID" >/dev/null || groupadd -g "$GID" "$USER"; } && \
    { getent passwd "$UID" >/dev/null || useradd --system -m -u "$UID" -g "$GID" "$USER"; } && \
    rm -rf /usr/bin/pebble /var/lib/pebble && \
    apt-get update && \
    apt-get upgrade -y && \
    apt-get install -y --no-install-recommends curl ca-certificates tzdata libatomic1 && \
    ICU_PKG=$(apt-cache search '^libicu[0-9]+$' | awk '{print $1}' | sort -V | tail -1) && \
    apt-get install -y --no-install-recommends "${ICU_PKG}" && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*


# Base runtime image with Node.js 26 (installed via nvm for multi-arch compatibility)
FROM system AS base
ARG TARGETPLATFORM
ARG DEBIAN_FRONTEND=noninteractive
ENV NO_UPDATE_NOTIFIER=true
ENV PM2_HOME=/app/pm2
ENV npm_config_cache=/app/.npm

# Use NVM to install Node 26 for the target architecture.
ENV NODE_VERSION=26
RUN mkdir /usr/local/nvm
ENV PATH="/usr/local/nvm/current/bin:${PATH}"
ENV NVM_DIR=/usr/local/nvm
# install.sh already installs NODE_VERSION because it is set. nvm keeps the downloaded
# tarball in its cache, and Node ships C++ headers that are only needed to compile native
# addons (nothing here does), so both are removed in this same layer or they stay in the image.
# Node releases bundle an npm that can be months old, and advisories against the packages
# npm bundles land in this image with it, so npm moves to the newest npm 12 release.
RUN curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.8/install.sh | bash && \
    . "$NVM_DIR/nvm.sh" && \
    nvm install ${NODE_VERSION} && \
    nvm use v${NODE_VERSION} && \
    nvm alias default v${NODE_VERSION} && \
    npm install -g npm@12 --cache /tmp/npm-cache && \
    rm -rf /tmp/npm-cache && \
    nvm cache clear && \
    rm -rf "$NVM_DIR"/versions/node/*/include && \
    rm -f "$NVM_DIR/current" && \
    ln -s "$(dirname "$(dirname "$(command -v node)")")" "$NVM_DIR/current"

# Build frontend
ARG BUILDPLATFORM
FROM --platform=${BUILDPLATFORM} node:26 AS frontend
WORKDIR /build
COPY [ ".npmrc", "package.json", "package-lock.json", "angular.json", "tsconfig.json", "/build/" ]
COPY [ "src/", "/build/src/" ]
RUN npm ci && \
    npm run build


# The Rust server. It and the rust stage below are only built for `--target rust`, which the
# nightly image is: without a target, the Node image at the end of this file is built.
# It is compiled on the machine that builds the image, for the one the image is for: compiling on
# an emulated ARM machine is many times slower.
FROM --platform=${BUILDPLATFORM} rust:1-slim-trixie AS server
ARG TARGETARCH
WORKDIR /build
RUN case "$TARGETARCH" in \
        amd64) cpu=x86_64 ;; \
        arm64) cpu=aarch64 ;; \
        *) echo "Unsupported architecture: $TARGETARCH" && exit 1 ;; \
    esac && \
    apt-get update && \
    apt-get install -y "gcc-$(echo "$cpu" | tr _ -)-linux-gnu" && \
    rm -rf /var/lib/apt/lists/* && \
    rustup target add "$cpu-unknown-linux-gnu" && \
    printf '%s\n' \
        '[build]' "target = \"$cpu-unknown-linux-gnu\"" 'target-dir = "/target"' \
        "[target.$cpu-unknown-linux-gnu]" "linker = \"$cpu-linux-gnu-gcc\"" \
        '[env]' "CC_${cpu}_unknown_linux_gnu = \"$cpu-linux-gnu-gcc\"" \
        > "$CARGO_HOME/config.toml"
COPY [ "server/Cargo.toml", "server/Cargo.lock", "/build/" ]
# The dependencies on their own, so that they are only built again when they change.
RUN mkdir src && \
    echo 'fn main() {}' > src/main.rs && \
    cargo build --release --locked && \
    rm -r src
COPY [ "server/data/", "/build/data/" ]
COPY [ "server/src/", "/build/src/" ]
# Cargo goes by a file's date, and a checkout can be older than the placeholder above.
RUN touch src/main.rs && \
    cargo build --release --locked && \
    mv /target/*-linux-gnu/release/ytdl-material /ytdl-material


# The image with the Rust server, which has neither Node nor npm. See the Node image below for
# why curl_cffi, Deno and the ffmpeg libraries are here.
FROM system AS rust
RUN command -v setpriv >/dev/null && \
    apt-get update && \
    apt-get install -y --no-install-recommends gosu tini python3-minimal python-is-python3 python3-pip atomicparsley unzip && \
    pip install --no-cache-dir --break-system-packages pycryptodomex curl_cffi && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh

WORKDIR /app
COPY --from=utils [ "/ffmpeg/bin/", "/usr/local/bin/" ]
COPY --from=utils [ "/ffmpeg/lib/", "/usr/local/lib/" ]
COPY --chown=$UID:$GID --from=utils [ "/usr/local/bin/TwitchDownloaderCLI", "/usr/local/bin/TwitchDownloaderCLI"]
# All that this server needs of the Node one's folder. Only CI's builds have a version.json, and
# the pattern lets the others do without.
COPY --chown=$UID:$GID [ "Public API v1.yaml", "backend/entrypoint.sh", "backend/version.jso[n]", "/app/" ]
COPY --chown=$UID:$GID [ "backend/fix-scripts/", "/app/fix-scripts/" ]
COPY --chown=$UID:$GID [ "backend/appdata/", "/app/appdata/" ]
COPY --chown=$UID:$GID [ "backend/audio/", "/app/audio/" ]
COPY --chown=$UID:$GID [ "backend/video/", "/app/video/" ]
COPY --chown=$UID:$GID [ "backend/subscriptions/", "/app/subscriptions/" ]
COPY --chown=$UID:$GID --from=frontend [ "/build/backend/public/", "/app/public/" ]
COPY --chown=$UID:$GID --from=server [ "/ytdl-material", "/app/ytdl-material" ]
# Running the server also proves that it is for this machine and finds its libraries.
RUN chmod +x /app/fix-scripts/*.sh && \
    /app/ytdl-material --version

# Restart in Settings has to work without a process manager, which the Node image has in pm2.
ENV YTDL_RESTART_IN_PLACE=true
EXPOSE 17442
# tini cleans up after the programs that yt-dlp starts, when they outlive it.
ENTRYPOINT [ "tini", "--", "/app/entrypoint.sh" ]
CMD [ "/app/ytdl-material" ]


# Install backend deps
FROM base AS backend
WORKDIR /app
COPY [ "backend/","/app/" ]
# npm_config_cache points inside /app, so the cache would be copied into the final image.
RUN npm ci --omit=dev && \
    npm cache clean --force

# Final image
FROM base
# curl_cffi is what gives yt-dlp an impersonation target. The downloaded yt-dlp binary is a
# zipapp that runs on this system Python, so without curl_cffi installed here sites that
# fingerprint TLS answer 403 and yt-dlp only warns that no impersonate target is available.
RUN command -v setpriv >/dev/null && \
    npm install -g pm2 && \
    npm cache clean --force && \
    apt update && \
    apt install -y --no-install-recommends gosu python3-minimal python-is-python3 python3-pip atomicparsley build-essential unzip && \
    pip install --no-cache-dir --break-system-packages pycryptodomex curl_cffi && \
    apt remove -y --purge build-essential && \
    apt autoremove -y --purge && \
    apt clean && \
    rm -rf /var/lib/apt/lists/*

# Install Deno system-wide as yt-dlp's JavaScript runtime. The yt-dlp-ejs scripts it runs
# ship inside the downloaded yt-dlp binary, so no system-wide yt-dlp install is needed.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh

WORKDIR /app
# ffmpeg and ffprobe load their libraries from ../lib, so bin/ and lib/ land side by side.
COPY --from=utils [ "/ffmpeg/bin/", "/usr/local/bin/" ]
COPY --from=utils [ "/ffmpeg/lib/", "/usr/local/lib/" ]
# User 1000 already exist from base image
COPY --chown=$UID:$GID --from=utils [ "/usr/local/bin/TwitchDownloaderCLI", "/usr/local/bin/TwitchDownloaderCLI"]
COPY --chown=$UID:$GID [ "Public API v1.yaml", "/app/Public API v1.yaml" ]
COPY --chown=$UID:$GID --from=backend ["/app/","/app/"]
COPY --chown=$UID:$GID --from=frontend [ "/build/backend/public/", "/app/public/" ]
RUN chmod +x /app/fix-scripts/*.sh && \
    mkdir -p /app/pm2 /app/.npm && \
    chmod 777 /app/pm2 /app/.npm
# Add some persistence data
#VOLUME ["/app/appdata"]

EXPOSE 17442
ENTRYPOINT [ "/app/entrypoint.sh" ]
CMD [ "npm","start" ]
