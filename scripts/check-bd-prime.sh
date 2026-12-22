#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
backend=github:gastownhall/beads
base=${1:-HEAD}

# The project pins Beads as an exact version on a single line in [tools].
pin() {
	sed -nE 's/^[[:space:]]*"github:gastownhall\/beads"[[:space:]]*=[[:space:]]*"([0-9]+\.[0-9]+\.[0-9]+)"[[:space:]]*(#.*)?$/\1/p'
}

old=$(git show "$base:.mise.toml" | pin)
new=$(pin < .mise.toml)
if [[ ! $new =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
	echo 'Expected one exact Beads pin in .mise.toml' >&2
	exit 2
fi
if [[ -z $old ]]; then
	echo "No previous Beads pin in $base."
	exit 0
fi
if [[ $old == "$new" ]]; then
	echo "Beads pin unchanged ($new)."
	exit 0
fi

scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir -m 700 "$scratch/.beads"
# prime needs a workspace marker, not a database, when memories are omitted.
: > "$scratch/.beads/config.yaml"
for version in "$old" "$new"; do
	if ! MISE_NO_HOOKS=1 mise -C "$scratch" x "$backend@$version" -- \
		bd -C "$scratch" --readonly --sandbox prime --export --full --no-memories --stealth > "$scratch/$version"; then
		echo "Could not export the upstream workflow for bd $version" >&2
		exit 2
	fi
	if [[ ! -s $scratch/$version ]]; then
		echo "bd $version produced no upstream workflow" >&2
		exit 2
	fi
done
diff -u -L "bd $old" -L "bd $new" "$scratch/$old" "$scratch/$new"
