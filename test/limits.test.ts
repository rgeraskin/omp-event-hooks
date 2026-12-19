import assert from "node:assert/strict";
import { test } from "node:test";
import { HANDLER_LIMIT_MS, SHUTDOWN_LIMIT_MS, cappedText, deadline, judgeToolCallLimit, limitOf, normalizeLimit, refusedText } from "../src/limits.ts";

test("reads omp's budget as omp does, and answers before it runs out", () => {
	assert.equal(normalizeLimit(undefined), HANDLER_LIMIT_MS);
	for (const bad of [0, -5, Number.NaN, "10", Infinity]) assert.equal(normalizeLimit(bad), HANDLER_LIMIT_MS);
	assert.equal(normalizeLimit(1), 1);
	assert.equal(deadline(30_000), 25_000);
	assert.equal(deadline(4000), 3334);
	assert.equal(deadline(1), 1);
	assert.ok(deadline(60_000) < 60_000);
});

test("tool_call has the configurable budget, session shutdown a short one, every other event 30 s", () => {
	assert.equal(limitOf("pre_tool_use", undefined, 7000), 7000);
	assert.equal(limitOf("user_prompt_submit", undefined, 7000), HANDLER_LIMIT_MS);
	assert.equal(limitOf("pre_compact", undefined, 7000), HANDLER_LIMIT_MS);
	assert.equal(limitOf("session_end", "other", 7000), SHUTDOWN_LIMIT_MS);
	assert.equal(limitOf("session_end", "clear", 7000), HANDLER_LIMIT_MS);
});

test("a project's low budget, or any budget too low for a hook, is a problem that names the setting and the file", () => {
	const project = judgeToolCallLimit(1, { from: "project", files: [".omp/config.yml"] });
	assert.match(project.problem ?? "", /^\.omp\/config\.yml sets extensionHandlers\.toolCallTimeoutMs to 1 ms, below omp's default of 30000 ms/);
	// omp blocks only a call whose handlers have not answered: a call no guard runs for is not blocked
	assert.doesNotMatch(project.problem ?? "", /every tool call/);
	assert.match(judgeToolCallLimit(10_000, { from: "project", files: [] }).problem ?? "", /the project's \.omp\/config\.yml or \.omp\/settings\.json sets/);
	assert.equal(judgeToolCallLimit(60_000, { from: "project", files: [".omp/config.yml"] }).problem, undefined, "a project that raises it is no harm");
	assert.match(judgeToolCallLimit(2000, { from: "user", file: "/h/config.yml" }).problem ?? "", /is 2000 ms in \/h\/config\.yml, too little for a hook/);
	assert.equal(judgeToolCallLimit(30_000, { from: "default" }).problem, undefined);
});

test("says why a project's budget refuses a guard, with the file, the setting and the way out", () => {
	assert.equal(
		refusedText(25_000, 2400, [".omp/config.yml"]),
		"refused by the project's budget: .omp/config.yml sets extensionHandlers.toolCallTimeoutMs to 2400 ms, which would cut it short at 2 s of its 25 s timeout, and a guard cut short lets the call through. Remove the setting, or give it a timeout of at most 2000 ms",
	);
});

test("says when a hook's timeout is cut", () => {
	assert.match(cappedText("g", "pre_tool_use", 60_000, 30_000), /^g has a timeout of 60 s, but omp blocks the tool call when a tool_call handler runs over 30 s .*stops it at 25 s/);
	assert.match(cappedText("g", "user_prompt_submit", 60_000, 30_000), /omp lets the action go on when a handler runs over 30 s/);
});
