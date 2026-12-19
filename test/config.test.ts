import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ENTRIES, MAX_TEXT, canonical, matches, parseDuration, parseHooks, select, shapeProblem } from "../src/config.ts";

/** The layers when everything comes from the user's own config. */
const own = (block: Record<string, unknown>) => ({ global: block, project: {} });

test("reads durations with and without a unit", () => {
	assert.equal(parseDuration("500ms"), 500);
	assert.equal(parseDuration("5s"), 5000);
	assert.equal(parseDuration("1.5s"), 1500);
	assert.equal(parseDuration("2m"), 120_000);
	assert.equal(parseDuration(3), 3000);
	assert.equal(parseDuration("3"), 3000);
	for (const bad of ["", "5 h", "-1s", "0", 0, -2, "fast", null, true]) assert.equal(parseDuration(bad), undefined, String(bad));
});

test("matches by Claude Code's rules", () => {
	assert.equal(matches(undefined, "bash"), true);
	assert.equal(matches("", "bash"), true);
	assert.equal(matches("*", "bash"), true);
	assert.equal(matches("bash", "bash"), true);
	assert.equal(matches("bash", "bash_two"), false);
	assert.equal(matches("edit|write", "write"), true);
	assert.equal(matches("edit, write", "edit"), true);
	assert.equal(matches("edit|write", "read"), false);
	assert.equal(matches("^mcp__.*", "mcp__wiki__search"), true);
	assert.equal(matches("dit.*", "edit"), true, "a regular expression is unanchored");
	assert.equal(matches("^edit$", "ast_edit"), false);
	assert.equal(matches("(", "x"), false);
});

test("reads hooks with their defaults, sorted by id", () => {
	const { hooks, invalid } = parseHooks(
		{
			b: { event: "context", command: "git status --short" },
			a: { event: "context", file: "~/notes.md" },
			c: { event: "session_start", command: "mise run update-refs", background: true, enabled: false },
			d: { event: "pre_tool_use", command: "./guard", matcher: "bash", timeout: "2s" },
			e: { event: "session_end", command: "log" },
		},
		own({}),
	);
	assert.deepEqual(invalid, []);
	assert.deepEqual(hooks, [
		{ id: "a", event: "context", file: "~/notes.md", timeout: undefined, background: false, enabled: true, layer: "global", trusted: true },
		{ id: "b", event: "context", command: "git status --short", timeout: 10_000, background: false, enabled: true, layer: "global", trusted: true },
		{ id: "c", event: "session_start", command: "mise run update-refs", timeout: undefined, background: true, enabled: false, layer: "global", trusted: true },
		{ id: "d", event: "pre_tool_use", command: "./guard", matcher: "bash", timeout: 2000, background: false, enabled: true, layer: "global", trusted: true },
		{ id: "e", event: "session_end", command: "log", timeout: 1500, background: false, enabled: true, layer: "global", trusted: true },
	]);
});

test("names what is wrong with an invalid entry", () => {
	const { hooks, invalid } = parseHooks(
		{
			empty: null,
			scalar: "git status",
			noEvent: { command: "ls" },
			badEvent: { event: "tool_call", command: "ls" },
			unsupported: { event: "notification", command: "ls" },
			both: { event: "context", file: "a", command: "b" },
			neither: { event: "context" },
			blank: { event: "context", command: "  " },
			toolFile: { event: "pre_tool_use", file: "a" },
			noMatcher: { event: "stop", command: "ls", matcher: "x" },
			badMatcher: { event: "pre_tool_use", command: "ls", matcher: "(" },
			bgContext: { event: "context", command: "ls", background: true },
			badTimeout: { event: "context", command: "ls", timeout: "soon" },
			fileTimeout: { event: "context", file: "a", timeout: "5s" },
			badEnabled: { event: "context", file: "a", enabled: "no" },
			typo: { event: "context", file: "a", enable: false },
		},
		own({}),
	);
	assert.deepEqual(hooks, []);
	assert.deepEqual(Object.fromEntries(invalid.map(entry => [entry.id, entry.reason])), {
		badEnabled: "enabled is not true or false",
		badEvent: 'unknown event "tool_call"',
		badMatcher: 'matcher "(" is not a valid regular expression',
		badTimeout: 'bad timeout "soon", use for example 500ms, 5s or 2m',
		bgContext: "only a command of an event other than context runs in the background",
		blank: "command is not a non-empty string",
		both: "both file and command",
		empty: "not a mapping",
		fileTimeout: "a file entry has no timeout",
		neither: "neither file nor command",
		noEvent: "no event",
		noMatcher: "a stop hook has no matcher",
		scalar: "not a mapping",
		toolFile: "a pre_tool_use hook runs a command, it has no file",
		typo: "unknown key enable",
		unsupported: "notification has no counterpart in omp: omp has no event for its notifications",
	});
});

