import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandOptions, CommandResult } from "../src/command.ts";
import { type Hook, parseHooks } from "../src/config.ts";
import { type Deps, MAX_CONTEXT_CHARS, combine, expandPath, heldBack, locate, runHooks, trustText } from "../src/run.ts";

/** Hooks of the user's own config, or with `project` as the project's block and `trusted` for its entries. */
function hooksOf(block: Record<string, unknown>, project?: Record<string, unknown>, trusted = false): Hook[] {
	const layers = project ? { global: Object.fromEntries(Object.entries(block).filter(([id]) => !(id in project))), project } : { global: block, project: {} };
	return parseHooks(block, layers, () => trusted).hooks;
}

function fakeDeps(
	answers: Record<string, Partial<CommandResult> | Error>,
	files: Record<string, string> = {},
	links: Record<string, string> = {},
	trusts: (id: string, text: string) => boolean = () => false,
) {
	const calls: { command: string; options: CommandOptions }[] = [];
	// the files opened, whether or not their bytes were then read
	const reads: string[] = [];
	const deps: Deps = {
		cwd: "/project",
		home: "/home/u",
		root: "/project",
		realpath: path => {
			for (const [link, target] of Object.entries(links)) if (path === link || path.startsWith(`${link}/`)) return target + path.slice(link.length);
			return path;
		},
		// opens what the path resolves to now, and names it, as the kernel does
		readFile: async (path, allow) => {
			const real = deps.realpath(path);
			if (!(real in files)) throw new Error(`ENOENT: ${path}`);
			reads.push(real);
			return allow(real) ? { text: files[real] as string, path: real } : undefined;
		},
		trusts,
		run: async (command, options) => {
			calls.push({ command, options });
			const answer = answers[command];
			if (answer instanceof Error) throw answer;
			return { code: 0, stdout: "", stderr: "", killed: false, ...answer };
		},
	};
	return { deps, calls, reads };
}

test("expands ~ and relative paths", () => {
	assert.equal(expandPath("~", "/home/u", "/p"), "/home/u");
	assert.equal(expandPath("~/a.md", "/home/u", "/p"), "/home/u/a.md");
	assert.equal(expandPath("docs/a.md", "/home/u", "/p"), "/p/docs/a.md");
	assert.equal(expandPath("/abs.md", "/home/u", "/p"), "/abs.md");
});

test("passes the event on stdin and the project directory in the environment", async () => {
	const { deps, calls } = fakeDeps({ guard: { stdout: "" } });
	await runHooks(hooksOf({ g: { event: "pre_tool_use", command: "guard" } }), { hook_event_name: "PreToolUse", tool_name: "bash" }, deps);
	assert.equal(calls.length, 1);
	assert.deepEqual(JSON.parse(calls[0]?.options.stdin ?? ""), { hook_event_name: "PreToolUse", tool_name: "bash" });
	assert.equal(calls[0]?.options.cwd, "/project");
	assert.equal(calls[0]?.options.timeout, 25_000);
	assert.deepEqual(calls[0]?.options.env, { OMP_PROJECT_DIR: "/project", CLAUDE_PROJECT_DIR: "/project" });
});

test("reads files and commands into context, in the order of the ids", async () => {
	const { deps } = fakeDeps({ "git status": { stdout: " M a.ts\n" } }, { "/home/u/style.md": "Write Insight blocks.\n" });
	const runs = await runHooks(hooksOf({ a: { event: "context", file: "~/style.md" }, b: { event: "context", command: "git status" } }), {}, deps);
	assert.deepEqual(combine(runs).context, ["Write Insight blocks.\n", " M a.ts\n"]);
	assert.deepEqual(runs.map(run => run.outcome), [
		{ id: "a", state: "ok", detail: "21 characters" },
		{ id: "b", state: "ok", detail: "7 characters" },
	]);
});

test("does not run a project command until it is trusted, and runs a trusted one", async () => {
	const block = { status: { event: "context", command: "echo project" } };
	const project = { status: { event: "context", command: "echo project" } };
	const untrusted = fakeDeps({ "echo project": { stdout: "p" } });
	const skipped = await runHooks(hooksOf(block, project), {}, untrusted.deps);
	assert.equal(untrusted.calls.length, 0);
	assert.deepEqual(skipped.map(run => run.outcome), [{ id: "status", state: "untrusted" }]);
	const trusted = fakeDeps({ "echo project": { stdout: "p" } });
	const ran = await runHooks(hooksOf(block, project, true), {}, trusted.deps);
	assert.deepEqual(combine(ran).context, ["p"]);
});

