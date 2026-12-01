#!/usr/bin/env bash

BOCAL_DEMO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BOCAL_DEMO_CLI="$BOCAL_DEMO_ROOT/packages/cli/dist/index.js"
BOCAL_DEMO_DATA_DIR="$BOCAL_DEMO_ROOT/.build/bocal-vhs-lifecycle-data"
BOCAL_DEMO_IMAGE_ID="bocal-unkernel-aarch64-v1"

mkdir -p "$BOCAL_DEMO_DATA_DIR/images"
if [[ ! -d "$BOCAL_DEMO_DATA_DIR/images/$BOCAL_DEMO_IMAGE_ID" ]]; then
  cp -a "$HOME/.local/share/bocal/images/$BOCAL_DEMO_IMAGE_ID" "$BOCAL_DEMO_DATA_DIR/images/"
fi

export BOCAL_DEMO_CLI BOCAL_DEMO_DATA_DIR
export PS1='\[\e[1;36m\]bocal\[\e[0m\] \[\e[1;38;5;214m\]❯\[\e[0m\] '

bocal() {
  if [[ "${1:-}" == "sandbox" && "${2:-}" == "create" ]]; then
    local output status
    output="$(node "$BOCAL_DEMO_CLI" --data-dir "$BOCAL_DEMO_DATA_DIR" "$@")"
    status=$?
    printf '%s\n' "$output"
    if [[ "$status" -ne 0 ]]; then
      return "$status"
    fi
    BOCAL_SANDBOX_ID="$(printf '%s' "$output" | node -e 'let text="";process.stdin.on("data",chunk=>text+=chunk);process.stdin.on("end",()=>{const id=text.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)?.[0];if(!id)process.exit(1);process.stdout.write(id);});')"
    export BOCAL_SANDBOX_ID
    return 0
  fi

  node "$BOCAL_DEMO_CLI" --data-dir "$BOCAL_DEMO_DATA_DIR" "$@"
}
