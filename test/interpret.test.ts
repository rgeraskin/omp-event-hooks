import assert from "node:assert/strict";
import { test } from "node:test";
import { interpret, jsonOutput } from "../src/interpret.ts";

const result = (code: number, stdout = "", stderr = "", killed = false) => ({ code, stdout, stderr, killed });

test("reads one JSON object and nothing else as JSON", () => {
	assert.deepEqual(jsonOutput(' {"a":1}\n'), { a: 1 });
	assert.equal(jsonOutput('{"a":1} trailing'), undefined);
	assert.equal(jsonOutput("[1]"), undefined);
	assert.equal(jsonOutput("plain"), undefined);
});

test("plain stdout is context only where Claude Code makes it context", () => {
	for (const event of ["context", "session_start", "user_prompt_submit", "subagent_start"] as const) {
		assert.deepEqual(interpret(event, result(0, "text\n"), 1000), { context: "text\n" }, event);
	}
	for (const event of ["pre_tool_use", "post_tool_use", "stop", "session_end"] as const) {
		assert.deepEqual(interpret(event, result(0, "text"), 1000), {}, event);
	}
	assert.deepEqual(interpret("pre_compact", result(0, "keep the API notes"), 1000), { instructions: "keep the API notes" });
});

test("exit code 2 blocks where the event can be blocked", () => {
	for (const event of ["pre_tool_use", "user_prompt_submit", "stop", "pre_compact"] as const) {
		assert.deepEqual(interpret(event, result(2, "", "no rm -rf\n"), 1000), { block: "no rm -rf" }, event);
	}
	assert.deepEqual(interpret("post_tool_use", result(2, "", "lint failed"), 1000), { context: "lint failed" });
	assert.deepEqual(interpret("post_tool_use_failure", result(2, "", ""), 1000), {});
	assert.deepEqual(interpret("session_start", result(2, "", "shown to the user"), 1000), { message: "shown to the user" });
	assert.match(interpret("permission_request", result(2, "", "x"), 1000).failure ?? "", /no answer to an approval/);
});

test("any other exit code and a timeout are failures that let the action go on", () => {
	assert.deepEqual(interpret("pre_tool_use", result(1, "", "boom\nmore"), 1000), { failure: "exited with 1: boom" });
	assert.deepEqual(interpret("pre_tool_use", result(-1, "", "", true), 5000), { failure: "timed out after 5s" });
	assert.deepEqual(interpret("pre_tool_use", result(-1, "", "", true), 500), { failure: "timed out after 500ms" });
	assert.deepEqual(interpret("stop_failure", result(2, "", "x"), 1000), {});
	assert.deepEqual(interpret("interrupt", result(1, "", "x"), 1000), {});
});

test("pre_tool_use takes a deny, a new input and context from JSON", () => {
	const json = JSON.stringify({
		hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: "not on main",
			additionalContext: "see CONTRIBUTING",
		},
	});
	assert.deepEqual(interpret("pre_tool_use", result(0, json), 1000), { block: "not on main", context: "see CONTRIBUTING" });
	const update = JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow", updatedInput: { command: "ls -la" } } });
	assert.deepEqual(interpret("pre_tool_use", result(0, update), 1000), { input: { command: "ls -la" } });
});

test("a block decision stops a prompt, a stop and a compaction, and talks to the model after a tool", () => {
	const block = JSON.stringify({ decision: "block", reason: "run the tests first" });
	assert.deepEqual(interpret("user_prompt_submit", result(0, block), 1000), { block: "run the tests first" });
	assert.deepEqual(interpret("stop", result(0, block), 1000), { block: "run the tests first" });
	assert.deepEqual(interpret("pre_compact", result(0, block), 1000), { block: "run the tests first" });
	assert.deepEqual(interpret("post_tool_use", result(0, block), 1000), { context: "run the tests first" });
	assert.deepEqual(interpret("session_end", result(0, block), 1000), {});
});

test("a stop hook with only additionalContext keeps the agent going", () => {
	const json = JSON.stringify({ hookSpecificOutput: { additionalContext: "also update the changelog" } });
	assert.deepEqual(interpret("stop", result(0, json), 1000), { block: "", context: "also update the changelog" });
});

test("permission_request answers through the decision object", () => {
	const allow = JSON.stringify({ hookSpecificOutput: { decision: { behavior: "allow" } } });
	const deny = JSON.stringify({ hookSpecificOutput: { decision: { behavior: "deny", message: "no" } } });
	assert.deepEqual(interpret("permission_request", result(0, allow), 1000), { permission: "allow" });
	assert.deepEqual(interpret("permission_request", result(0, deny), 1000), { permission: "deny", block: "no" });
});

test("systemMessage goes to the user on any event", () => {
	assert.deepEqual(interpret("post_compact", result(0, JSON.stringify({ systemMessage: "compacted" })), 1000), { message: "compacted" });
});