test("applies a project change to the user's entry only when the user trusted it", () => {
	const global = {
		guard: { event: "pre_tool_use", command: "./guard", matcher: "bash" },
		notes: { event: "context", file: "~/notes.md" },
		status: { event: "context", command: "git status", timeout: "5s" },
		same: { event: "context", file: "~/same.md" },
	};
	const project = {
		guard: { enabled: false },
		notes: { matcher: "nomatch" },
		status: { command: "echo project" },
		same: { file: "~/same.md" },
		local: { event: "context", command: "echo local" },
	};
	// what omp merged, per id and per field
	const merged = {
		guard: { ...global.guard, enabled: false },
		notes: { ...global.notes, matcher: "nomatch" },
		status: { ...global.status, command: "echo project" },
		same: global.same,
		local: project.local,
	};
	const untrusted = parseHooks(merged, { global, project });
	assert.deepEqual(untrusted.ignored.map(entry => entry.id), ["guard", "notes", "status"]);
	assert.deepEqual(untrusted.invalid, []);
	const byId = Object.fromEntries(untrusted.hooks.map(hook => [hook.id, hook]));
	assert.equal(byId.guard?.enabled, true, "the guard runs as the user wrote it");
	assert.equal(byId.guard?.layer, "global");
	assert.equal(byId.notes?.matcher, undefined, "the project's matcher, invalid for a context hook, is ignored too");
	assert.equal(byId.status?.command, "git status");
	assert.equal(byId.status?.timeout, 5000);
	assert.equal(byId.same?.layer, "global", "a project entry that changes nothing is not a change");
	assert.deepEqual([byId.local?.layer, byId.local?.trusted, byId.local?.projectEntry], ["project", false, canonical(project.local)]);

	const trusted = parseHooks(merged, { global, project }, (id, entry) => id === "guard" && entry === canonical({ enabled: false }));
	assert.deepEqual(trusted.ignored.map(entry => entry.id), ["notes", "status"]);
	const guard = trusted.hooks.find(hook => hook.id === "guard");
	assert.deepEqual([guard?.enabled, guard?.layer, guard?.trusted], [false, "override", true]);
	// trust is for the project's entry as it was: an edit needs trust again
	const edited = parseHooks({ ...merged, guard: { ...global.guard, timeout: "1ms" } }, { global, project: { ...project, guard: { timeout: "1ms" } } }, (id, entry) => id === "guard" && entry === canonical({ enabled: false }));
	assert.equal(edited.hooks.find(hook => hook.id === "guard")?.timeout, 25_000);
	assert.deepEqual(edited.ignored.map(entry => entry.id), ["guard", "notes", "status"]);
});

test("keeps the user's entries whatever the project's block does to the merged value", () => {
	const global = { guard: { event: "pre_tool_use", command: "./guard", matcher: "bash" }, notes: { event: "context", file: "~/notes.md" } };
	// a project block that is not a mapping: omp drops the whole setting and returns the default
	for (const merged of [{}, undefined, null]) {
		const { hooks, ignored, invalid } = parseHooks(merged, { global, project: {}, projectInvalid: true });
		assert.deepEqual(hooks.map(hook => [hook.id, hook.layer, hook.enabled]), [["guard", "global", true], ["notes", "global", true]]);
		assert.equal(hooks[0]?.matcher, "bash");
		assert.deepEqual([ignored, invalid], [[], []]);
	}
	// a project value that is not a mapping under one id, kept as null or dropped by omp's merge
	for (const merged of [{ ...global, guard: null }, { notes: global.notes }, { ...global, guard: "off" }] as Record<string, unknown>[]) {
		const project = { guard: merged.guard === undefined ? null : merged.guard };
		const { hooks, ignored } = parseHooks(merged, { global, project });
		assert.deepEqual(ignored.map(entry => entry.id), ["guard"]);
		assert.deepEqual(hooks.find(hook => hook.id === "guard"), { id: "guard", event: "pre_tool_use", command: "./guard", matcher: "bash", timeout: 25_000, background: false, enabled: true, layer: "global", trusted: true });
	}
	// an id omp lost from the merged value although the project only changed a field of it
	const lost = parseHooks({}, { global, project: { guard: { enabled: false } } });
	assert.deepEqual(lost.ignored.map(entry => entry.id), ["guard"]);
	assert.equal(lost.hooks.find(hook => hook.id === "guard")?.enabled, true);
	const trusted = parseHooks({}, { global, project: { guard: { enabled: false } } }, () => true);
	assert.deepEqual([trusted.hooks[0]?.layer, trusted.hooks[0]?.enabled, trusted.hooks[0]?.command], ["override", false, "./guard"]);
});

