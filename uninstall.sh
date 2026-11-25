#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${PI_HUD_INSTALL_DIR:-${PI_HUB_INSTALL_DIR:-$HOME/.pi-hud}}"
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

CLI_BIN=""
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/bin/pi-hud.mjs" ]]; then
  CLI_BIN="$SCRIPT_DIR/bin/pi-hud.mjs"
elif [[ -f "$INSTALL_DIR/bin/pi-hud.mjs" ]]; then
  CLI_BIN="$INSTALL_DIR/bin/pi-hud.mjs"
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
  exec node "$CLI_BIN" uninstall "$@"
else
  PI_AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
  PI_AGENT_DIR="${PI_AGENT_DIR%/}"

  valid_omp_profile() {
    local name="$1"
    name="${name#"${name%%[![:space:]]*}"}"
    name="${name%"${name##*[![:space:]]}"}"
    if [[ "$name" != default && "$name" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ && ! "$name" =~ (\.$|^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)) ]]; then
      printf '%s' "$name"
    fi
  }
  OMP_CONFIG_NAME="${PI_CONFIG_DIR:-.omp}"
  OMP_PROFILE_NAME="$(valid_omp_profile "${OMP_PROFILE-${PI_PROFILE:-}}")"
  OMP_LEGACY_PROFILE="$(valid_omp_profile "${PI_PROFILE:-}")"
  OMP_LEGACY_AGENT=""
  if [[ -n "$OMP_LEGACY_PROFILE" ]]; then
    OMP_LEGACY_AGENT="$HOME/${OMP_CONFIG_NAME#/}/profiles/$OMP_LEGACY_PROFILE/agent"
  fi
  if [[ -n "${OMP_AGENT_DIR:-}" ]]; then
    OMP_AGENT_RESOLVED="${OMP_AGENT_DIR%/}"
  elif [[ -n "${OMP_HOME:-}" ]]; then
    OMP_AGENT_RESOLVED="${OMP_HOME%/}/agent"
  elif [[ -n "$OMP_PROFILE_NAME" ]]; then
    OMP_AGENT_RESOLVED="$HOME/${OMP_CONFIG_NAME#/}/profiles/$OMP_PROFILE_NAME/agent"
  elif [[ -n "${PI_CODING_AGENT_DIR:-}" && "$PI_CODING_AGENT_DIR" != "$OMP_LEGACY_AGENT" ]]; then
    OMP_AGENT_RESOLVED="$PI_AGENT_DIR"
  else
    OMP_AGENT_RESOLVED="$HOME/${OMP_CONFIG_NAME#/}/agent"
  fi
  if [[ -d "$PI_AGENT_DIR" ]]; then PI_AGENT_DIR="$(cd -P -- "$PI_AGENT_DIR" && pwd)"; fi
  if [[ -d "$OMP_AGENT_RESOLVED" ]]; then OMP_AGENT_RESOLVED="$(cd -P -- "$OMP_AGENT_RESOLVED" && pwd)"; fi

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

  echo "🧹 Cleaning up pi-hud extension symlinks..."
  KNOWN_CHECKOUT=""
  if [[ -n "$CLI_BIN" ]]; then
    KNOWN_CHECKOUT="$(cd -P -- "${CLI_BIN%/bin/pi-hud.mjs}" && pwd)"
  fi
  LINKS_TO_REMOVE=()
  if [[ "$REMOVE_PI" -eq 1 && ( "$PI_AGENT_DIR" != "$OMP_AGENT_RESOLVED" || "$REMOVE_OMP" -eq 1 ) ]]; then
    LINKS_TO_REMOVE+=("$PI_AGENT_DIR/extensions/pi-hud")
  fi
  if [[ "$REMOVE_OMP" -eq 1 && ( "$PI_AGENT_DIR" != "$OMP_AGENT_RESOLVED" || "$REMOVE_PI" -eq 1 ) ]]; then
    LINKS_TO_REMOVE+=("$OMP_AGENT_RESOLVED/extensions/pi-hud")
  fi

  for link in "${LINKS_TO_REMOVE[@]}"; do
    if [[ -L "$link" && -f "$link/bin/pi-hud.mjs" && -f "$link/package.json" ]]; then
      checkout="$(cd -P -- "$link" && pwd)"
      if [[ "$checkout" != "$KNOWN_CHECKOUT" ]]; then continue; fi
      for skill in hud hud-config; do
        skill_link="${link%/extensions/pi-hud}/skills/pi-$skill"
        if [[ -L "$skill_link" && -f "$skill_link/SKILL.md" && "$(cd -P -- "$skill_link" && pwd)" == "$checkout/skills/$skill" ]]; then
          rm -f -- "$skill_link"
        fi
      done
      rm -f -- "$link"
    fi
  done

  if [[ "$PURGE" -eq 1 ]]; then
    echo "Node.js >= 22.18.0 and the pi-hud CLI are required to verify and purge configuration, cache, and checkout files." >&2
  fi
  echo "✅ pi-hud extension symlinks removed."
fi
