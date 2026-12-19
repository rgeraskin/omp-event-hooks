import assert from "node:assert/strict";
import { test } from "node:test";
import { failureOf, guarded } from "../src/guard.ts";

test("reports an error once per call and returns what the fallback decides", async () => {
	const reports: string[] = [];
	const report = (_ctx: unknown, text: string) => reports.push(text);
	const block = () => ({ block: true });
	assert.deepEqual(guarded("tool_call", () => { throw new Error("boom"); }, report, block)({}, {}), { block: true });
	assert.deepEqual(await guarded("tool_call", async () => { throw new RangeError("Maximum call stack size exceeded"); }, report, block)({}, {}), { block: true });
	assert.equal(await guarded("context", async () => { throw new Error("late"); }, report)({}, {}), undefined);
	assert.deepEqual(reports, [
		"omp-event-hooks failed internally in tool_call: boom.",
		"omp-event-hooks failed internally in tool_call: Maximum call stack size exceeded.",
		"omp-event-hooks failed internally in context: late.",
	]);
});

test("passes results through and keeps a synchronous handler synchronous", async () => {
	const report = () => undefined;
	assert.deepEqual(guarded("turn_start", () => ({ context: ["x"] }), report)({}, {}), { context: ["x"] });
	assert.equal(await guarded("tool_call", async () => "ok", report)({}, {}), "ok");
	// a fallback or a report that throws does not escape either
	const loud = () => {
		throw new Error("report");
	};
	assert.equal(guarded("x", () => { throw new Error("a"); }, loud, () => { throw new Error("b"); })({}, {}), undefined);
});

test("names every reason a guard did not run: the unknown cause and the guards that could not start", () => {
	const hook = { id: "g", event: "pre_tool_use", command: "x", background: false, enabled: true, layer: "global", trusted: true };
	const notRun = { hook, notRun: true as const, outcome: { detail: "could not be started: spawn E2BIG" } };
	assert.equal(failureOf("pre_tool_use", [notRun], { cause: "bad entry" }), "bad entry; g could not be started: spawn E2BIG");
});
