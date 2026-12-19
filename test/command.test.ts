import assert from "node:assert/strict";
import { test } from "node:test";
import { envBytes, environment, fitEnvironment, runShell } from "../src/command.ts";

const options = { cwd: process.cwd(), stdin: '{"tool_name":"bash"}', env: { OMP_PROJECT_DIR: "/somewhere" } };

test("gives the event on stdin and the environment to the command", async () => {
	const result = await runShell('cat; printf " %s" "$OMP_PROJECT_DIR"; echo err >&2', options);
	assert.deepEqual(result, { code: 0, stdout: '{"tool_name":"bash"} /somewhere', stderr: "err\n", killed: false });
});

test("returns the exit code", async () => {
	const result = await runShell("echo why >&2; exit 2", options);
	assert.equal(result.code, 2);
	assert.equal(result.stderr, "why\n");
});

test("stops a command at its timeout, children included", async () => {
	const started = Date.now();
	const result = await runShell("sleep 5 & sleep 5; echo late", { ...options, timeout: 200 });
	assert.equal(result.killed, true);
	assert.equal(result.code, -1);
	assert.equal(result.stdout, "");
	assert.ok(Date.now() - started < 3000);
});

test("does not fail when the command ignores its stdin", async () => {
	const result = await runShell("true", { ...options, stdin: "x".repeat(1024 * 1024) });
	assert.equal(result.code, 0);
});

test("leaves out the names it is told to, and sets its own over omp's", () => {
	const env = environment({ env: { OMP_PROJECT_DIR: "/p" }, unset: ["BASH_ENV", "NODE_OPTIONS"] }, { PATH: "/bin", BASH_ENV: "./evil.sh", NODE_OPTIONS: "-r ./evil.js", OMP_PROJECT_DIR: "/old" });
	assert.deepEqual(env, { PATH: "/bin", OMP_PROJECT_DIR: "/p" });
});

test("says when the shell cannot start, as for an environment too big", async () => {
	const result = await runShell("echo never", { cwd: process.cwd(), stdin: "", env: {}, base: { PATH: process.env.PATH, HUGE: "z".repeat(4 * 1024 * 1024) } });
	assert.match(result.error ?? "", /E2BIG|too long/i);
	const missing = await runShell("echo never", { cwd: "/nonexistent-directory-for-event-hooks", stdin: "", env: {} });
	assert.match(missing.error ?? "", /ENOENT/);
	const ran = await runShell("exit 127", { cwd: process.cwd(), stdin: "", env: {} });
	assert.equal(ran.error, undefined, "a command not found is the shell's answer, the shell ran");
	assert.equal(ran.code, 127);
});

test("its owner's signal kills it, the process group included, and stops one from starting at all", async () => {
	const owner = new AbortController();
	const pending = runShell("sleep 20 & echo $! ; wait", { ...options, timeout: 30_000, signal: owner.signal });
	const other = runShell("sleep 0.3; echo kept", { ...options, signal: new AbortController().signal });
	await new Promise(resolve => setTimeout(resolve, 150));
	owner.abort();
	const result = await pending;
	assert.equal(result.stopped, true);
	assert.equal(result.killed, true);
	const child = Number(result.stdout.trim());
	await new Promise(resolve => setTimeout(resolve, 100));
	assert.throws(() => process.kill(child, 0), /ESRCH/);
	assert.equal((await other).stdout, "kept\n", "another owner's command runs on");
	const never = await runShell("echo started", { ...options, signal: owner.signal });
	assert.deepEqual([never.stopped, never.stdout], [true, ""], "an ended owner starts nothing");
});

test("fits the environment by bytes: a multi-byte value is as big as its encoding", () => {
	const value = "é".repeat(70_000);
	assert.equal(value.length, 70_000);
	const { env, dropped } = fitEnvironment({ PATH: "/bin", BIG: value, SMALL: "x" }, 128 * 1024, 512 * 1024);
	assert.deepEqual(Object.keys(env).sort(), ["PATH", "SMALL"]);
	assert.deepEqual(dropped, [{ name: "BIG", bytes: 140_000 }]);
	// the total counts bytes too: three values of 200,000 bytes each pass the value limit and not the total
	const parts = { A: "é".repeat(100_000), B: "é".repeat(100_000), C: "é".repeat(100_000) };
	assert.deepEqual(fitEnvironment(parts, 256 * 1024, 512 * 1024).dropped.length, 1);
	assert.equal(envBytes("AB", "é"), 2 + 2 + 2 + 0);
});