test("reads a project file inside the project without trust and holds back one outside it", async () => {
	const block = {
		inside: { event: "context", file: "docs/style.md" },
		home: { event: "context", file: "~/.omp/agent/models.yml" },
		abs: { event: "context", file: "/etc/hosts" },
		up: { event: "context", file: "../other/secret.md" },
		link: { event: "context", file: "docs/link.md" },
	};
	const files = { "/project/docs/style.md": "style", "/home/u/.omp/agent/models.yml": "key", "/etc/hosts": "hosts", "/other/secret.md": "secret", "/home/u/secret.md": "linked" };
	const links = { "/project/docs/link.md": "/home/u/secret.md" };
	const { deps } = fakeDeps({}, files, links);
	const runs = await runHooks(hooksOf(block, block), {}, deps);
	assert.deepEqual(Object.fromEntries(runs.map(run => [run.hook.id, run.outcome.state])), { abs: "untrusted", home: "untrusted", inside: "ok", link: "untrusted", up: "untrusted" });
	assert.deepEqual(combine(runs).context, ["style"]);
	const trusted = await runHooks(hooksOf(block, block, true), {}, fakeDeps({}, files, links, () => true).deps);
	// in the order of the ids: abs, home, inside, link, up
	assert.deepEqual(combine(trusted).context, ["hosts", "key", "style", "linked", "secret"]);
	// a user's own file may be anywhere
	assert.equal(heldBack(hooksOf({ home: block.home })[0] as Hook, deps), false);
	assert.deepEqual(locate("docs/link.md", deps), { path: "/home/u/secret.md", inside: false });
	assert.deepEqual(locate("./docs/../docs/style.md", deps), { path: "/project/docs/style.md", inside: true });
	assert.equal(locate("..x/y.md", deps).inside, true, "a name that starts with two dots is still inside");
	// .git holds remote URLs with tokens: a project file there needs trust
	assert.equal(locate(".git/config", deps).inside, false);
	assert.equal(locate("vendor/lib/.git/config", deps).inside, false);
	assert.equal(locate("docs/.gitignore", deps).inside, true);
});

test("judges a project file by what was opened, so a link switched after the check cannot slip a file in", async () => {
	const links: Record<string, string> = { "/project/flip.md": "/project/inside.md" };
	const files = { "/project/inside.md": "inside", "/home/u/secret.md": "SECRET" };
	const { deps } = fakeDeps({}, files, links);
	const read = deps.readFile;
	// the link points inside when heldBack looks and outside when the file is opened
	deps.readFile = async (path, allow) => {
		links["/project/flip.md"] = "/home/u/secret.md";
		return read(path, allow);
	};
	const block = { flip: { event: "context", file: "flip.md" } };
	const [run] = await runHooks(hooksOf(block, block), {}, deps);
	assert.deepEqual(run?.outcome, { id: "flip", state: "untrusted" });
	assert.deepEqual(combine(run ? [run] : []).context, []);
	// a system that cannot name the opened file reads nothing for a project entry, and the user's own file as before
	const blind = fakeDeps({}, files, { "/project/flip.md": "/project/inside.md" }).deps;
	const opened = blind.readFile;
	blind.readFile = async (path, allow) => {
		const found = await opened(path, () => true);
		return allow(undefined) && found ? { text: found.text } : undefined;
	};
	assert.equal((await runHooks(hooksOf(block, block), {}, blind))[0]?.outcome.state, "failed");
	assert.equal((await runHooks(hooksOf(block), {}, blind))[0]?.outcome.state, "ok");
});

test("reads a trusted file outside the project only at the path the trust was given for", async () => {
	const block = { notes: { event: "context", file: "link.md" } };
	const entry = (hooksOf(block, block, true)[0] as Hook).projectEntry;
	const links: Record<string, string> = { "/project/link.md": "/home/u/notes.md" };
	const files = { "/home/u/notes.md": "notes", "/home/u/.ssh/id": "KEY" };
	const asked: string[] = [];
	const { deps } = fakeDeps({}, files, links, (_id, text) => {
		asked.push(text);
		return text === `${entry}\0/home/u/notes.md`;
	});
	assert.deepEqual(combine(await runHooks(hooksOf(block, block, true), {}, deps)).context, ["notes"]);
	links["/project/link.md"] = "/home/u/.ssh/id";
	const [run] = await runHooks(hooksOf(block, block, true), {}, deps);
	assert.equal(run?.outcome.state, "untrusted");
	assert.deepEqual(asked, [`${entry}\0/home/u/notes.md`, `${entry}\0/home/u/.ssh/id`]);
});

