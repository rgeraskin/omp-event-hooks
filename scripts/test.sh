#!/usr/bin/env bash
# Runs the unit tests from a scratch directory, so that nothing a test writes with a relative path lands in the
# repository, and fails when the repository differs afterwards: the root listing, and every tracked file and every
# untracked file git does not ignore, by content, symlink target or kind. A file it cannot read fails the run, since
# it cannot tell whether that file changed. Ignored files (node_modules) are not compared. A file someone else edits
# while the tests run shows up as well, so run the tests while nobody else writes to the tree.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
inventory=$(mktemp -d)
trap 'rm -rf "$scratch" "$inventory"' EXIT
snapshot() {
	cd "$root" || return 1
	ls -A || return 1
	# the inventory is made and checked on its own: a failure must not pass for an empty list
	git ls-files -z --cached --others --exclude-standard >"$inventory/files" || { echo "cannot list the repository's files" >&2; return 1; }
	sort -zu "$inventory/files" >"$inventory/sorted" || return 1
	local file hash target
	while IFS= read -r -d '' file; do
		if [ -L "$file" ]; then
			target=$(readlink -- "$file") || { echo "cannot read the link $file" >&2; return 1; }
			printf 'link\t%s\t%s\n' "$target" "$file"
		elif [ -f "$file" ]; then
			hash=$(git hash-object --no-filters -- "$file") || { echo "cannot read $file" >&2; return 1; }
			printf 'file\t%s\t%s\n' "$hash" "$file"
		elif [ -e "$file" ]; then
			printf 'other\t%s\n' "$file"
		else
			printf 'missing\t%s\n' "$file"
		fi
	done <"$inventory/sorted"
}
before=$(snapshot) || exit 1

(cd "$scratch" && node --test "$root"/test/*.test.ts)

after=$(snapshot) || exit 1
if [ "$before" != "$after" ]; then
	echo "the tests changed the repository:" >&2
	diff <(echo "$before") <(echo "$after") >&2 || true
	exit 1
fi