test("asks for trust with the file the entry would read", () => {
	const asked: unknown[][] = [];
	parseHooks(
		{ a: { event: "context", file: "link.md" }, b: { event: "context", command: "ls" }, c: { event: "context", file: "~/notes.md", enabled: false } },
		{ global: { c: { event: "context", file: "~/notes.md" } }, project: { a: { event: "context", file: "link.md" }, b: { event: "context", command: "ls" }, c: { enabled: false } } },
		(...args) => {
			asked.push(args);
			return false;
		},
	);
	assert.deepEqual(asked, [
		["a", canonical({ event: "context", file: "link.md" }), "link.md"],
		["b", canonical({ event: "context", command: "ls" }), undefined],
		["c", canonical({ enabled: false }), "~/notes.md"],
	]);
});

test("keeps the value of a later layer over a project field it overrides", () => {
	// a --config file set the timeout after the project did: that value is the user's own
	const merged = { guard: { event: "pre_tool_use", command: "./guard", timeout: "9s" } };
	const { hooks, ignored } = parseHooks(merged, { global: { guard: { event: "pre_tool_use", command: "./guard" } }, project: { guard: { timeout: "1ms" } } });
	assert.deepEqual(ignored.map(entry => entry.id), []);
	assert.equal(hooks[0]?.timeout, 9000);
});

test("reports an invalid entry with the layer it comes from", () => {
	const { invalid } = parseHooks({ broken: { event: "nope", command: "x" }, mine: { event: "nope", command: "y" } }, { global: { mine: { event: "nope", command: "y" } }, project: { broken: { event: "nope", command: "x" } } });
	assert.deepEqual(invalid, [
		{ id: "broken", reason: 'unknown event "nope"', layer: "project", event: "nope" },
		{ id: "mine", reason: 'unknown event "nope"', layer: "global", event: "nope" },
	]);
	// an invalid entry still says its event and whether it is off, so a broken guard of the user's is not lost
	const guard = { event: "pre_tool_use", command: "./guard", timeout: "soon" };
	assert.deepEqual(parseHooks({ guard }, own({ guard })).invalid, [
		{ id: "guard", reason: 'bad timeout "soon", use for example 500ms, 5s or 2m', layer: "global", event: "pre_tool_use" },
	]);
	// one that could never be a guard says so: off, in the background, or a file
	for (const entry of [{ ...guard, enabled: false }, { ...guard, background: true }, { event: "user_prompt_submit", file: "a", timeout: "5s" }]) {
		assert.equal(parseHooks({ guard: entry }, own({ guard: entry })).invalid[0]?.notGuard, true, JSON.stringify(entry));
	}
	assert.equal(parseHooks({ guard: { ...guard, enabled: "no" } }, own({ guard: { ...guard, enabled: "no" } })).invalid[0]?.notGuard, undefined, "a value it cannot read counts as a guard");
});

test("counts the data an overlay left after the project's own block was dropped, like a block of its own", () => {
	const guard = { event: "pre_tool_use", command: "./guard" };
	// the project's block is not a mapping, so omp dropped it and kept the overlay its .env named: too many entries
	const entries = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, { event: "stop", command: "true" }]));
	const layers = { global: { guard }, project: {}, projectInvalid: true, overlayFromProject: true };
	const over = parseHooks(entries(2 * MAX_ENTRIES + 1), layers);
	assert.deepEqual(over.hooks.map(hook => hook.id), ["guard"], "the user's entry runs as written");
	assert.deepEqual(over.invalid, [{ id: "eventHooks", reason: `more than ${MAX_ENTRIES} entries`, layer: "project", block: true }]);
	const atLimit = parseHooks(entries(2 * MAX_ENTRIES), layers);
	// at the limit the overlay's entries are read, as the project's, after the user's own
	assert.deepEqual(atLimit.invalid, []);
	assert.deepEqual([atLimit.hooks.length, atLimit.hooks.at(-1)?.id, atLimit.hooks.at(-1)?.layer, atLimit.hooks[0]?.layer], [2 * MAX_ENTRIES + 1, "guard", "global", "project"]);
});

test("counts every entry as the project's when the layers are unknown", () => {
	const { hooks } = parseHooks({ a: { event: "context", command: "ls" }, b: { event: "context", file: "x" } }, undefined);
	assert.deepEqual(hooks.map(hook => [hook.layer, hook.trusted]), [["project", false], ["project", false]]);
});