test("holds back a project hook with a regular expression as matcher until it is trusted, without running it", async () => {
	const block = { slow: { event: "pre_tool_use", command: "guard", matcher: "(a|a)*$" } };
	const { deps, calls } = fakeDeps({ guard: {} });
	const project = hooksOf(block, block);
	assert.equal(heldBack(project[0] as Hook, deps), true);
	assert.equal((await runHooks(project, {}, deps))[0]?.outcome.state, "untrusted");
	assert.equal(calls.length, 0);
	assert.equal(heldBack(hooksOf(block, block, true)[0] as Hook, deps), false);
	assert.equal(heldBack(hooksOf(block)[0] as Hook, deps), false, "the user's own pattern runs");
});

test("passes on the names a hook command does not get", async () => {
	const { deps, calls } = fakeDeps({ guard: {} });
	deps.unset = ["BASH_ENV"];
	await runHooks(hooksOf({ g: { event: "pre_tool_use", command: "guard" } }), {}, deps);
	assert.deepEqual(calls[0]?.options.unset, ["BASH_ENV"]);
});

test("binds trust for a file outside the project to the path it resolves to", () => {
	const links: Record<string, string> = { "/project/link.md": "/home/u/notes.md" };
	const deps = { ...fakeDeps({}, {}, links).deps };
	assert.equal(trustText("E", undefined, deps), "E", "a command");
	assert.equal(trustText("E", "docs/style.md", deps), "E", "a file inside the project");
	assert.equal(trustText("E", "link.md", deps), "E\0/home/u/notes.md");
	// the symlink now points elsewhere, as after a git pull
	links["/project/link.md"] = "/home/u/.ssh/id_ed25519";
	assert.equal(trustText("E", "link.md", deps), "E\0/home/u/.ssh/id_ed25519");
});

test("runs a global command without trust and skips a disabled one", async () => {
	const { deps, calls } = fakeDeps({ a: { stdout: "A" } });
	const runs = await runHooks(hooksOf({ a: { event: "context", command: "a" }, b: { event: "context", command: "b", enabled: false } }), {}, deps);
	assert.deepEqual(calls.map(call => call.command), ["a"]);
	assert.deepEqual(runs.map(run => run.outcome.state), ["ok", "disabled"]);
});

test("reports a failing, missing or oversized hook without breaking the others", async () => {
	const { deps } = fakeDeps({ fail: { code: 3, stderr: "nope" }, big: { stdout: "x".repeat(MAX_CONTEXT_CHARS + 1) }, throws: new Error("spawn failed"), ok: { stdout: "fine" } });
	const runs = await runHooks(
		hooksOf({
			a: { event: "context", command: "fail" },
			b: { event: "context", command: "big" },
			c: { event: "context", command: "throws" },
			d: { event: "context", file: "/missing.md" },
			e: { event: "context", command: "ok" },
		}),
		{},
		deps,
	);
	assert.deepEqual(runs.map(run => [run.outcome.state, run.outcome.detail]), [
		["failed", "exited with 3: nope"],
		["failed", `gave ${MAX_CONTEXT_CHARS + 1} characters, more than ${MAX_CONTEXT_CHARS}`],
		["failed", "could not be started: spawn failed"],
		["failed", "ENOENT: /missing.md"],
		["ok", "4 characters"],
	]);
	assert.deepEqual(combine(runs).context, ["fine"]);
});

test("starts a background command without waiting and reports only when it ends", async () => {
	let finish: (result: CommandResult) => void = () => undefined;
	const deps: Deps = {
		...fakeDeps({}).deps,
		run: () => new Promise(resolve => (finish = resolve)),
	};
	const ended: string[] = [];
	const runs = await runHooks(hooksOf({ bg: { event: "session_start", command: "slow", background: true } }), {}, deps, run => ended.push(`${run.outcome.state} ${run.outcome.detail ?? ""}`.trim()));
	assert.deepEqual(runs.map(run => run.outcome.state), ["started"]);
	assert.deepEqual(ended, []);
	finish({ code: 1, stdout: "", stderr: "broken", killed: false });
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(ended, ["failed exited with 1: broken"]);
});

