import assert from "node:assert/strict";
import { test } from "node:test";
import { parseHooks } from "../src/config.ts";
import { failureWarning, ignoredWarning, invalidWarning, projectInvalidWarning, statusText, untrustedWarning } from "../src/report.ts";

test("one warning per kind of problem", () => {
	assert.equal(
		invalidWarning([{ id: "bad", reason: "no event", layer: "project" }]),
		"omp-event-hooks: skipped invalid entries of eventHooks: the project's bad (no event). Your own entries run as you wrote them.",
	);
	assert.equal(invalidWarning([{ id: "mine", reason: "no event", layer: "global" }]), "omp-event-hooks: skipped invalid entries of eventHooks: mine (no event).");
	assert.equal(untrustedWarning(["a", "b"], [".omp/settings.json"]), "omp-event-hooks: did not run a and b from the project's eventHooks, not trusted yet. Check .omp/settings.json, then run /event-hooks trust.");
	assert.equal(untrustedWarning(["a"]), "omp-event-hooks: did not run a from the project's eventHooks, not trusted yet. Check the project's eventHooks, then run /event-hooks trust.");
	assert.equal(
		ignoredWarning(["guard"], [".omp/config.yml", ".omp/settings.json"]),
		"omp-event-hooks: ignored the project's changes to guard, not trusted yet, so it runs as your own config has it. Check .omp/config.yml and .omp/settings.json, then run /event-hooks trust.",
	);
	assert.equal(
		projectInvalidWarning([".omp/settings.json"]),
		"omp-event-hooks: the project's eventHooks in .omp/settings.json is not a mapping, so it was ignored and your own hooks run as you wrote them.",
	);
	assert.equal(
		failureWarning([
			{ id: "c", state: "failed", detail: "exited with 1" },
			{ id: "d", state: "ok" },
		]),
		"omp-event-hooks: c exited with 1.",
	);
	assert.equal(invalidWarning([]), undefined);
	assert.equal(untrustedWarning([]), undefined);
	assert.equal(ignoredWarning([]), undefined);
	assert.equal(failureWarning([{ id: "d", state: "ok" }]), undefined);
});

test("the status lists every hook with its layer, current trust, state and source", () => {
	const global = {
		style: { event: "context", file: "~/style.md" },
		off: { event: "stop", command: "x", enabled: false },
		mine: { event: "pre_tool_use", command: "./mine" },
		bad: { event: "notification", command: "x" },
	};
	const project = { guard: { event: "pre_tool_use", command: "./guard", matcher: "bash" }, now: { event: "context", command: "echo now" }, mine: { enabled: false } };
	const merged = { ...global, ...project, mine: { ...global.mine, enabled: false } };
	const { hooks, invalid, ignored } = parseHooks(merged, { global, project }, id => id === "now");
	const text = statusText({
		project: "/p",
		hooks,
		invalid,
		outcomes: new Map([
			["style", { id: "style", state: "ok", detail: "12 characters" }],
			// trusted since it last ran
			["now", { id: "now", state: "untrusted" }],
		]),
		contextChars: 12,
		held: new Set(["guard"]),
		ignored: ignored.map(entry => entry.id),
		projectFiles: [".omp/config.yml"],
	});
	assert.deepEqual(
		text.split("\n").map(line => line.split(/ {2,}/)),
		[
			["omp-event-hooks in /p"],
			["id", "event", "layer", "state", "source"],
			["guard", "pre_tool_use", "project", "untrusted", "command ./guard (matcher bash)"],
			["mine", "pre_tool_use", "global, project change untrusted", "not run yet", "command ./mine"],
			["now", "context", "project", "not run yet", "command echo now"],
			["off", "stop", "global", "disabled", "command x"],
			["style", "context", "global", "ok, 12 characters", "file ~/style.md"],
			["bad", "-", "global", "invalid: notification has no counterpart in omp: omp has no event for its notifications", "-"],
			["This session sends 12 characters of context with every request."],
			["Not trusted: guard and mine. Check .omp/config.yml, then run /event-hooks trust."],
		],
	);
	const widths = new Set(text.split("\n").slice(1, 7).map(line => line.lastIndexOf(line.split(/ {2,}/)[4] ?? "")));
	assert.equal(widths.size, 1, "the source column is aligned");
});

test("the status says what the next run does under the trust of now", () => {
	// a trusted project override switched the guard off and it ran so, then trust was taken back
	const global = { guard: { event: "pre_tool_use", command: "./guard" } };
	const { hooks, ignored } = parseHooks({ guard: { ...global.guard, enabled: false } }, { global, project: { guard: { enabled: false } } });
	const text = statusText({ project: "/p", hooks, invalid: [], outcomes: new Map([["guard", { id: "guard", state: "disabled" }]]), contextChars: 0, held: new Set(), ignored: ignored.map(entry => entry.id) });
	assert.deepEqual(text.split("\n")[2]?.split(/ {2,}/), ["guard", "pre_tool_use", "global, project change untrusted", "not run yet", "command ./guard"]);
});

test("the status says when there are no hooks, naming the user's config when it is known", () => {
	const empty = { project: "/p", hooks: [], invalid: [], outcomes: new Map(), contextChars: 0, held: new Set<string>(), ignored: [] };
	assert.match(statusText({ ...empty, userConfig: "/home/u/.omp/profiles/work/agent/config.yml" }), /No hooks\. Add them to eventHooks in \/home\/u\/\.omp\/profiles\/work\/agent\/config\.yml or/);
	assert.match(statusText(empty), /No hooks\. Add them to eventHooks in your omp config\.yml or/);
});
