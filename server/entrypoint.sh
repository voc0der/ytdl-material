#!/bin/bash
set -eu

resolve_runtime_env() {
    local default_value="$1"
    shift
    local resolved_value=""
    local env_name

    for env_name in "$@"; do
        resolved_value="$(printenv "$env_name" 2>/dev/null || true)"
        if [ -n "$resolved_value" ]; then
            printf '%s' "$resolved_value"
            return
        fi
    done

    printf '%s' "$default_value"
}

is_truthy() {
    case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
        1|true|yes|on)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

python_target_has_curl_cffi() {
    python3 - "$1" <<'PY'
import importlib.util
import sys

sys.path.insert(0, sys.argv[1])
sys.exit(0 if importlib.util.find_spec("curl_cffi") is not None else 1)
PY
}

install_ytdlp_impersonation_dependencies() {
    local enabled
    local target_path

    enabled="$(resolve_runtime_env false \
        ytdl_enable_ytdlp_impersonation_dependencies \
        YTDL_ENABLE_YTDLP_IMPERSONATION_DEPENDENCIES \
        ytdl_enable_curl_cffi \
        YTDL_ENABLE_CURL_CFFI)"

    if ! is_truthy "$enabled"; then
        return
    fi

    target_path="$(resolve_runtime_env appdata/ytdlp-impersonation/python \
        ytdl_ytdlp_impersonation_python_path \
        YTDL_YTDLP_IMPERSONATION_PYTHON_PATH)"

    # curl_cffi is the only thing that has to go here. The downloaded yt-dlp binary runs on
    # this same interpreter, so it picks curl_cffi up off PYTHONPATH. Installing yt-dlp here
    # as well would shadow the binary whose version the UI reports, which is why this used to
    # need the update channel plumbed through the entrypoint.
    if python_target_has_curl_cffi "$target_path"; then
        echo "[entrypoint] yt-dlp impersonation dependencies are already installed"
        export PYTHONPATH="${target_path}${PYTHONPATH:+:${PYTHONPATH}}"
        return
    fi

    echo "[entrypoint] Installing optional yt-dlp impersonation dependencies"
    mkdir -p "$target_path"
    python3 -m pip install --upgrade --target "$target_path" curl_cffi

    if ! python_target_has_curl_cffi "$target_path"; then
        echo "[entrypoint] ERROR: yt-dlp impersonation dependencies were not available after installation."
        exit 1
    fi

    export PYTHONPATH="${target_path}${PYTHONPATH:+:${PYTHONPATH}}"
}

resolve_transcoding_mode() {
    local env_mode
    local env_name

    for env_name in ytdl_transcoding YTDL_TRANSCODING; do
        if printenv "$env_name" >/dev/null 2>&1; then
            env_mode="$(printenv "$env_name")"
            printf '%s' "$env_mode" | tr '[:upper:]' '[:lower:]' | \
                sed 's/^[[:space:]]*//;s/[[:space:]]*$//'
            return
        fi
    done

    if [ ! -r appdata/default.json ]; then
        return
    fi

    python3 -I - <<'PY'
import json
import sys
try:
    with open('appdata/default.json', encoding='utf-8') as config_file:
        config = json.load(config_file)
    if 'YtdlMaterial' in config:
        root = config.get('YtdlMaterial') or {}
    else:
        root = config.get('YoutubeDLMaterial') or {}
    mode = root.get('Downloader', {}).get('transcoding')
    if mode is not None:
        sys.stdout.write(str(mode).strip().lower())
except (AttributeError, OSError, TypeError, ValueError):
    # The server will report malformed config with its normal startup diagnostics.
    pass
PY
}

# Variables that did something up to 1.4.5 and do nothing now. Starting with one could mean going on
# without the certificates it names, so it has to be renamed or removed first. These are listed by
# name because others that begin with NODE_ are not the user's: Kubernetes sets some, and a tool that
# recreates a container can carry NODE_VERSION over from the old image.
# Remove this check in 1.6.0.
refuse_old_variables() {
    local found=""
    local name

    for name in NODE_DEBUG NODE_ENV NODE_EXTRA_CA_CERTS NODE_NO_WARNINGS NODE_OPTIONS NODE_PATH \
        NODE_TLS_REJECT_UNAUTHORIZED NODE_USE_ENV_PROXY NODE_USE_SYSTEM_CA; do
        [ -n "${!name:-}" ] || continue
        found="true"
        case "$name" in
            NODE_EXTRA_CA_CERTS)
                echo "[entrypoint] WARNING: $name is now called ytdl_ca_cert. Rename it."
                ;;
            NODE_TLS_REJECT_UNAUTHORIZED|NODE_USE_SYSTEM_CA)
                echo "[entrypoint] WARNING: $name has no effect any more. Remove it. To trust a private certificate authority, name its certificate file in ytdl_ca_cert."
                ;;
            *)
                echo "[entrypoint] WARNING: $name has no effect any more. Remove it."
                ;;
        esac
    done

    if [ -n "$found" ]; then
        echo "[entrypoint] ERROR: The container is not starting until the variables above are changed. This check goes away in 1.6.0."
        exit 1
    fi
}

package_is_installed() {
    dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'ok installed'
}

