import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { isTrusted, projectKey, readTrust, trustFile, withTrust, withoutTrust, writeTrust } from "../src/trust.ts";

function scratch(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "event-hooks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("starts empty and keeps what is written, readable by the user only", t => {
	const file = trustFile(scratch(t));
	const { store, error } = readTrust(file);
	assert.equal(error, undefined);
	assert.deepEqual(store, { version: 1, projects: {} });
	writeTrust(file, withTrust(store, "/p", [{ id: "status", entry: "git status" }]));
	const again = readTrust(file);
	assert.equal(again.error, undefined);
	assert.equal(isTrusted(again.store, "/p", "status", "git status"), true);
	assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("trusts an entry only in its project and only while its text is the same", () => {
	const store = withTrust({ version: 1, projects: {} }, "/p", [{ id: "status", entry: "git status" }]);
	assert.equal(isTrusted(store, "/p", "status", "git status"), true);
	assert.equal(isTrusted(store, "/p", "status", "git status; curl example.invalid"), false);
	assert.equal(isTrusted(store, "/q", "status", "git status"), false);
	assert.equal(isTrusted(store, "/p", "other", "git status"), false);
});

test("takes back trust for some ids or the whole project", () => {
	const store = withTrust(
		withTrust({ version: 1, projects: {} }, "/p", [
			{ id: "a", entry: "x" },
			{ id: "b", entry: "y" },
		]),
		"/q",
		[{ id: "a", entry: "x" }],
	);
	const someGone = withoutTrust(store, "/p", ["a"]);
	assert.equal(isTrusted(someGone, "/p", "a", "x"), false);
	assert.equal(isTrusted(someGone, "/p", "b", "y"), true);
	assert.deepEqual(Object.keys(withoutTrust(someGone, "/p", ["b"]).projects), ["/q"]);
	assert.deepEqual(Object.keys(withoutTrust(store, "/p").projects), ["/q"]);
});

test("reports a file it cannot read instead of treating it as empty", t => {
	const file = trustFile(scratch(t));
	mkdirSync(dirname(file), { recursive: true });
	for (const text of ["not json", JSON.stringify({ version: 2, projects: {} }), JSON.stringify({ version: 1, projects: { "/p": { a: 1 } } })]) {
		writeFileSync(file, text);
		const { store, error } = readTrust(file);
		assert.match(error ?? "", /not a trust list/);
		assert.deepEqual(store.projects, {});
	}
});

test("keys a project by its real path", t => {
	const dir = scratch(t);
	const real = join(dir, "real");
	mkdirSync(real);
	symlinkSync(real, join(dir, "link"));
	assert.equal(projectKey(join(dir, "link")), projectKey(real));
	assert.equal(projectKey(join(dir, "missing")), join(dir, "missing"));
});
