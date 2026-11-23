#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${PI_HUB_INSTALL_DIR:-$HOME/.pi-hub}"
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

CLI_BIN=""
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/bin/pi-hub.mjs" ]]; then
  CLI_BIN="$SCRIPT_DIR/bin/pi-hub.mjs"
elif [[ -f "$INSTALL_DIR/bin/pi-hub.mjs" ]]; then
  CLI_BIN="$INSTALL_DIR/bin/pi-hub.mjs"
fi

PURGE=0
TARGET_ARG="both"
if [[ $# -gt 0 ]]; then
  ARGS=("$@")
  i=0
  while [[ $i -lt ${#ARGS[@]} ]]; do
    arg="${ARGS[$i]}"
    case "$arg" in
      --purge)
        PURGE=1
        ;;
      --target=*)
        TARGET_ARG="${arg#--target=}"
        ;;
      --target)
        if [[ $((i + 1)) -lt ${#ARGS[@]} ]]; then
          i=$((i + 1))
          TARGET_ARG="${ARGS[$i]}"
        else
          TARGET_ARG=""
        fi
        ;;
    esac
    i=$((i + 1))
  done
fi

NODE_SUPPORTED=0
if [[ -n "$CLI_BIN" ]] && command -v node >/dev/null 2>&1; then
  if node -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    process.exit(maj > 22 || (maj === 22 && min >= 18) ? 0 : 1);
  ' >/dev/null 2>&1; then
    NODE_SUPPORTED=1
  fi
fi

if [[ "$NODE_SUPPORTED" -eq 1 ]]; then
  if [[ $# -gt 0 ]]; then
    node "$CLI_BIN" uninstall "$@"
  else
    node "$CLI_BIN" uninstall
  fi
else
  PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
  PI_AGENT_DIR="${PI_AGENT_DIR%/}"

  if [[ -n "${OMP_AGENT_DIR:-}" ]]; then
    OMP_AGENT_RESOLVED="${OMP_AGENT_DIR%/}"
  elif [[ -n "${OMP_HOME:-}" ]]; then
    OMP_AGENT_RESOLVED="${OMP_HOME%/}/agent"
  else
    OMP_AGENT_RESOLVED="$HOME/.omp/agent"
  fi

  TARGET_LOWER="$(printf '%s' "$TARGET_ARG" | tr '[:upper:]' '[:lower:]')"
  case "$TARGET_LOWER" in
    pi)
      REMOVE_PI=1
      REMOVE_OMP=0
      ;;
    omp)
      REMOVE_PI=0
      REMOVE_OMP=1
      ;;
    both|auto)
      REMOVE_PI=1
      REMOVE_OMP=1
      ;;
    *)
      echo "❌ Error: Invalid --target \"$TARGET_ARG\". Expected one of: auto, pi, omp, both." >&2
      exit 1
      ;;
  esac

  echo "🧹 Cleaning up pi-hub extension symlinks..."
  LINKS_TO_REMOVE=()
  DATA_DIRS_TO_PURGE=()
  if [[ "$REMOVE_PI" -eq 1 ]]; then
    LINKS_TO_REMOVE+=("$PI_AGENT_DIR/extensions/pi-hub")
    DATA_DIRS_TO_PURGE+=("$PI_AGENT_DIR/pi-hub")
  fi
  if [[ "$REMOVE_OMP" -eq 1 ]]; then
    LINKS_TO_REMOVE+=("$OMP_AGENT_RESOLVED/extensions/pi-hub")
    DATA_DIRS_TO_PURGE+=("$OMP_AGENT_RESOLVED/pi-hub")
  fi

  for link in "${LINKS_TO_REMOVE[@]}"; do
    if [[ -L "$link" ]]; then
      rm -f "$link"
    elif [[ -e "$link" ]]; then
      rm -rf "$link"
    fi
  done

  if [[ "$PURGE" -eq 1 ]]; then
    if [[ -n "${PI_HUB_DIR:-}" ]]; then
      DATA_DIRS_TO_PURGE+=("${PI_HUB_DIR%/}")
    fi
    for dir in "${DATA_DIRS_TO_PURGE[@]}"; do
      if [[ -L "$dir" ]]; then
        rm -f "$dir"
      elif [[ -e "$dir" ]]; then
        rm -rf "$dir"
      fi
    done
    echo "🗑️  Purged pi-hub configuration and cache directories."
  fi
  echo "✅ pi-hub extension symlinks removed."
fi

if [[ "$PURGE" -eq 1 ]]; then
  if [[ -L "$INSTALL_DIR" ]]; then
    rm -f "$INSTALL_DIR"
    echo "🗑️  Removed $INSTALL_DIR"
  elif [[ -d "$INSTALL_DIR" ]]; then
    rm -rf "$INSTALL_DIR"
    echo "🗑️  Removed $INSTALL_DIR"
  fi
fi