transcoding_runtime_is_installed() {
    local transcoding_mode="$1"

    package_is_installed libva-drm2 || return 1

    case "$transcoding_mode" in
        qsv|intel|quicksync)
            ls /usr/lib/*/dri/iHD_drv_video.so >/dev/null 2>&1 || return 1
            package_is_installed libmfx-gen1.2 || return 1
            ;;
        *)
            ls /usr/lib/*/dri/*_drv_video.so >/dev/null 2>&1 || return 1
            ;;
    esac
}

install_transcoding_drivers() {
    local transcoding_mode="$1"

    # Only VAAPI/QSV need userspace drivers inside the container.
    # NVENC (libcuda) and AMF (libamfrt) runtimes come from the host via the container runtime.
    case "$transcoding_mode" in
        vaapi|qsv|intel|quicksync)
            ;;
        *)
            return
            ;;
    esac

    # Skip only when the complete mode-specific runtime is present from a previous
    # start or a derived image. A VA driver alone cannot open /dev/dri devices.
    if transcoding_runtime_is_installed "$transcoding_mode"; then
        echo "[entrypoint] VAAPI/QSV userspace drivers are already installed"
        return
    fi

    if [ "$(id -u)" != "0" ]; then
        echo "[entrypoint] WARNING: ytdl_transcoding is set to '$transcoding_mode' but the container is not running as root, so VAAPI/QSV drivers cannot be installed automatically. Hardware acceleration will likely fail its flight test."
        return
    fi

    echo "[entrypoint] Installing VAAPI/QSV userspace drivers for ytdl_transcoding='$transcoding_mode'"
    export DEBIAN_FRONTEND=noninteractive
    if ! apt-get update; then
        echo "[entrypoint] WARNING: apt-get update failed; hardware acceleration drivers were not installed."
        return
    fi
    apt-get install -y --no-install-recommends libva-drm2 || echo "[entrypoint] WARNING: libva-drm2 could not be installed"
    apt-get install -y --no-install-recommends mesa-va-drivers || echo "[entrypoint] WARNING: mesa-va-drivers could not be installed"
    apt-get install -y --no-install-recommends intel-media-va-driver-non-free || \
        apt-get install -y --no-install-recommends intel-media-va-driver || \
        echo "[entrypoint] WARNING: intel-media-va-driver could not be installed"
    case "$transcoding_mode" in
        qsv|intel|quicksync)
            apt-get install -y --no-install-recommends libmfx-gen1.2 || echo "[entrypoint] WARNING: libmfx-gen1.2 could not be installed"
            ;;
    esac
    rm -rf /var/lib/apt/lists/*
}

resolve_runtime_home() {
    local passwd_name
    local passwd_uid
    local passwd_home

    while IFS=: read -r passwd_name _ passwd_uid _ _ passwd_home _; do
        if [ "$passwd_name" = "$1" ] || [ "$passwd_uid" = "$1" ]; then
            printf '%s' "${passwd_home:-/}"
            return
        fi
    done < /etc/passwd

    printf '/'
}

has_supplementary_groups() {
    local primary_gid
    local group_gid
    local group_ids

    primary_gid="$(id -g)"
    group_ids="$(id -G 2>/dev/null || true)"
    for group_gid in $group_ids; do
        if [ "$group_gid" != "$primary_gid" ]; then
            return 0
        fi
    done

    return 1
}

# Scripts mounted at hooks/init.d, in name order (the image sets no locale, so byte order),
# as whoever the container started as: root by default, which is what installing a package
# needs. The server runs the other stages. A failing script stops the
# container starting, since what comes after it may depend on it.
run_init_hooks() {
    local hooks_dir="hooks/init.d"
    local hook

    [ -d "$hooks_dir" ] || return 0

    for hook in "$hooks_dir"/*; do
        [ -f "$hook" ] || continue
        if [ ! -x "$hook" ]; then
            echo "[entrypoint] Skipping init hook $hook: it is not executable (chmod +x it)"
            continue
        fi
        echo "[entrypoint] Running init hook $hook"
        if ! YTDL_EVENT=init "$hook"; then
            echo "[entrypoint] ERROR: init hook $hook failed, so the container is not starting."
            exit 1
        fi
    done
}

refuse_old_variables

runtime_uid="$(resolve_runtime_env 1000 ytdl_uid uid UID)"
runtime_gid="$(resolve_runtime_env 1000 ytdl_gid gid GID)"
transcoding_mode="$(resolve_transcoding_mode)"

install_ytdlp_impersonation_dependencies
install_transcoding_drivers "$transcoding_mode"
run_init_hooks

# Check if we're running as root
if [ "$(id -u)" = "0" ]; then
    # Running as root - fix permissions and drop privileges
    echo "[entrypoint] Running as root, fixing permissions (this may take a while)"
    # hooks/ is left alone: it is usually a read-only mount of the host's own files.
    find . -path ./hooks -prune -o \! -user "$runtime_uid" -exec chown "$runtime_uid:$runtime_gid" '{}' + || echo "WARNING! Could not change directory ownership. If you manage permissions externally this is fine, otherwise you may experience issues when downloading or deleting videos."
    case "$transcoding_mode" in
        vaapi|qsv|intel|quicksync)
            if has_supplementary_groups; then
                # Docker's group_add values exist in the process' supplementary group
                # list, not necessarily in /etc/group. Preserve that kernel-level list
                # for DRI access while matching gosu's HOME resolution behavior.
                HOME="$(resolve_runtime_home "$runtime_uid")"
                export HOME
                exec setpriv --reuid "$runtime_uid" --regid "$runtime_gid" --keep-groups -- "$@"
            fi
            ;;
    esac

    # Keep the established privilege-drop behavior outside the DRI group_add case.
    exec gosu "$runtime_uid:$runtime_gid" "$@"
else
    # Already running as non-root user
    echo "[entrypoint] Running as non-root user (UID=$(id -u), GID=$(id -g))"
    exec "$@"
fi
