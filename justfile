# OLL-E command runner. Bare `just` lists recipes.
# Outside the dev shell: `nix develop -c just <recipe>`.

set shell := ["bash", "-euo", "pipefail", "-c"]

[private]
default:
    @just --list --unsorted

# Compile dist/olle (single binary via bun build --compile)
[group('dev')]
build:
    bun install --frozen-lockfile
    bun run build

[group('dev')]
typecheck:
    bun run typecheck

# Run the test suite; extra args pass through to `bun test`
[group('dev')]
test *args:
    bun test test --parallel {{ args }}

[group('dev')]
check: typecheck test

# Per-OS branching (launchd on macOS, systemd --user on Linux, incl. NixOS)
# lives in scripts/install.sh. Overrides: BIN_DIR (default ~/.local/bin),
# OLLE_HOME (default ~/.olle), OLLE_AUTOSTART=0 to skip the service.

# Build, install the binary, register + start the daemon service
[group('install')]
install:
    scripts/install.sh install

# Rebuild and swap the binary under the running daemon
[group('install')]
update:
    scripts/install.sh update

# Where things live and whether the daemon is up
[group('install')]
status:
    scripts/install.sh status

# Stop + remove service and binary; ~/.olle (database, secrets, memories) stays
[group('install')]
uninstall:
    scripts/install.sh uninstall

# Uninstall AND delete the data dir — database, secrets, memories, extensions
[group('install')]
[confirm("Delete ALL user data in ~/.olle (database, secrets, memories, extensions)?")]
purge:
    scripts/install.sh uninstall
    rm -rf "${OLLE_HOME:-$HOME/.olle}"
    @echo "removed ${OLLE_HOME:-$HOME/.olle}"

alias deep-uninstall := purge
