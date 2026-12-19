#!/usr/bin/env bash
# Publishes the version in package.json to npm unless the registry already has it, so the tag of a version published
# by hand passes. Only npm's E404 means "not published yet": any other failure, a network error included, stops the
# release. Arguments go to `npm publish`, so `--dry-run` tries the whole path without publishing.
set -euo pipefail

name=$(node -p "require('./package.json').name")
version=$(node -p "require('./package.json').version")
errors=$(mktemp)
trap 'rm -f "$errors"' EXIT

if found=$(npm view "$name@$version" version 2>"$errors"); then
	if [ "$found" = "$version" ]; then
		echo "$name@$version is already on npm, skipping the publish."
		exit 0
	fi
	echo "npm view $name@$version printed '$found' instead of the version or a 404, not publishing." >&2
	exit 1
fi
if ! grep -q "code E404" "$errors"; then
	cat "$errors" >&2
	echo "npm view $name@$version failed with something other than a 404, not publishing." >&2
	exit 1
fi

echo "$name@$version is not on npm yet, publishing."
npm publish "$@"
