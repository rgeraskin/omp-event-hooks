import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readContextFile, readSmallFile, withTimeout } from "../src/files.ts";

function scratch(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "event-hooks-files-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("reads a regular file", async t => {
	const file = join(scratch(t), "style.md");
	writeFileSync(file, "Write Insight blocks.\n");
	const where = () => "/real/style.md";
	assert.deepEqual(await readContextFile(file, {}, where), { text: "Write Insight blocks.\n", path: "/real/style.md" });
	// no path where the system cannot name the open file
	assert.deepEqual(await readContextFile(file, {}, () => undefined), { text: "Write Insight blocks.\n" });
});

test("refuses a FIFO, a directory and a device without waiting", async t => {
	const dir = scratch(t);
	const fifo = join(dir, "pipe.md");
	execFileSync("mkfifo", [fifo]);
	mkdirSync(join(dir, "sub"));
	const started = Date.now();
	await assert.rejects(readContextFile(fifo), /is not a regular file/);
	await assert.rejects(readContextFile(join(dir, "sub")), /is not a regular file/);
	await assert.rejects(readContextFile("/dev/zero"), /is not a regular file/);
	assert.ok(Date.now() - started < 2000, "nothing blocked");
});

test("refuses a file over the size limit before reading it", async t => {
	const file = join(scratch(t), "big.md");
	writeFileSync(file, "x".repeat(2001));
	await assert.rejects(readContextFile(file, { maxBytes: 2000 }), /has 2001 bytes, more than 2000/);
	assert.equal((await readContextFile(file, { maxBytes: 2001 }))?.text.length, 2001);
});

test("gives up a read that takes too long", async () => {
	await assert.rejects(withTimeout(new Promise(() => undefined), 5, "reading /slow.md"), /reading \/slow\.md took more than 5 ms/);
	assert.equal(await withTimeout(Promise.resolve("fast"), 1000, "reading /fast.md"), "fast");
});

test("reads a small regular file and nothing else", t => {
	const dir = scratch(t);
	writeFileSync(join(dir, ".env"), "A=1\n");
	execFileSync("mkfifo", [join(dir, "pipe")]);
	writeFileSync(join(dir, "big"), "x".repeat(11));
	assert.equal(readSmallFile(join(dir, ".env")), "A=1\n");
	assert.equal(readSmallFile(join(dir, "pipe")), undefined);
	assert.equal(readSmallFile(join(dir, "big"), 10), undefined);
	assert.equal(readSmallFile(join(dir, "missing")), undefined);
	assert.equal(readSmallFile(dir), undefined);
});

test("asks whether the opened file may be read before it reads a byte of it", async t => {
	const file = join(scratch(t), "flip.md");
	writeFileSync(file, "BEFORE");
	const asked: (string | undefined)[] = [];
	// refused: nothing is read, and the answer says which file was opened
	assert.equal(await readContextFile(file, {}, () => "/opened/flip.md", path => (asked.push(path), false)), undefined);
	assert.deepEqual(asked, ["/opened/flip.md"]);
	// allowed: the bytes are read after the answer, from the same descriptor
	const text = await readContextFile(file, {}, () => "/opened/flip.md", () => {
		writeFileSync(file, "AFTER");
		return true;
	});
	assert.deepEqual(text, { text: "AFTER", path: "/opened/flip.md" });
});