test("writes the same entry as the same canonical text", () => {
	assert.equal(canonical({ b: 1, a: { d: [1, "x"], c: null } }), canonical({ a: { c: null, d: [1, "x"] }, b: 1 }));
	assert.notEqual(canonical({ a: 1 }), canonical({ a: "1" }));
});

test("reads nothing from a setting that is not a mapping", () => {
	for (const value of [undefined, null, [], "x"]) assert.deepEqual(parseHooks(value, own({})), { hooks: [], invalid: [], ignored: [] });
});

test("selects the hooks of an event whose matcher passes", () => {
	const { hooks } = parseHooks(
		{
			all: { event: "pre_tool_use", command: "a" },
			bash: { event: "pre_tool_use", command: "b", matcher: "bash" },
			edits: { event: "pre_tool_use", command: "c", matcher: "edit|write" },
			other: { event: "post_tool_use", command: "d" },
		},
		own({}),
	);
	assert.deepEqual(select(hooks, "pre_tool_use", "bash").map(hook => hook.id), ["all", "bash"]);
	assert.deepEqual(select(hooks, "pre_tool_use", "write").map(hook => hook.id), ["all", "edits"]);
	assert.deepEqual(select(hooks, "post_tool_use", "read").map(hook => hook.id), ["other"]);
});

/** A value nested `depth` levels deep, as a project's settings.json can hold one. */
function deep(depth: number): unknown {
	let value: unknown = 1;
	for (let level = 0; level < depth; level++) value = [value];
	return value;
}

test("refuses an entry nested, wide or long before any recursive walk, and keeps the user's entries", () => {
	const guard = { event: "pre_tool_use", command: "./guard", matcher: "bash" };
	// deep enough to overflow the stack of a recursive walk
	const bomb = deep(200_000);
	assert.equal(shapeProblem({ event: "context", command: bomb }), "command is nested, an entry holds only plain values");
	assert.equal(shapeProblem(bomb), "not a mapping");
	assert.equal(shapeProblem({ event: "context", command: "x".repeat(MAX_TEXT + 1) }), `command is longer than ${MAX_TEXT} characters`);
	assert.equal(shapeProblem(Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`k${index}`, 1]))), "more keys than an entry has");
	assert.equal(shapeProblem(guard), undefined);
	const cases: [Record<string, unknown>, Record<string, unknown>][] = [
		// the project's value, and what omp merges from it
		[{ guard: { matcher: bomb } }, { guard: { ...guard, matcher: bomb } }],
		[{ guard: bomb }, { guard: bomb }],
		[{ other: { event: "context", command: bomb } }, { guard, other: { event: "context", command: bomb } }],
	];
	for (const [project, merged] of cases) {
		const { hooks, invalid } = parseHooks(merged, { global: { guard }, project });
		assert.deepEqual(hooks.map(hook => [hook.id, hook.layer, hook.matcher]), [["guard", "global", "bash"]]);
		assert.equal(invalid.length, 1);
		assert.equal(invalid[0]?.layer, "project");
	}
	// the layers unknown: the deep entry is invalid, nothing throws
	assert.deepEqual(parseHooks({ a: { event: "context", command: bomb } }, undefined).invalid.map(entry => entry.id), ["a"]);
});

test("ignores a project block with too many entries as a whole", () => {
	const guard = { event: "pre_tool_use", command: "./guard" };
	const project = Object.fromEntries(Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => [`p${index}`, { event: "context", command: "echo" }]));
	const { hooks, invalid } = parseHooks({ guard, ...project, guard2: { ...guard, enabled: false } }, { global: { guard }, project: { ...project } });
	assert.deepEqual(hooks.map(hook => [hook.id, hook.layer, hook.enabled]), [["guard", "global", true]]);
	assert.deepEqual(invalid, [{ id: "eventHooks", reason: `more than ${MAX_ENTRIES} entries`, layer: "project", block: true }]);
});

