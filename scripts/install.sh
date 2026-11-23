#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${PI_HUB_REPO_URL:-https://github.com/yuwenlong/pi-hub.git}"
INSTALL_DIR="${PI_HUB_INSTALL_DIR:-$HOME/.pi-hub}"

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

# Detect if running directly from a local pi-hub repository clone
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

LOCAL_ROOT=""
if [[ -n "$SCRIPT_DIR" ]]; then
  CANDIDATE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
  if [[ -f "$CANDIDATE_ROOT/package.json" && -f "$CANDIDATE_ROOT/bin/pi-hub.mjs" ]]; then
    LOCAL_ROOT="$CANDIDATE_ROOT"
  fi
fi

if [[ -n "$LOCAL_ROOT" ]]; then
  echo "📦 Using local pi-hub repository at: $LOCAL_ROOT"
  if [[ $# -gt 0 ]]; then
    exec node "$LOCAL_ROOT/bin/pi-hub.mjs" install "$@"
  else
    exec node "$LOCAL_ROOT/bin/pi-hub.mjs" install
  fi
fi

if ! command -v git >/dev/null 2>&1; then
  echo "❌ Error: git is required for remote installation." >&2
  exit 1
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  echo "🔄 Updating existing pi-hub installation at $INSTALL_DIR..."
  if [[ "$FORCE_REPLACE" -ne 1 && -n "$(git -C "$INSTALL_DIR" status --porcelain)" ]]; then
    echo "❌ Error: Local modifications detected in $INSTALL_DIR. Commit/stash them or re-run with --force to discard." >&2
    exit 1
  fi
  if ! (git -C "$INSTALL_DIR" fetch --depth 1 origin main && git -C "$INSTALL_DIR" reset --hard origin/main); then
    echo "❌ Error: Failed to update pi-hub repository from origin/main." >&2
    exit 1
  fi
elif [[ -e "$INSTALL_DIR" || -L "$INSTALL_DIR" ]]; then
  IS_PI_HUB_DIR=0
  if [[ -f "$INSTALL_DIR/package.json" ]]; then
    if node -e '
      const fs = require("node:fs");
      const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.exit(pkg && pkg.name === "pi-hub" ? 0 : 1);
    ' "$INSTALL_DIR/package.json" >/dev/null 2>&1; then
      IS_PI_HUB_DIR=1
    fi
  fi

  if [[ "$IS_PI_HUB_DIR" -eq 1 || "$FORCE_REPLACE" -eq 1 ]]; then
    echo "♻️  Replacing existing non-git pi-hub directory at $INSTALL_DIR..."
    if [[ -L "$INSTALL_DIR" ]]; then
      rm -f "$INSTALL_DIR"
    else
      rm -rf "$INSTALL_DIR"
    fi
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
  else
    echo "❌ Error: $INSTALL_DIR already exists and is not a pi-hub git repository." >&2
    echo "   Please back up and remove it, set PI_HUB_INSTALL_DIR to another path, or re-run with --force." >&2
    exit 1
  fi
else
  echo "⬇️  Cloning pi-hub to $INSTALL_DIR..."
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

if [[ $# -gt 0 ]]; then
  exec node "$INSTALL_DIR/bin/pi-hub.mjs" install "$@"
else
  exec node "$INSTALL_DIR/bin/pi-hub.mjs" install
fi
