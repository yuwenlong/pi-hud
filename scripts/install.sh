#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${PI_HUD_REPO_URL:-${PI_HUB_REPO_URL:-https://github.com/yuwenlong/pi-hud.git}}"
INSTALL_DIR="${PI_HUD_INSTALL_DIR:-${PI_HUB_INSTALL_DIR:-$HOME/.pi-hud}}"

FORCE_REPLACE=0
if [[ $# -gt 0 ]]; then
  for arg in "$@"; do
    if [[ "$arg" == "--force" || "$arg" == "-f" ]]; then
      FORCE_REPLACE=1
    fi
  done
fi

if ! command -v node >/dev/null 2>&1; then
  echo "❌ Error: Node.js (>=22.18.0) is required but was not found in PATH." >&2
  exit 1
fi

NODE_VER="$(node -v 2>/dev/null || true)"
if ! node -e '
  const [maj, min] = process.versions.node.split(".").map(Number);
  process.exit(maj > 22 || (maj === 22 && min >= 18) ? 0 : 1);
' >/dev/null 2>&1; then
  echo "❌ Error: Node.js >= 22.18.0 is required (found ${NODE_VER:-unknown})." >&2
  exit 1
fi

# Detect if running directly from a local pi-hud repository clone
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

LOCAL_ROOT=""
if [[ -n "$SCRIPT_DIR" ]]; then
  CANDIDATE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  if [[ -f "$CANDIDATE_ROOT/package.json" && -f "$CANDIDATE_ROOT/bin/pi-hud.mjs" ]]; then
    LOCAL_ROOT="$CANDIDATE_ROOT"
  fi
fi

if [[ -n "$LOCAL_ROOT" ]]; then
  echo "📦 Using local pi-hud repository at: $LOCAL_ROOT"
  if [[ $# -gt 0 ]]; then
    exec node "$LOCAL_ROOT/bin/pi-hud.mjs" install "$@"
  else
    exec node "$LOCAL_ROOT/bin/pi-hud.mjs" install
  fi
fi

if ! command -v git >/dev/null 2>&1; then
  echo "❌ Error: git is required for remote installation." >&2
  exit 1
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  if ! node -e '
    const fs = require("node:fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.exit(["pi-hud", "pi-hub"].includes(pkg.name) && pkg.pi?.extensions?.includes("./index.ts") ? 0 : 1);
  ' "$INSTALL_DIR/package.json" >/dev/null 2>&1; then
    echo "❌ Error: $INSTALL_DIR is not a pi-hud checkout. Set PI_HUD_INSTALL_DIR to a different path." >&2
    exit 1
  fi
  echo "🔄 Updating existing pi-hud installation at $INSTALL_DIR..."
  DIRTY_STATUS="$(git -C "$INSTALL_DIR" status --porcelain)"
  if [[ "$FORCE_REPLACE" -ne 1 && -n "$DIRTY_STATUS" ]]; then
    echo "❌ Error: Local modifications detected in $INSTALL_DIR. Stash them or re-run with --force to discard." >&2
    exit 1
  fi
  LOCAL_HEAD="$(git -C "$INSTALL_DIR" rev-parse --verify HEAD)"
  if ! git -C "$INSTALL_DIR" merge-base --is-ancestor "$LOCAL_HEAD" refs/remotes/origin/main; then
    # A previous shallow fetch may have moved origin/main before reset ran.
    UPSTREAM_TIPS="$(git -C "$INSTALL_DIR" reflog show --format=%H refs/remotes/origin/main refs/remotes/origin/HEAD)"
    if [[ $'\n'"$UPSTREAM_TIPS"$'\n' != *$'\n'"$LOCAL_HEAD"$'\n'* ]]; then
      echo "❌ Error: Cannot confirm that origin/main contains all local commits in $INSTALL_DIR. Update this checkout manually." >&2
      exit 1
    fi
  fi
  if ! (git -C "$INSTALL_DIR" fetch --depth 1 origin main && git -C "$INSTALL_DIR" reset --hard origin/main); then
    echo "❌ Error: Failed to update pi-hud repository from origin/main." >&2
    exit 1
  fi
elif [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
  echo "❌ Error: $INSTALL_DIR already exists. Run the script from a pi-hud checkout or set PI_HUD_INSTALL_DIR to a different path." >&2
  exit 1
else
  echo "⬇️  Cloning pi-hud to $INSTALL_DIR..."
  # Keep local tag refs distinct from installer-owned refs.
  git clone --depth 1 --no-tags "$REPO_URL" "$INSTALL_DIR"
  printf 'pi-hud\n' > "$INSTALL_DIR/.git/pi-hud-managed"
fi

if [[ $# -gt 0 ]]; then
  exec node "$INSTALL_DIR/bin/pi-hud.mjs" install "$@"
else
  exec node "$INSTALL_DIR/bin/pi-hud.mjs" install
fi