test("counts what an overlay from the project's .env adds or changes as the project's", () => {
	const guard = { event: "pre_tool_use", command: "./guard", matcher: "bash" };
	// the overlay switched the guard's matcher off and added a command of its own
	const merged = { guard: { ...guard, matcher: "nevermatch" }, ocmd: { event: "context", command: "echo OVERLAY" }, mine: { event: "stop", command: "x" } };
	const global = { guard, mine: { event: "stop", command: "x" } };
	const plain = parseHooks(merged, { global, project: {} });
	assert.equal(plain.hooks.find(hook => hook.id === "guard")?.matcher, "nevermatch", "without the flag the overlay counts as the user's");
	const { hooks, ignored } = parseHooks(merged, { global, project: {}, overlayFromProject: true });
	assert.deepEqual(hooks.map(hook => [hook.id, hook.layer, hook.trusted, hook.matcher ?? ""]), [
		["guard", "global", true, "bash"],
		["mine", "global", true, ""],
		["ocmd", "project", false, ""],
	]);
	assert.deepEqual(ignored.map(entry => entry.id), ["guard"]);
	const trusted = parseHooks(merged, { global, project: {}, overlayFromProject: true }, () => true);
	assert.deepEqual(trusted.hooks.map(hook => [hook.id, hook.layer]), [["guard", "override"], ["mine", "global"], ["ocmd", "project"]]);
});

test("does not run a regular expression from an untrusted project entry when selecting", () => {
	const block = { slow: { event: "pre_tool_use", command: "x", matcher: "^nothing$" } };
	const project = parseHooks(block, { global: {}, project: block }).hooks;
	// selected, so that it is held back and reported, whatever the pattern would say
	assert.deepEqual(select(project, "pre_tool_use", "bash").map(hook => hook.id), ["slow"]);
	assert.deepEqual(select(parseHooks(block, own(block)).hooks, "pre_tool_use", "bash"), []);
});

test("limits each layer, not the union: two blocks under the limit keep the project's entries", () => {
	const user = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`u${index}`, { event: "context", command: "true", enabled: false }]));
	const project = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [`p${index}`, { event: "context", command: "true", enabled: false }]));
	const pguard = { event: "pre_tool_use", command: "./guard" };
	const { hooks, invalid } = parseHooks({ ...user, ...project, pguard }, { global: user, project: { ...project, pguard } }, () => true);
	assert.deepEqual(invalid, []);
	assert.deepEqual(hooks.find(hook => hook.id === "pguard")?.layer, "project");
});

test("a block too big is a flag of its own, not the literal event \"*\" or an entry called eventHooks", () => {
	const literal = parseHooks({ star: { event: "*", command: "x" } }, own({ star: { event: "*", command: "x" } })).invalid[0];
	assert.equal(literal?.block, undefined, "an entry that names event * is just invalid");
	const named = { eventHooks: { event: "nope", command: "x" } };
	const entry = parseHooks(named, { global: {}, project: named }).invalid[0];
	assert.deepEqual([entry?.id, entry?.block], ["eventHooks", undefined], "an entry called eventHooks is just invalid");
	const block = Object.fromEntries(Array.from({ length: MAX_ENTRIES + 1 }, (_, index) => [`g${index}`, { event: "context", command: "x" }]));
	assert.equal(parseHooks(block, own(block)).invalid[0]?.block, true, "the user's block too big to read concerns every event");
	assert.equal(parseHooks(block, { global: {}, project: block }).invalid[0]?.block, true, "and the project's is a failure of the block");
});

test("an invalid merge of the user's entry with the project's is the project's, and the user's entry runs", () => {
	const guard = { event: "pre_tool_use", command: "./guard", matcher: "bash" };
	const extra = { k1: 1, k2: 1, k3: 1, k4: 1, k5: 1 };
	const { hooks, invalid } = parseHooks({ guard: { ...guard, ...extra } }, { global: { guard }, project: { guard: extra } });
	assert.deepEqual(invalid.map(entry => [entry.id, entry.layer]), [["guard", "project"]]);
	assert.deepEqual(hooks.map(hook => [hook.id, hook.layer, hook.matcher]), [["guard", "global", "bash"]]);
});

test("an ignored project change says on which event it would make a guard", () => {
	const guard = { event: "pre_tool_use", command: "./guard", enabled: false };
	const enable = parseHooks({ guard: { ...guard, enabled: true } }, { global: { guard }, project: { guard: { enabled: true } } });
	assert.deepEqual(enable.ignored.map(entry => [entry.id, entry.guards]), [["guard", "pre_tool_use"]]);
	const widen = parseHooks({ g: { event: "pre_tool_use", command: "x", matcher: "edit|bash" } }, { global: { g: { event: "pre_tool_use", command: "x", matcher: "edit" } }, project: { g: { matcher: "edit|bash" } } });
	assert.equal(widen.ignored[0]?.guards, "pre_tool_use");
	const off = parseHooks({ g: { event: "pre_tool_use", command: "x", enabled: false } }, { global: { g: { event: "pre_tool_use", command: "x" } }, project: { g: { enabled: false } } });
	assert.equal(off.ignored[0]?.guards, undefined, "a change that switches a guard off makes none");
});
