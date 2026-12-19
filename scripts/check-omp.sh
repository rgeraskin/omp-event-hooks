#!/usr/bin/env bash
# Loads the extension into the omp on PATH, without a model call, and fails unless it loaded, found omp's settings
# registry and the layers of the settings, and read a context hook. `/event-hooks status` runs as an RPC prompt: an
# extension command needs no model. omp runs with a whitelisted environment, so no PI_ or OMP_ variable of the
# caller (agent directory, config root, overlays, profile) points it at a configuration other than the fixture's.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/project/.omp" "$work/home/.omp/agent"
printf 'Sample context.\n' >"$work/context.md"
# no provider that reaches for cloud credentials of its own
printf 'disabledProviders: [bedrock-mantle, amazon-bedrock]\neventHooks:\n  sample:\n    event: context\n    file: %s\n' "$work/context.md" >"$work/home/.omp/agent/config.yml"
printf 'eventHooks:\n  local:\n    event: context\n    command: echo local\n' >"$work/project/.omp/config.yml"
cd "$work/project"

# the omp binary itself: a mise shim needs the caller's mise configuration, which the whitelist leaves out
bin=$(command -v omp) || { echo "no omp on PATH" >&2; exit 1; }
case "$bin" in */mise/shims/*) bin=$(mise which omp 2>/dev/null || echo "$(mise where oh-my-pi)/omp") ;; esac
[ -x "$bin" ] || { echo "cannot find the omp binary behind $(command -v omp)" >&2; exit 1; }
# CI=1 keeps omp away from the macOS keychain, whose system dialog would otherwise come up; HOME is the scratch one.
# omp starts only with a model credential. Neither command makes a model call, so a placeholder is enough.
run() {
	env -i CI=1 HOME="$work/home" XDG_CONFIG_HOME="$work/home/.config" PATH=/usr/bin:/bin:/usr/sbin:/sbin LANG=C.UTF-8 \
		ANTHROPIC_API_KEY=placeholder "$bin" "$@"
}
run --version
{
	printf '{"id":"1","type":"get_state"}\n'
	sleep 3
	printf '{"id":"2","type":"prompt","message":"/event-hooks status"}\n'
	sleep 3
} | run --mode rpc --no-ui -e "$root/src/index.ts" >"$work/out" 2>"$work/err" || {
	cat "$work/err"
	exit 1
}
cat "$work/err"
grep -q '"command":"get_state","success":true' "$work/out" || { echo "omp did not answer get_state" >&2; exit 1; }
if grep -q '"type":"extension_error"' "$work/out"; then
	grep '"type":"extension_error"' "$work/out" >&2
	exit 1
fi
if grep -q 'this omp version changed' "$work/err"; then
	echo "the extension misses a part of omp it relies on" >&2
	exit 1
fi
grep -Eq '^sample +context +global +ok, 15 characters' "$work/err" || { echo "the extension did not read the global context hook" >&2; exit 1; }
grep -Eq '^local +context +project +untrusted' "$work/err" || { echo "the extension did not hold back the untrusted project command" >&2; exit 1; }
echo "ok: the extension loads, reads its settings from both layers and holds back an untrusted project command"