test("a background command never blocks or adds context", async () => {
	const { deps } = fakeDeps({ bg: { code: 2, stdout: "ctx", stderr: "stop" } });
	const runs = await runHooks(hooksOf({ x: { event: "pre_tool_use", command: "bg", background: true } }), {}, deps);
	assert.deepEqual(combine(runs), { context: [], instructions: [], messages: [] });
});

test("combines blocks, inputs and answers of several hooks", async () => {
	const { deps } = fakeDeps({
		a: { code: 2, stderr: "first" },
		b: { stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "second" } }) },
		c: { stdout: JSON.stringify({ hookSpecificOutput: { additionalContext: "note" } }) },
	});
	const runs = await runHooks(hooksOf({ a: { event: "pre_tool_use", command: "a" }, b: { event: "pre_tool_use", command: "b" }, c: { event: "pre_tool_use", command: "c" } }), {}, deps);
	const combined = combine(runs);
	assert.equal(combined.block, "first\nsecond");
	assert.deepEqual(combined.context, ["note"]);
	assert.deepEqual(runs.map(run => run.outcome.state), ["blocked", "blocked", "ok"]);
	const allow = { reply: { permission: "allow" as const } };
	const deny = { reply: { permission: "deny" as const } };
	const base = { hook: runs[0]?.hook as Hook, outcome: { id: "x", state: "ok" as const } };
	assert.equal(combine([{ ...base, ...allow }, { ...base, ...deny }]).permission, "deny");
	assert.equal(combine([{ ...base, ...allow }]).permission, "allow");
});

test("a foreground hook gets at most the time omp leaves the handler, and says so", async () => {
	const { deps, calls } = fakeDeps({ slow: { code: -1, killed: true } });
	const runs = await runHooks(hooksOf({ a: { event: "user_prompt_submit", command: "slow", timeout: "60s" }, b: { event: "user_prompt_submit", command: "slow", timeout: "60s", background: true } }), {}, { ...deps, remaining: () => 25_000 });
	assert.equal(calls[0]?.options.timeout, 25_000, "the budget, not the hook's 60 s");
	assert.equal(calls[1]?.options.timeout, 60_000, "a background command waits for nothing");
	assert.equal(runs[0]?.outcome.state, "failed");
	assert.match(runs[0]?.outcome.detail ?? "", /timed out after 25s, which is all the time omp leaves a handler \(the hook's own timeout is 60s\)/);
	assert.equal(runs[0]?.notRun, undefined, "a timeout is no guard that could not run: the action goes on");
	// a hook with time to spare keeps its own timeout
	const own = fakeDeps({});
	await runHooks(hooksOf({ g: { event: "pre_tool_use", command: "x", timeout: "5s" } }), {}, { ...own.deps, remaining: () => 25_000 });
	assert.equal(own.calls[0]?.options.timeout, 5000);
});

test("a stopped command is no verdict, and a command is not started once omp's budget is used up", async () => {
	const { deps, calls } = fakeDeps({ stopped: { code: -1, killed: true, stopped: true } });
	const [stopped] = await runHooks(hooksOf({ b: { event: "pre_tool_use", command: "stopped" } }), {}, deps);
	assert.equal(stopped?.notRun, true);
	assert.match(stopped?.outcome.detail ?? "", /was stopped because the session ended or the turn was aborted/);
	// the time left is taken right before the start: none left, nothing starts, and that counts as a timeout
	let left = 5;
	const late = await runHooks(hooksOf({ g: { event: "pre_tool_use", command: "late" } }), {}, { ...deps, remaining: () => (left -= 10) });
	assert.deepEqual(calls.map(call => call.command), ["stopped"], "the late command never started");
	assert.equal(late[0]?.notRun, undefined, "a hook out of time is a timeout, which stops nothing");
	assert.match(late[0]?.outcome.detail ?? "", /not started: omp's time for the handler was used up/);
});

test("passes the owner's signal to a foreground command, not to a background one", async () => {
	const { deps, calls } = fakeDeps({});
	const signal = new AbortController().signal;
	await runHooks(hooksOf({ f: { event: "session_start", command: "fg" }, g: { event: "session_start", command: "bg", background: true } }), {}, { ...deps, signal });
	await new Promise(resolve => setImmediate(resolve));
	const bySource = Object.fromEntries(calls.map(call => [call.command, call.options.signal]));
	assert.equal(bySource.fg, signal);
	assert.equal(bySource.bg, undefined);
});
