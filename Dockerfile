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


# The system the server runs on.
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
# later step built on this stage: Deno and the Python packages.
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


# Build the frontend. Node is only used here, by the Angular compiler: none of it is in the image.
ARG BUILDPLATFORM
FROM --platform=${BUILDPLATFORM} node:26 AS frontend
WORKDIR /build
COPY [ ".npmrc", "package.json", "package-lock.json", "angular.json", "tsconfig.json", "/build/" ]
COPY [ "src/", "/build/src/" ]
RUN npm ci && \
    npm run build


# Build the server. It is compiled on the machine that builds the image, for the one the image is
# for: compiling on an emulated ARM machine is many times slower. The release ZIP has the same
# program for use without Docker, so it is built on the oldest Debian that Rust has an image for
# and that still gets updates: it needs the glibc it was built with, or a newer one.
FROM --platform=${BUILDPLATFORM} rust:1-slim-bookworm AS server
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


# The server on its own, which build.yml puts in the release ZIP.
FROM scratch AS program
COPY --from=server [ "/ytdl-material", "/ytdl-material" ]


# Final image
FROM system
# curl_cffi is what gives yt-dlp an impersonation target. The downloaded yt-dlp binary is a
# zipapp that runs on this system Python, so without curl_cffi installed here sites that
# fingerprint TLS answer 403 and yt-dlp only warns that no impersonate target is available.
RUN command -v setpriv >/dev/null && \
    apt-get update && \
    apt-get install -y --no-install-recommends gosu tini python3-minimal python-is-python3 python3-pip atomicparsley unzip && \
    pip install --no-cache-dir --break-system-packages pycryptodomex curl_cffi && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Install Deno system-wide as yt-dlp's JavaScript runtime. The yt-dlp-ejs scripts it runs
# ship inside the downloaded yt-dlp binary, so no system-wide yt-dlp install is needed.
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh

WORKDIR /app
# ffmpeg and ffprobe load their libraries from ../lib, so bin/ and lib/ land side by side.
COPY --from=utils [ "/ffmpeg/bin/", "/usr/local/bin/" ]
COPY --from=utils [ "/ffmpeg/lib/", "/usr/local/lib/" ]
COPY --chown=$UID:$GID --from=utils [ "/usr/local/bin/TwitchDownloaderCLI", "/usr/local/bin/TwitchDownloaderCLI"]
# Only CI's builds have a version.json, and the pattern lets the others do without.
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

# Restart in Settings has to work without a process manager.
ENV YTDL_RESTART_IN_PLACE=true
EXPOSE 17442
# tini cleans up after the programs that yt-dlp starts, when they outlive it.
ENTRYPOINT [ "tini", "--", "/app/entrypoint.sh" ]
CMD [ "/app/ytdl-material" ]
