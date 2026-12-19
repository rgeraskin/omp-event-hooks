import assert from "node:assert/strict";
import { test } from "node:test";
import { contextMessage, insertContext } from "../src/context.ts";

test("joins the texts and adds nothing of its own", () => {
	assert.deepEqual(contextMessage(["first\n", "  ", "", "second line\n\n"], 7), {
		role: "user",
		content: [{ type: "text", text: "first\n\nsecond line" }],
		timestamp: 7,
	});
	assert.equal(contextMessage([], 1), undefined);
	assert.equal(contextMessage(["\n", " "], 1), undefined);
});

test("inserts the message after the leading summaries", () => {
	const message = contextMessage(["ctx"], 1);
	assert.ok(message);
	const roles = (list: { role: string }[]) => list.map(item => item.role);
	assert.deepEqual(roles(insertContext([{ role: "user" }, { role: "assistant" }], message)), ["user", "user", "assistant"]);
	assert.deepEqual(
		roles(insertContext([{ role: "compactionSummary" }, { role: "branchSummary" }, { role: "user" }], message)),
		["compactionSummary", "branchSummary", "user", "user"],
	);
	assert.deepEqual(roles(insertContext([], message)), ["user"]);
});

test("inserts a copy, so the held message never changes", () => {
	const message = contextMessage(["ctx"], 1);
	assert.ok(message);
	const original = [{ role: "user" }];
	const result = insertContext(original, message) as unknown as { content: { text: string }[] }[];
	assert.equal(original.length, 1);
	const inserted = result[0];
	assert.ok(inserted);
	(inserted.content[0] as { text: string }).text = "edited";
	assert.equal(message.content[0]?.text, "ctx");
	assert.equal(JSON.stringify(insertContext([], message)), JSON.stringify(insertContext([], message)));
});
