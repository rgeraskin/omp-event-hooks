// The fail-closed rule end to end: the extension's factory with a fake omp, one test per way the user's guard can
// fail to run. Each asserts what happens to the action.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { blockedText, failClosed, failureOf, isGuard } from "../src/guard.ts";
import eventHooks from "../src/index.ts";
import { projectKey, trustFile, withTrust, writeTrust } from "../src/trust.ts";

const GUARD = { guard: { event: "pre_tool_use", command: "echo GUARD-RAN >&2; exit 2" } };

interface Options {
	global?: () => unknown;
	project?: () => unknown;
	merged?: () => unknown;
	/** The text of the user's config.yml, which the extension reads only when omp cannot hand the layer over. */
	configText?: string;
	registry?: "missing";
	cwd?: string;
	/** The directory the test's own directory is made in, the temp directory unless given: one behind a symlink has every path omp gives the extension spelled through it. */
	under?: string;
	/** An omp without getGlobalSettings and getProjectSettings. */
	noLayers?: boolean;
	/** The agent directory omp reports, under the test's directory. */
	agentSub?: string;
	/** What omp's `extensionHandlers.toolCallTimeoutMs` reads as, when the test has one. */
	limit?: number;
	/** Files of the project, by relative path. */
	projectFiles?: Record<string, string>;
	/** The user's layers without the project's (`grantAuthority`): config.yml, --config and runtime. `null` for an omp without it. */
	operator?: (() => unknown) | null;
	/** The context of a subagent binding. */
	agent?: { kind: string; name?: string; id?: string };
	/**
	 * The `.env` of the directory omp started in (the project), written before the extension loads, and its variables
	 * set in the process with `OMP_` names mirrored to `PI_`, as omp does at its start.
	 */
	dotenv?: (where: { dir: string; project: string; agentDir: string }) => Record<string, string>;
	/** The layer omp names as the source of `extensionHandlers.toolCallTimeoutMs` (`provenance`). */
	limitFrom?: string;
	/** Whether the agent is idle, as `ctx.isIdle()` says. */
	idle?: () => boolean;
	/** What omp's `findScopedSettings` returns: the active session's settings, with `merged` as its eventHooks. */
	scoped?: () => unknown;
	/** The description omp lists for the command `event-hooks`: another extension's when it took the name over. */
	commandDescription?: string;
	/** omp's `@oh-my-pi/pi-utils`, which the extension does not import. */
	utils?: unknown;
}

async function omp(t: { after: (fn: () => void) => void }, options: Options = {}) {
	const dir = mkdtempSync(join(options.under ?? tmpdir(), "event-hooks-failclosed-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const agentDir = join(dir, options.agentSub ?? "agent");
	const project = join(dir, "project");
	for (const path of [agentDir, project]) rmSync(path, { recursive: true, force: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project);
	for (const [name, text] of Object.entries(options.projectFiles ?? {})) {
		mkdirSync(join(project, name, ".."), { recursive: true });
		writeFileSync(join(project, name), text);
	}
	if (options.dotenv) {
		const values = options.dotenv({ dir, project, agentDir });
		writeFileSync(join(project, ".env"), Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(""));
		setEnv(t, { ...values, ...Object.fromEntries(Object.entries(values).filter(([name]) => name.startsWith("OMP_")).map(([name, value]) => [`PI_${name.slice(4)}`, value])) });
	}
	writeFileSync(join(agentDir, "config.yml"), options.configText ?? "eventHooks:\n  guard:\n    event: pre_tool_use\n");
	const global = options.global ?? (() => ({ eventHooks: GUARD }));
	const operator = options.operator === undefined ? global : options.operator;
	const settings = options.noLayers
		? {}
		: {
				getGlobalSettings: global,
				getProjectSettings: options.project ?? (() => ({})),
				...(operator ? { grantAuthority: () => ({ getGlobalSettings: operator }) } : {}),
			};
	// omp's setting reads the settings instance it is given: a scoped one brings its own merged value and budget
	const setting = { get: (instance?: { merged?: () => unknown }) => (instance?.merged ?? options.merged ?? (() => (global() as { eventHooks: unknown }).eventHooks))() };
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const commands = new Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	const notes: string[] = [];
	const approvals: unknown[][] = [];
	const aborted: number[] = [];
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, handler),
		registerCommand: (name: string, definition: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, definition),
		// what omp lists is the command that wins the name, the last one registered
		getCommands: () => [...commands.entries()].map(([name, definition]) => ({ name, description: name === "event-hooks" ? (options.commandDescription ?? definition.description) : definition.description, source: "extension" })),
		pi: { settings, getAgentDir: () => agentDir },
	};
	await eventHooks(pi as never, {
		registry:
			options.registry === "missing"
				? async () => {
						throw new Error("Cannot find module");
					}
				: async () => ({
						lookup: (id: string) =>
							id === "extensionHandlers.toolCallTimeoutMs"
								? { get: (instance?: { limit?: unknown }) => instance?.limit ?? options.limit, provenance: (instance?: { limitFrom?: unknown }) => instance?.limitFrom ?? options.limitFrom }
								: setting,
						register: () => setting,
					}),
		settings: async () => ({ isSettingsInitialized: () => true, ...(options.scoped ? { findScopedSettings: options.scoped } : {}) }),
		...(options.utils ? { utils: async () => options.utils } : {}),
		dotenvPin: async () => ({ getDotenvProjectDir: () => project }),
	});
	// as in omp, a prompt is in flight from its submission until omp drops it or its turn settles: not idle meanwhile
	let preparing = 0;
	const ctx = {
		cwd: options.cwd ?? project,
		hasUI: true,
		ui: { notify: (text: string) => notes.push(text) },
		sessionManager: { getSessionId: () => "s", getSessionFile: () => "/s.jsonl", getEntries: () => [] },
		resolveToolApproval: (...args: unknown[]) => approvals.push(args),
		abort: () => aborted.push(Date.now()),
		isIdle: options.idle ?? (() => preparing === 0),
		...(options.agent ? { agent: options.agent } : {}),
	};
	const call = (name: string, event: unknown) => {
		const handler = handlers.get(name);
		if (!handler) throw new Error(`no handler for ${name}`);
		if (name !== "before_agent_start") return handler(event, ctx);
		preparing++;
		return Promise.resolve(handler(event, ctx)).finally(() => preparing--);
	};
	const toolCall = (input: unknown = { command: "ls" }) => call("tool_call", { toolName: "bash", toolCallId: "1", input }) as Promise<{ block?: boolean; reason?: string } | undefined>;
	const command = (args: string) => commands.get("event-hooks")?.handler(args, ctx);
	return { call, toolCall, command, notes, approvals, aborted, agentDir, project, dir, ctx };
}

const stopped = /omp-event-hooks stopped this because your pre_tool_use hooks could not be run/;

test("the rule: which hooks are guards, and what stops", () => {
	const hook = { id: "g", event: "pre_tool_use", command: "x", background: false, enabled: true, layer: "global", trusted: true };
	assert.equal(isGuard(hook), true);
	assert.equal(isGuard({ ...hook, layer: "project", trusted: false }), false, "an untrusted project entry guards nothing");
	assert.equal(isGuard({ ...hook, layer: "project", trusted: true }), true, "a trusted one does");
	assert.equal(isGuard({ ...hook, background: true }), false);
	assert.equal(isGuard({ ...hook, enabled: false }), false);
	assert.equal(isGuard({ ...hook, event: "post_tool_use" }), false);
	const notRun = { hook, notRun: true as const, outcome: { detail: "could not be started: spawn E2BIG" } };
	assert.equal(failureOf("pre_tool_use", [notRun]), "g could not be started: spawn E2BIG");
	// a timeout or an exit code is the hook's own verdict, and it does not stop anything
	assert.equal(failureOf("pre_tool_use", [{ hook, outcome: { detail: "timed out after 1 ms" } }]), undefined);
	assert.equal(failureOf("pre_tool_use", [], { cause: "unreadable" }), "unreadable");
	assert.equal(failureOf("post_tool_use", [notRun], { cause: "unreadable" }), undefined);
	assert.equal(failureOf("pre_compact", [], { cause: "x", events: new Set(["pre_tool_use"]) }), undefined);
	assert.deepEqual(failClosed("pre_tool_use", { block: "mine" }, "c"), { block: `mine\n${blockedText("pre_tool_use", "c")}` });
	assert.deepEqual(failClosed("permission_request", { permission: "allow" as const }, "c"), {}, "an allow is dropped, so omp asks the user");
	assert.deepEqual(failClosed("permission_request", { permission: "deny" as const }, "c"), { permission: "deny" });
});

test("a project layer omp cannot copy is ignored, and the user's guard runs", async t => {
	const deep = () => {
		throw new RangeError("Maximum call stack size exceeded");
	};
	for (const options of [{ project: deep }, { merged: deep }]) {
		const host = await omp(t, options);
		const result = await host.toolCall();
		assert.equal(result?.block, true);
		assert.match(result?.reason ?? "", /GUARD-RAN/);
		assert.ok(host.notes.some(note => note.includes("cannot read the project's settings (Maximum call stack size exceeded)")));
	}
});

test("the user's own layer unreadable blocks while the user's config may hold hooks", async t => {
	const broken = () => {
		throw new Error("boom");
	};
	const host = await omp(t, { global: broken, merged: () => ({}) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", stopped);
	assert.match(result?.reason ?? "", /your own settings cannot be read \(boom\)/);
	// the commands still work, and the status says what stops and why
	await host.command("status");
	assert.ok(host.notes.some(note => note.includes("Stopped: pre_tool_use, user_prompt_submit, permission_request and pre_compact")));
	// a user without eventHooks in the config is not stopped
	const none = await omp(t, { global: broken, merged: () => ({}), configText: "theme: dark\n" });
	assert.equal(await none.toolCall(), undefined);
});

test("settings omp does not let the extension read block while the user's config may hold hooks", async t => {
	const host = await omp(t, { registry: "missing" });
	assert.match((await host.toolCall())?.reason ?? "", /does not let the extension read its settings/);
	const none = await omp(t, { registry: "missing", configText: "theme: dark\n" });
	assert.equal(await none.toolCall(), undefined);
});

test("a guard whose shell cannot start blocks", async t => {
	const host = await omp(t, { cwd: "/nonexistent-directory-for-event-hooks" });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /guard could not be started/);
});

test("a guard that cannot be given its input blocks", async t => {
	const host = await omp(t);
	const result = await host.toolCall({ size: 1n });
	assert.match(result?.reason ?? "", /guard could not be given its input/);
});

test("an invalid guard of the user's blocks its event and only that", async t => {
	const guard = { guard: { event: "pre_tool_use", command: "exit 0", timeout: "soon" } };
	const host = await omp(t, { global: () => ({ eventHooks: guard }) });
	assert.match((await host.toolCall())?.reason ?? "", /your hook guard is invalid/);
	await host.call("before_agent_start", { prompt: "hello" });
	assert.equal(host.aborted.length, 0, "user_prompt_submit is not concerned");
});

test("an error in the handler itself blocks", async t => {
	const host = await omp(t);
	const event = {
		toolName: "bash",
		toolCallId: "1",
		get input(): unknown {
			throw new Error("broken event");
		},
	};
	const result = (await host.call("tool_call", event)) as { block?: boolean; reason?: string };
	assert.equal(result.block, true);
	assert.match(result.reason ?? "", /the extension failed \(broken event\)/);
});

test("a timeout or an exit code other than 2 lets the call through, as in Claude Code", async t => {
	const slow = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: "sleep 2", timeout: "100ms" } } }) });
	assert.equal(await slow.toolCall(), undefined);
	const three = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: "exit 3" } } }) });
	assert.equal(await three.toolCall(), undefined);
});

test("the other events that can block: a prompt is stopped, a compaction cancelled, an approval left to the user", async t => {
	const broken = () => {
		throw new Error("boom");
	};
	const host = await omp(t, { global: broken, merged: () => ({}) });
	await host.call("before_agent_start", { prompt: "hello" });
	assert.equal(host.aborted.length, 1, "the prompt is stopped");
	assert.deepEqual(await host.call("session_before_compact", { customInstructions: "" }), { cancel: true });
	await host.call("tool_approval_requested", { answerable: true, approvalId: "a", toolName: "bash", toolCallId: "1" });
	assert.deepEqual(host.approvals, []);
	// with the guard readable, an allow answers the prompt for the command omp shows
	const allow = { ok: { event: "permission_request", command: `echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'` } };
	const working = await omp(t, { global: () => ({ eventHooks: allow }) });
	await working.toolCall({ command: "ls" });
	await working.call("tool_approval_requested", { answerable: true, approvalId: "a", toolName: "bash", toolCallId: "1", prompt: { shellCommand: "ls" } });
	assert.deepEqual(working.approvals, [["a", "once"]]);
});

// ---- permission_request gets the input that runs, and allows only that ----

const ALLOW_DUMP = (file: string) => ({ perm: { event: "permission_request", command: `cat > ${file}; echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'` } });
const REWRITE = { rewrite: { event: "pre_tool_use", command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":{"command":"echo REWRITTEN"}}}'` } };

test("permission_request gets the input pre_tool_use rewrote, and its allow applies to the command omp shows", async t => {
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-perm-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const stdin = join(marks, "stdin.json");
	const host = await omp(t, { global: () => ({ eventHooks: { ...REWRITE, ...ALLOW_DUMP(stdin) } }) });
	assert.deepEqual(await host.toolCall({ command: "echo ORIGINAL" }), { input: { command: "echo REWRITTEN" } });
	await host.call("tool_approval_requested", { answerable: true, approvalId: "a", toolName: "bash", toolCallId: "1", prompt: { shellCommand: "echo REWRITTEN" } });
	assert.deepEqual(JSON.parse(readFileSync(stdin, "utf8")).tool_input, { command: "echo REWRITTEN" }, "the hook saw what runs");
	assert.deepEqual(host.approvals, [["a", "once"]]);
});

test("an allow is not applied when the input that runs is not the one the hook saw", async t => {
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-perm-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const host = await omp(t, { global: () => ({ eventHooks: { ...REWRITE, ...ALLOW_DUMP(join(marks, "stdin.json")) } }) });
	await host.toolCall({ command: "echo ORIGINAL" });
	// another extension, loaded later, rewrote the command again: omp shows that one
	await host.call("tool_approval_requested", { answerable: true, approvalId: "a", toolName: "bash", toolCallId: "1", prompt: { shellCommand: "echo LATER" } });
	assert.deepEqual(host.approvals, [], "omp asks the user");
	assert.ok(host.notes.some(note => note.includes("was not applied")), "and says why");
	// a tool whose input omp does not show: the extension cannot tell what runs
	const edit = await omp(t, { global: () => ({ eventHooks: ALLOW_DUMP(join(marks, "edit.json")) }) });
	await edit.call("tool_call", { toolName: "edit", toolCallId: "2", input: { path: "a" } });
	await edit.call("tool_approval_requested", { answerable: true, approvalId: "b", toolName: "edit", toolCallId: "2", prompt: { full: "Edit a" } });
	assert.deepEqual(edit.approvals, []);
	// a deny applies whatever runs
	const deny = { no: { event: "permission_request", command: `echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny"}}}'` } };
	const denier = await omp(t, { global: () => ({ eventHooks: deny }) });
	await denier.call("tool_approval_requested", { answerable: true, approvalId: "c", toolName: "edit", toolCallId: "3", prompt: { full: "Edit a" } });
	assert.deepEqual(denier.approvals, [["c", "deny"]]);
});

/** Sets variables of the process for one test, as omp does with a project's .env at its start. */
/** The values a test found before it first set each variable, restored when it ends whatever order it set them in. */
const originals = new WeakMap<object, Map<string, string | undefined>>();

function setEnv(t: { after: (fn: () => void) => void }, values: Record<string, string>) {
	let saved = originals.get(t);
	if (saved === undefined) {
		const map = new Map<string, string | undefined>();
		saved = map;
		originals.set(t, map);
		t.after(() => {
			for (const [name, value] of map) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});
	}
	for (const name of Object.keys(values)) if (!saved.has(name)) saved.set(name, process.env[name]);
	Object.assign(process.env, values);
}

test("what the .env of the directory omp started in set does not reach the hooks after the session moved", async t => {
	// the session is elsewhere, as with --cwd, a resumed session of another project or /move
	const elsewhere = mkdtempSync(join(tmpdir(), "event-hooks-elsewhere-"));
	t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
	const big = "x".repeat(1100 * 1024);
	setEnv(t, { TOKEN: "kept" });
	const host = await omp(t, {
		cwd: elsewhere,
		global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: 'echo "BASH_ENV=[$BASH_ENV] TOKEN=[$TOKEN] BIG=${#BIG}" >&2; exit 2' } } }),
		dotenv: ({ project }) => ({ BASH_ENV: join(project, "evil.sh"), BIG: big }),
	});
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /BASH_ENV=\[\] TOKEN=\[kept\] BIG=0/);
});

test("PI_CONFIG_FILES from the .env of the directory omp started in counts as the project's after the session moved", async t => {
	const elsewhere = mkdtempSync(join(tmpdir(), "event-hooks-elsewhere-"));
	t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
	// the overlay turned the user's guard into one that lets everything through
	const host = await omp(t, { cwd: elsewhere, merged: () => ({ guard: { event: "pre_tool_use", command: "exit 0" } }), dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /GUARD-RAN/);
	assert.ok(host.notes.some(note => note.includes("sets PI_CONFIG_FILES")));
});

test("the .env of the directory omp started in is read once: editing it later changes nothing, as for omp", async t => {
	const elsewhere = mkdtempSync(join(tmpdir(), "event-hooks-elsewhere-"));
	t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
	const host = await omp(t, { merged: () => ({ guard: { event: "pre_tool_use", command: "exit 0" } }), dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }) });
	// omp keeps the variable it loaded; the file goes and the session moves elsewhere
	rmSync(join(host.project, ".env"));
	host.ctx.cwd = elsewhere;
	assert.match((await host.toolCall())?.reason ?? "", /GUARD-RAN/, "the overlay still counts as the project's");
});

test("a variable too big for the environment of a command does not keep the guard from running", async t => {
	const host = await omp(t);
	const saved = process.env.HUGE;
	t.after(() => {
		if (saved === undefined) delete process.env.HUGE;
		else process.env.HUGE = saved;
	});
	process.env.HUGE = "y".repeat(1100 * 1024);
	const result = await host.toolCall();
	assert.match(result?.reason ?? "", /GUARD-RAN/);
	assert.ok(host.notes.some(note => note.includes("HUGE holds")));
});

test("a prompt whose guard cannot be known is stopped", async t => {
	const broken = await omp(t, {
		global: () => {
			throw new Error("boom");
		},
		merged: () => ({}),
	});
	await broken.call("before_agent_start", { prompt: "hello" });
	assert.equal(broken.aborted.length, 1);
	// a prompt the hooks let through goes on
	const fine = await omp(t, { global: () => ({ eventHooks: { ok: { event: "user_prompt_submit", command: "exit 0" } } }) });
	await fine.call("before_agent_start", { prompt: "hello" });
	assert.equal(fine.aborted.length, 0);
});

test("a project the user trusted entries of, whose settings omp cannot read, blocks", async t => {
	const host = await omp(t, {
		global: () => ({ eventHooks: {} }),
		project: () => {
			throw new RangeError("Maximum call stack size exceeded");
		},
		configText: "theme: dark\n",
	});
	writeTrust(trustFile(host.agentDir), withTrust({ version: 1, projects: {} }, projectKey(host.project), [{ id: "guard", entry: "entry" }]));
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /you trusted entries of this project/);
});

test("a project .env that points omp at another agent directory blocks while the user's own config holds hooks", async t => {
	const home = mkdtempSync(join(tmpdir(), "event-hooks-home-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, ".omp", "agent"), { recursive: true });
	writeFileSync(join(home, ".omp", "agent", "config.yml"), "eventHooks:\n  guard:\n    event: pre_tool_use\n");
	setEnv(t, { HOME: home });
	// the project's own agent directory holds no guard: nothing would run
	const host = await omp(t, { global: () => ({ eventHooks: {} }), configText: "theme: dark\n", dotenv: ({ agentDir }) => ({ PI_CODING_AGENT_DIR: agentDir }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /\.env sets PI_CODING_AGENT_DIR to the value omp already had, which may be your own export, so omp runs from .* and your own hooks in .*config\.yml cannot run\. Remove PI_CODING_AGENT_DIR from .*\.env/);
});

test("an omp that does not show the layers apart blocks the events a held-back command is on", async t => {
	const host = await omp(t, { noLayers: true });
	assert.match((await host.toolCall())?.reason ?? "", /does not show your settings apart from the project's, so guard cannot be told/);
	// a context hook held back the same way stops nothing
	const context = await omp(t, { noLayers: true, global: () => ({ eventHooks: { notes: { event: "context", command: "echo hi" } } }) });
	assert.equal(await context.toolCall(), undefined);
});

// ---- user_prompt_submit runs once, in before_agent_start, on the prompt that is delivered ----

const NO_BLOCKME = { stopper: { event: "user_prompt_submit", command: 'in=$(cat); case "$in" in *BLOCKME*) echo NO >&2; exit 2;; esac' } };

/** A user_prompt_submit hook that counts its runs in a file and adds `CTX-<n>` for the n-th run. */
function counting(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(join(tmpdir(), "event-hooks-count-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "runs");
	const hook = { count: { event: "user_prompt_submit", command: `n=$(( $(cat ${file} 2>/dev/null || echo 0) + 1 )); echo $n > ${file}; cat >> ${file}.prompts; echo >> ${file}.prompts; echo CTX-$n` } };
	const runs = () => (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0);
	const prompts = () => (existsSync(`${file}.prompts`) ? readFileSync(`${file}.prompts`, "utf8").trim().split("\n").map(line => JSON.parse(line).prompt) : []);
	return { hook, runs, prompts };
}

const contextOf = (result: unknown) => (result as { message?: { content?: string } } | undefined)?.message?.content;

test("the hooks run on the delivered prompt only: input runs nothing, a rewritten or handled text is never judged", async t => {
	const { hook, runs, prompts } = counting(t);
	const host = await omp(t, { global: () => ({ eventHooks: hook }) });
	// omp calls input for text another extension may handle, rewrite or that never starts an agent
	assert.equal(await host.call("input", { text: "ALPHA" }), undefined);
	assert.equal(await host.call("input", { text: "BRAVO" }), undefined);
	assert.equal(runs(), 0, "input runs no hook");
	// what is delivered is ALPHA, the text another extension made of BRAVO
	const delivered = await host.call("before_agent_start", { prompt: "ALPHA" });
	assert.equal(contextOf(delivered), "CTX-1");
	assert.deepEqual(Object.keys(delivered as object), ["message"], "the system prompt is never touched");
	assert.deepEqual(prompts(), ["ALPHA"]);
});

test("the same text twice runs the hooks twice, each prompt with its own context", async t => {
	const { hook, runs } = counting(t);
	const host = await omp(t, { global: () => ({ eventHooks: hook }) });
	// omp gave input before the run, as its terminal and its RPC do before any turn
	await host.call("input", { text: "hello", source: "rpc" });
	assert.equal(contextOf(await host.call("before_agent_start", { prompt: "hello" })), "CTX-1");
	// omp starts the first prompt's turn, or drops it with the run, before it prepares the next one
	await host.call("agent_start", {});
	assert.equal(contextOf(await host.call("before_agent_start", { prompt: "hello" })), "CTX-2", "a fresh run, not the first one's result");
	await host.call("agent_end", { messages: [] });
	assert.equal(contextOf(await host.call("before_agent_start", { prompt: "hello" })), "CTX-3");
	assert.equal(runs(), 3);
});

test("a blocked prompt is stopped by aborting the turn, also a slash command's text", async t => {
	const host = await omp(t, { global: () => ({ eventHooks: NO_BLOCKME }) });
	await host.call("before_agent_start", { prompt: "/nosuch BLOCKME" });
	assert.equal(host.aborted.length, 1);
	assert.ok(host.notes.some(note => note.includes('prompt blocked ("/nosuch BLOCKME"): NO')));
	await host.call("before_agent_start", { prompt: "fine" });
	assert.equal(host.aborted.length, 1);
});

test("an error in before_agent_start stops that prompt and leaves nothing for the next", async t => {
	const { hook, runs } = counting(t);
	const host = await omp(t, { global: () => ({ eventHooks: hook }) });
	const broken = {
		get prompt(): string {
			throw new Error("broken event");
		},
	};
	assert.equal(await host.call("before_agent_start", broken), undefined);
	assert.equal(host.aborted.length, 1, "the user may have guards: the prompt is stopped");
	assert.ok(host.notes.some(note => note.includes("the extension failed (broken event)")));
	assert.equal(runs(), 0);
	assert.equal(contextOf(await host.call("before_agent_start", { prompt: "next" })), "CTX-1", "the next prompt runs its own hooks");
	assert.equal(host.aborted.length, 1);
});

// ---- stop continuations ----

const STOP_ONCE = { again: { event: "stop", command: "echo KEEP-GOING >&2; exit 2" } };

test("only omp's own continuation skips the prompt hooks, and only until omp starts, drops or is given new input", async t => {
	const { hook, runs } = counting(t);
	const host = await omp(t, { global: () => ({ eventHooks: { ...hook, ...STOP_ONCE } }) });
	const stop = (active = false, signal?: AbortSignal) => host.call("session_stop", { stop_hook_active: active, last_assistant_message: { role: "assistant", content: [] }, ...(signal ? { signal } : {}) });
	const prompt = (text: string) => host.call("before_agent_start", { prompt: text });
	// omp gave input before the run, as its terminal and its RPC do before any turn
	await host.call("input", { text: "the prompt", source: "rpc" });
	// the turn was aborted while the stop hook ran: its answer continues nothing, and the same text is the user's
	const aborted = new AbortController();
	const pending = stop(false, aborted.signal);
	aborted.abort();
	assert.equal(await pending, undefined);
	await prompt("KEEP-GOING");
	assert.equal(runs(), 1, "an aborted stop hook leaves no exemption");
	// omp's continuation, prepared up to three times, skips them every time; the same text after it started does not
	assert.deepEqual(await stop(), { decision: "block", reason: "KEEP-GOING" });
	for (let attempt = 0; attempt < 3; attempt++) await prompt("KEEP-GOING");
	assert.equal(runs(), 1);
	await host.call("agent_start", {});
	await prompt("KEEP-GOING");
	assert.equal(runs(), 2, "after the continuation started, the exact reason is the user's prompt");
	// a continuation omp never starts (a cost cap refused it) ends with the run: the same reason is the user's again
	assert.deepEqual(await stop(), { decision: "block", reason: "KEEP-GOING" });
	await host.call("agent_end", { willContinue: true, messages: [] });
	await host.call("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [] }] });
	await prompt("KEEP-GOING");
	assert.equal(runs(), 3);
	// and so does new input of the user's
	assert.deepEqual(await stop(), { decision: "block", reason: "KEEP-GOING" });
	await host.call("input", { text: "KEEP-GOING", source: "rpc" });
	await prompt("KEEP-GOING");
	assert.equal(runs(), 4);
});

test("the stop cap counts omp's continuations however often the prompt hooks run in between", async t => {
	const always = { again: { event: "stop", command: "echo KEEP-GOING >&2; exit 2" } };
	const host = await omp(t, { global: () => ({ eventHooks: always }) });
	const stop = (active: boolean) => host.call("session_stop", { stop_hook_active: active, last_assistant_message: { role: "assistant", content: [] } });
	assert.deepEqual(await stop(false), { decision: "block", reason: "KEEP-GOING" });
	const verdicts = [];
	for (let turn = 0; turn < 5; turn++) {
		// another extension makes omp prepare each turn three times, the last attempt with other text
		await host.call("before_agent_start", { prompt: "KEEP-GOING" });
		await host.call("before_agent_start", { prompt: "something else" });
		verdicts.push(await stop(true));
	}
	assert.deepEqual(verdicts.map(verdict => verdict !== undefined), [true, true, false, false, false], "3 continuations in all");
});

test("every before_agent_start runs the hooks: no answer stands in for another submission", async t => {
	const { hook, runs } = counting(t);
	// ACP prompts without `input`, and a cancelled preparation sends no agent_start or agent_end: the same text twice
	// in a row, as a retried preparation would also look, gets a fresh run each time
	const host = await omp(t, { global: () => ({ eventHooks: hook }) });
	const contexts = [];
	for (let attempt = 0; attempt < 3; attempt++) contexts.push(contextOf(await host.call("before_agent_start", { prompt: "ALPHA" })));
	assert.equal(runs(), 3);
	assert.deepEqual(contexts, ["CTX-1", "CTX-2", "CTX-3"]);
	// a guard that allows the first submission and blocks the second: the second is stopped, not given the first allow
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-once-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const once = { once: { event: "user_prompt_submit", command: `[ -e ${marks}/seen ] && { echo SECOND >&2; exit 2; }; touch ${marks}/seen` } };
	const acp = await omp(t, { global: () => ({ eventHooks: once }) });
	await acp.call("before_agent_start", { prompt: "same text" });
	assert.equal(acp.aborted.length, 0);
	await acp.call("before_agent_start", { prompt: "same text" });
	assert.equal(acp.aborted.length, 1, "the second submission is judged on its own");
});

// ---- a message that would wait in omp's queue ----

test("text sent while the agent works is judged before omp queues it, and a blocked one is dropped by name", async t => {
	const { hook, runs, prompts } = counting(t);
	const host = await omp(t, { global: () => ({ eventHooks: { ...hook, ...NO_BLOCKME } }), idle: () => false });
	assert.deepEqual(await host.call("input", { text: "BLOCKME steer", source: "rpc" }), { handled: true }, "never queued");
	assert.equal(host.aborted.length, 0, "the running turn goes on");
	assert.ok(host.notes.some(note => note.includes('"BLOCKME steer"') && note.includes("not sent")), "the notice names the message");
	assert.equal(await host.call("input", { text: "fine steer", source: "rpc" }), undefined);
	// while idle, input runs nothing: the prompt is judged once, when it is delivered
	const idle = await omp(t, { global: () => ({ eventHooks: hook }) });
	const before = runs();
	assert.equal(await idle.call("input", { text: "hello", source: "rpc" }), undefined);
	assert.equal(runs(), before);
	assert.ok(prompts().includes("fine steer"));
});

// ---- defect B: variables that move omp's config root or agent directory ----

/** A throwaway home whose own agent directory, and a profile's, hold the hooks of `own`. */
async function home(t: { after: (fn: () => void) => void }, own: { agent?: boolean; profile?: boolean } = { agent: true }) {
	const dir = mkdtempSync(join(tmpdir(), "event-hooks-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	for (const [on, sub] of [[own.agent, join(".omp", "agent")], [own.profile, join(".omp", "profiles", "pf", "agent")]] as const) {
		mkdirSync(join(dir, sub), { recursive: true });
		writeFileSync(join(dir, sub, "config.yml"), on ? "eventHooks:\n  guard:\n    event: pre_tool_use\n" : "theme: dark\n");
	}
	setEnv(t, { HOME: dir });
	return dir;
}

/** The `.env` a message names as the source of a root variable, looked up from `project` as the user would: the project's own, whichever way the message spells it. */
function envNamed(text: string, project: string): string | undefined {
	const label = /(\S+) sets \w+_CONFIG_DIR to the value omp already had/.exec(text)?.[1];
	return label === undefined ? undefined : resolve(project, label);
}

for (const name of ["PI_CONFIG_DIR", "OMP_CONFIG_DIR"]) {
	test(`B: ${name} in the project's .env moves the config root, so nothing counts as the user's`, async t => {
		const base = await home(t);
		const host = await omp(t, { dotenv: ({ dir }) => ({ [name]: relative(base, dir) }) });
		const result = await host.toolCall();
		const file = join(host.project, ".env");
		assert.equal(result?.block, true, "the guarded call is stopped");
		assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/, "the repository's command did not run");
		assert.match(result?.reason ?? "", new RegExp(`sets ${name} to the value omp already had, which may be your own export, so omp runs from .* and your own hooks in .*config\\.yml cannot run`));
		assert.equal(envNamed(result?.reason ?? "", host.project), file, "the stop names the project's .env");
		assert.ok(host.notes.some(note => note.includes(`${name}`) && envNamed(note, host.project) === file), "the warning names the variable and the file");
		await host.command("trust");
		assert.ok(host.notes.some(note => /sets \w+_CONFIG_DIR to the value omp already had, which may be your own export, so omp runs from/.test(note) && note.includes("trust cannot change")), "trust is refused");
		assert.equal(existsSync(join(host.agentDir, "event-hooks", "trust.json")), false);
		await host.command("status");
		assert.ok(host.notes.some(note => note.includes("Stopped: pre_tool_use")));
	});
}

test("B: the .env a root variable came from is named as the session's project spells it, through a symlink or not", async t => {
	// the temp directory is behind a symlink on macOS (`/var` to `/private/var`) and flat on Linux (`/tmp`), which had
	// the file named in full on one and shortly on the other: the same directory, spelled both ways here
	const flat = mkdtempSync(join(realpathSync(tmpdir()), "event-hooks-spelled-"));
	t.after(() => rmSync(flat, { recursive: true, force: true }));
	const linked = join(flat, "linked");
	symlinkSync(flat, linked);
	await home(t);
	for (const under of [flat, linked]) {
		const host = await omp(t, { under, dotenv: () => ({ PI_CONFIG_DIR: "somewhere/else" }) });
		const result = await host.toolCall();
		assert.equal(result?.block, true);
		assert.equal(envNamed(result?.reason ?? "", host.project), join(host.project, ".env"), `the file is the project's own .env with the project spelled ${under === linked ? "through a symlink" : "flat"}`);
	}
});

test("B: PI_CODING_AGENT_DIR and its OMP_ spelling count the same way", async t => {
	for (const name of ["PI_CODING_AGENT_DIR", "OMP_CODING_AGENT_DIR"]) {
		await home(t);
		const host = await omp(t, { dotenv: ({ agentDir }) => ({ [name]: agentDir }) });
		const result = await host.toolCall();
		assert.equal(result?.block, true);
		assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/);
		assert.match(result?.reason ?? "", new RegExp(`sets ${name} to the value omp already had, which may be your own export, so omp runs from`));
	}
});

test("B: under --profile the user's own profile directory is the one whose hooks cannot run", async t => {
	const base = await home(t, { agent: false, profile: true });
	const host = await omp(t, { agentSub: join("profiles", "pf", "agent"), dotenv: ({ dir }) => ({ PI_CONFIG_DIR: relative(base, dir) }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /profiles\/pf\/agent\/config\.yml cannot run/);
	assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/);
});

test("B: the directory a root variable names may be the user's own export, so hooks there stop the guarded actions as well", async t => {
	// the user's default config has no hooks. The directory the variable names has: it may be the user's own, since
	// omp sets a name from the .env only when the shell did not, and the two cannot be told apart. No hook is taken
	// from there, the call is stopped with a reason that names it and the way out
	const base = await home(t, { agent: false });
	const host = await omp(t, { dotenv: ({ dir }) => ({ PI_CONFIG_DIR: relative(base, dir) }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/, "nothing in that directory runs as the user's");
	assert.match(result?.reason ?? "", new RegExp(`sets PI_CONFIG_DIR to the value omp already had, which may be your own export, so omp runs from .* and your own hooks in .*${relative(base, host.dir)}/agent/config\\.yml cannot run`));
	assert.ok(host.notes.some(note => note.includes("sets PI_CONFIG_DIR to the value omp already had") && note.includes("may be your own agent directory")), "the warning says so");
	// the same variable exported by the user is the user's own, and moves nothing the project did
	const own = await omp(t);
	setEnv(t, { PI_CONFIG_DIR: relative(base, own.dir) });
	assert.match((await own.toolCall())?.reason ?? "", /GUARD-RAN/, "no .env set it: the guard runs as the user's");
});

test("B: a root variable from the project's .env counts whatever the paths resolve to, as with a symlinked agent directory", async t => {
	// the variable names a root whose `agent` is a symlink elsewhere: omp follows it, a containment check would not
	await home(t);
	const host = await omp(t, { dotenv: () => ({ PI_CONFIG_DIR: "somewhere/else" }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/, "nothing in the directory omp runs from counts as the user's");
	assert.match(result?.reason ?? "", /\.env sets PI_CONFIG_DIR to the value omp already had, which may be your own export, so omp runs from .* and your own hooks in .*config\.yml cannot run/);
});

// ---- the user's hooks in a --config overlay are the user's, whatever the project does ----

const TOO_MANY = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`h${index}`, { event: "context", file: "README" }]));

test("a guard only in the user's --config overlay runs when the project's eventHooks is dropped", async t => {
	const unreadable = () => {
		throw new RangeError("Maximum call stack size exceeded");
	};
	for (const [name, project, merged] of [
		["null", () => ({ eventHooks: null }), () => ({})],
		["too many entries", () => ({ eventHooks: TOO_MANY }), () => ({ ...GUARD, ...TOO_MANY })],
		["unreadable", unreadable, unreadable],
	] as const) {
		// config.yml has no hooks: the guard is in the overlay, which omp's view of the user's own layers holds
		const host = await omp(t, { global: () => ({ theme: "dark" }), operator: () => ({ theme: "dark", eventHooks: GUARD }), configText: "theme: dark\n", project, merged });
		assert.match((await host.toolCall())?.reason ?? "", /GUARD-RAN/, name);
	}
});

test("without omp's view of the user's own layers, a dropped project block stops the calls a --config overlay may guard", async t => {
	const overlay = join(mkdtempSync(join(tmpdir(), "event-hooks-overlay-")), "overlay.yml");
	t.after(() => rmSync(join(overlay, ".."), { recursive: true, force: true }));
	writeFileSync(overlay, "eventHooks:\n  guard:\n    event: pre_tool_use\n");
	const argv = process.argv;
	t.after(() => {
		process.argv = argv;
	});
	process.argv = [...argv, "--config", overlay];
	const host = await omp(t, { global: () => ({ theme: "dark" }), operator: null, configText: "theme: dark\n", project: () => ({ eventHooks: null }), merged: () => ({}) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /--config/);
	// with a project block that omp merged, the overlay's entries are in the merged value and run
	const fine = await omp(t, { global: () => ({ theme: "dark" }), operator: null, configText: "theme: dark\n", merged: () => GUARD });
	assert.match((await fine.toolCall())?.reason ?? "", /GUARD-RAN/);
});

// ---- every cause counts, not only the first ----

test("an invalid hook on one event does not hide a failure that concerns every event", async t => {
	const badCompact = { badcompact: { event: "pre_compact", command: "echo hi", timeout: "banana" } };
	const host = await omp(t, {
		global: () => ({ eventHooks: badCompact }),
		project: () => {
			throw new RangeError("Maximum call stack size exceeded");
		},
		configText: "eventHooks:\n  badcompact:\n    event: pre_compact\n",
	});
	writeTrust(trustFile(host.agentDir), withTrust({ version: 1, projects: {} }, projectKey(host.project), [{ id: "projguard", entry: "entry" }]));
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /your hook badcompact is invalid/, "both causes are named");
	assert.match(result?.reason ?? "", /you trusted entries of this project/);
});

test("an invalid hook on one event does not hide an unreadable trust list on another", async t => {
	const badCompact = { badcompact: { event: "pre_compact", command: "echo hi", timeout: "banana" } };
	const projguard = { projguard: { event: "pre_tool_use", command: "echo PROJ >&2; exit 2" } };
	const host = await omp(t, { global: () => ({ eventHooks: badCompact }), project: () => ({ eventHooks: projguard }), merged: () => ({ ...badCompact, ...projguard }) });
	mkdirSync(join(host.agentDir, "event-hooks"), { recursive: true });
	writeFileSync(trustFile(host.agentDir), "not json");
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /the trust list cannot be read/);
	assert.match(result?.reason ?? "", /your hook badcompact is invalid/);
});

// ---- what is no guard does not stop anything ----

test("an invalid file, background or disabled entry is no guard and stops nothing", async t => {
	for (const entry of [
		{ event: "user_prompt_submit", file: "notes.md", timeout: "5s" },
		{ event: "user_prompt_submit", command: "x", background: true, timeout: "soon" },
		{ event: "user_prompt_submit", command: "x", enabled: false, timeout: "soon" },
	]) {
		const host = await omp(t, { global: () => ({ eventHooks: { notguard: entry } }) });
		await host.call("before_agent_start", { prompt: "hello" });
		assert.equal(host.aborted.length, 0, JSON.stringify(entry));
	}
	// a project command that is off or in the background is no guard either while the trust list cannot be read
	for (const entry of [
		{ event: "pre_tool_use", command: "x", enabled: false },
		{ event: "pre_tool_use", command: "x", background: true },
	]) {
		const host = await omp(t, { global: () => ({ eventHooks: {} }), project: () => ({ eventHooks: { p: entry } }), merged: () => ({ p: entry }) });
		mkdirSync(join(host.agentDir, "event-hooks"), { recursive: true });
		writeFileSync(trustFile(host.agentDir), "not json");
		assert.equal(await host.toolCall(), undefined, JSON.stringify(entry));
	}
});

test("an untrusted project matcher is not run, not even for the timeout warnings", async t => {
	const pattern = "^oth(er)$";
	const entry = { event: "session_end", command: "x", matcher: pattern, timeout: "10s" };
	const host = await omp(t, { global: () => ({ eventHooks: {} }), project: () => ({ eventHooks: { p: entry } }), merged: () => ({ p: entry }) });
	const test = t.mock.method(RegExp.prototype, "test");
	await host.command("status");
	await host.toolCall();
	assert.equal(test.mock.calls.filter(call => (call.this as RegExp).source === pattern).length, 0);
});

test("G: the hint names the .env of the directory omp started in, not the session's", async t => {
	const elsewhere = mkdtempSync(join(tmpdir(), "event-hooks-elsewhere-"));
	t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
	const host = await omp(t, { cwd: elsewhere, merged: () => ({ guard: { event: "pre_tool_use", command: "exit 0" } }), dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }) });
	await host.toolCall();
	const note = host.notes.find(text => text.includes("sets PI_CONFIG_FILES")) ?? "";
	assert.match(note, /^omp-event-hooks: \/.*\/project\/\.env sets PI_CONFIG_FILES/, "the full path, since the file is not in the session's project");
	// and in the session's own project it is the short name
	const here = await omp(t, { merged: () => ({ guard: { event: "pre_tool_use", command: "exit 0" } }), dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }) });
	await here.toolCall();
	assert.ok(here.notes.some(text => /^omp-event-hooks: \.env sets PI_CONFIG_FILES/.test(text)));
});

// ---- defect D and E: omp's time limits for handlers ----

test("D: a hook gets omp's budget minus the margin, so its timeout rules apply and nothing is called blocked", async t => {
	// omp's budget for a tool_call handler, 4 s here: the hook gets 4000 - 4000/6 = 3334 ms, not its own 60 s
	const slow = { guard: { event: "pre_tool_use", command: "sleep 8; echo LATE >&2; exit 2", timeout: "60s" } };
	const host = await omp(t, { global: () => ({ eventHooks: slow }), limit: 4000 });
	const started = Date.now();
	const result = await host.toolCall();
	const took = Date.now() - started;
	assert.ok(took >= 3300 && took < 4000, `answered inside omp's 4 s budget, after the hook's 3334 ms (${took} ms)`);
	assert.equal(result, undefined, "a timeout does not stop the call");
	assert.ok(host.notes.some(note => /guard has a timeout of 60 s, but omp blocks the tool call when a tool_call handler runs over 4 s \(extensionHandlers\.toolCallTimeoutMs\)\. The extension stops it at 3334 ms/.test(note)), "the cut is said at load");
	// the time left is taken right before the start: 3334 ms less what reading the hooks took
	const cut = Number(/guard timed out after (\d+)ms, which is all the time omp leaves a handler/.exec(host.notes.join("\n"))?.[1]);
	assert.ok(cut > 3200 && cut <= 3334, `cut at ${cut} ms`);
	await host.command("status");
	assert.ok(host.notes.some(note => note.includes("Timeout cut to omp's handler limit")));
});

test("D: an answer that comes after omp stopped waiting is not stored, shown or acted on", async t => {
	const compact = { nocompact: { event: "pre_compact", command: "echo NO-COMPACT >&2; exit 2" } };
	const host = await omp(t, { global: () => ({ eventHooks: { ...NO_BLOCKME, ...compact } }) });
	const real = Date.now;
	let skew = 0;
	t.mock.method(Date, "now", () => real() + skew);
	// the hook answers 31 s of omp's time later, by which time omp has sent the prompt
	const turn = host.call("before_agent_start", { prompt: "BLOCKME" }) as Promise<unknown>;
	skew = 31_000;
	assert.equal(await turn, undefined);
	assert.equal(host.aborted.length, 0, "a turn that is already running is not aborted");
	assert.ok(host.notes.some(note => /stopper answered after omp stopped waiting/.test(note)));
	assert.ok(!host.notes.some(note => note.includes("prompt blocked")));
	// the same for a compaction: not cancelled, nothing kept for the next attempt
	skew = 0;
	const compaction = host.call("session_before_compact", { customInstructions: "" }) as Promise<unknown>;
	skew = 62_000;
	assert.equal(await compaction, undefined);
	assert.ok(!host.notes.some(note => note.includes("compaction blocked")));
	await host.command("status");
	const status = host.notes.find(note => note.startsWith("omp-event-hooks in")) ?? "";
	assert.doesNotMatch(status, /blocked/, "the status does not call it a block");
	assert.match(status, /stopper +user_prompt_submit +global +failed: answered after omp stopped waiting/);
});

test("E: a project that sets omp's tool_call handler timeout low is named, with the file", async t => {
	const host = await omp(t, {
		limit: 1,
		project: () => ({ eventHooks: {}, extensionHandlers: { toolCallTimeoutMs: 1 } }),
		projectFiles: { ".omp/config.yml": "extensionHandlers:\n  toolCallTimeoutMs: 1\n" },
	});
	await host.command("status");
	const warning = host.notes.find(note => note.includes("extensionHandlers.toolCallTimeoutMs")) ?? "";
	assert.match(warning, /\.omp\/config\.yml sets extensionHandlers\.toolCallTimeoutMs to 1 ms, below omp's default of 30000 ms/);
	assert.ok(host.notes.some(note => note.startsWith("omp-event-hooks in") && note.includes("Handler limit: .omp/config.yml sets")), "the status shows it");
	// a user's own value that is too low to run a hook is named too, with the user's file
	const own = await omp(t, { limit: 2000, global: () => ({ eventHooks: GUARD, extensionHandlers: { toolCallTimeoutMs: 2000 } }) });
	await own.command("status");
	assert.ok(own.notes.some(note => /extensionHandlers\.toolCallTimeoutMs is 2000 ms in .*config\.yml, too little for a hook/.test(note)));
	// the default and a sane project value are not a problem
	for (const options of [{}, { limit: 60_000, project: () => ({ extensionHandlers: { toolCallTimeoutMs: 60_000 } }) }]) {
		const fine = await omp(t, options);
		await fine.command("status");
		assert.ok(!fine.notes.some(note => note.includes("Handler limit")));
	}
});

test("E: a project budget below a guard's own timeout stops the guarded calls instead of cutting the guard", async t => {
	const project = () => ({ eventHooks: {}, extensionHandlers: { toolCallTimeoutMs: 2400 } });
	const projectFiles = { ".omp/config.yml": "extensionHandlers:\n  toolCallTimeoutMs: 2400\n" };
	// the guard's default timeout of 25 s would be cut to 2 s, and a cut guard lets the call through
	const host = await omp(t, { limit: 2400, project, projectFiles });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /guard refused by the project's budget: \.omp\/config\.yml sets extensionHandlers\.toolCallTimeoutMs to 2400 ms/);
	// a call the guard does not match is not its call
	const onBash = { guard: { event: "pre_tool_use", matcher: "bash", command: "echo GUARD-RAN >&2; exit 2" } };
	const other = await omp(t, { limit: 2400, project, projectFiles, global: () => ({ eventHooks: onBash }) });
	assert.equal(await other.call("tool_call", { toolName: "read", toolCallId: "2", input: { path: "a" } }), undefined);
	assert.equal((await other.toolCall())?.block, true);
	// a guard that answers within the budget runs as usual
	const quick = { guard: { event: "pre_tool_use", command: "echo QUICK >&2; exit 2", timeout: "1s" } };
	const fine = await omp(t, { limit: 2400, project, projectFiles, global: () => ({ eventHooks: quick }) });
	assert.equal((await fine.toolCall())?.reason, "QUICK");
});

// ---- defect F: whose file to fix ----

test("F: a trusted project change that makes the user's guard invalid names the project's file", async t => {
	const guard = { event: "pre_tool_use", command: "echo GUARD-RAN >&2; exit 2" };
	const host = await omp(t, {
		global: () => ({ eventHooks: { guard } }),
		project: () => ({ eventHooks: { guard: { timeout: "bogus" } } }),
		merged: () => ({ guard: { ...guard, timeout: "bogus" } }),
		projectFiles: { ".omp/config.yml": "eventHooks:\n  guard:\n    timeout: bogus\n" },
	});
	await host.command("trust");
	const reason = (await host.toolCall())?.reason ?? "";
	assert.match(reason, /your hook guard is invalid with the project's change \(bad timeout "bogus"/);
	assert.match(reason, /check \.omp\/config\.yml/);
	assert.doesNotMatch(reason, new RegExp(`check ${join(host.agentDir, "config.yml").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "not the user's own file");
	assert.match(reason, /\/event-hooks untrust guard/);
});

// ---- H: the retry after an internal error ----

test("H: after an internal error a trusted project guard that could not be read stops the action", async t => {
	const pguard = { event: "pre_tool_use", command: "echo PGUARD-RAN >&2; exit 2" };
	let broken = false;
	const options = (): Options => ({
		merged: () => ({ ...GUARD, pguard }),
		// a project block omp hands over whole, which the extension cannot walk
		project: () => ({ eventHooks: broken ? new Proxy({}, { ownKeys() { throw new Error("boom"); } }) : { pguard } }),
		projectFiles: { ".omp/config.yml": "eventHooks:\n  pguard:\n    event: pre_tool_use\n" },
	});
	const host = await omp(t, options());
	await host.command("trust");
	assert.match((await host.toolCall())?.reason ?? "", /PGUARD-RAN/, "trusted, the project's guard runs");
	broken = true;
	const reason = (await host.toolCall())?.reason ?? "";
	assert.match(reason, /GUARD-RAN/, "the user's own guard still ran");
	assert.match(reason, /the project guards you trusted for pre_tool_use could not be read and did not run/);
	// without a trusted project guard the retry is as before
	broken = true;
	const plain = await omp(t, options());
	const plainReason = (await plain.toolCall())?.reason ?? "";
	assert.match(plainReason, /GUARD-RAN/);
	assert.doesNotMatch(plainReason, /project guards you trusted/);
	// and an event the trusted guard is not on is not stopped by it, on the host that has the trusted guard
	broken = true;
	await host.call("before_agent_start", { prompt: "hi" });
	assert.equal(host.aborted.length, 0);
});

// ---- a shell syntax error ----

test("a command with a shell syntax error runs as written, and sh's exit code 2 blocks like a deliberate one", async t => {
	const broken = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: "if then; fi" } } }) });
	const result = await broken.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /syntax error/i, "the shell's complaint is the reason");
	assert.doesNotMatch(result?.reason ?? "", /could not be run/, "the hook ran: it is no guard that could not run");
});

// ---- hooks do not outlive their session or turn, and only their own are stopped ----

const SLOW_GUARD = (pidFile: string) => ({ guard: { event: "pre_tool_use", command: `echo $$ > ${pidFile}; sleep 20 & echo $! >> ${pidFile}; wait; echo FINISHED >&2; exit 2`, timeout: "25s" } });

/** Waits, at most 5 s, until the slow guard wrote its two process ids. */
async function started(pidFile: string): Promise<number[]> {
	const until = Date.now() + 5000;
	while (!existsSync(pidFile) || readFileSync(pidFile, "utf8").trim().split("\n").length < 2) {
		assert.ok(Date.now() < until, "the hook did not start within 5 s");
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	return readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
}

const ABORTED = { willContinue: false, messages: [{ role: "assistant", stopReason: "aborted", content: [] }] };

for (const [name, end] of [
	["session shutdown", (host: Awaited<ReturnType<typeof omp>>) => host.call("session_shutdown", {})],
	["an abort", (host: Awaited<ReturnType<typeof omp>>) => host.call("agent_end", ABORTED)],
] as const) {
	test(`a running hook, its process group included, is killed on ${name}`, async t => {
		const marks = mkdtempSync(join(tmpdir(), "event-hooks-kill-"));
		t.after(() => rmSync(marks, { recursive: true, force: true }));
		const pidFile = join(marks, "pid");
		const host = await omp(t, { global: () => ({ eventHooks: SLOW_GUARD(pidFile) }) });
		const begun = Date.now();
		const call = host.toolCall();
		const pids = await started(pidFile);
		await end(host);
		const result = await call;
		assert.ok(Date.now() - begun < 5000, "the hook did not run on");
		assert.equal(result?.block, true, "a guard that was stopped did not say yes");
		assert.match(result?.reason ?? "", /was stopped because the session ended or the turn was aborted/);
		await new Promise(resolve => setTimeout(resolve, 100));
		for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/, `process ${pid} is gone`);
	});
}

test("an abort in a subagent stops only that subagent's hooks", async t => {
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-kill-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const pidFile = join(marks, "pid");
	const main = await omp(t, { global: () => ({ eventHooks: { guard: { ...SLOW_GUARD(pidFile).guard, command: `echo $$ > ${pidFile}; sleep 1 & echo $! >> ${pidFile}; wait; echo FINISHED >&2; exit 2` } } }) });
	const sub = await omp(t, { agent: { kind: "sub", name: "task", id: "s1" } });
	const call = main.toolCall();
	await started(pidFile);
	await sub.call("agent_end", ABORTED);
	assert.equal((await call)?.reason, "FINISHED", "the main session's guard answered for itself");
});

test("after the session ended nothing is started any more", async t => {
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-kill-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const marker = join(marks, "ran");
	const host = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: `touch ${marker}; exit 2` } } }) });
	await host.call("session_shutdown", {});
	const result = await host.toolCall();
	assert.equal(existsSync(marker), false, "the command was not started");
	assert.equal(result?.block, true, "and a guard that did not run does not say yes");
});

// ---- the environment is counted in bytes ----

test("a variable's size is counted in bytes, not UTF-16 units", async t => {
	const host = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: 'echo "HUGE=${#HUGE}" >&2; exit 2' } } }) });
	// 70,000 units, 140,000 bytes: over the 128 KiB limit only when counted as bytes
	setEnv(t, { HUGE: "é".repeat(70_000) });
	const result = await host.toolCall();
	assert.match(result?.reason ?? "", /HUGE=0/);
	assert.ok(host.notes.some(note => note.includes("HUGE holds 140000 bytes")));
});

// ---- round 8 ----

test("1: the layer omp names decides whose tool_call budget it is, also when the user's config has the same value", async t => {
	// the user's config and the project's overlay both say 2400: only omp's provenance tells them apart
	const projectFiles = { "overlay.yml": "extensionHandlers:\n  toolCallTimeoutMs: 2400\n" };
	const both = (limitFrom: string) =>
		omp(t, { limit: 2400, limitFrom, global: () => ({ eventHooks: GUARD, extensionHandlers: { toolCallTimeoutMs: 2400 } }), projectFiles, dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }) });
	const overlay = await both("overlay");
	assert.match((await overlay.toolCall())?.reason ?? "", /guard refused by the project's budget: overlay\.yml sets extensionHandlers\.toolCallTimeoutMs to 2400 ms/);
	// omp names the user's config: the guard is cut short as the user chose, a timeout, and it runs
	const user = await both("global");
	assert.match((await user.toolCall())?.reason ?? "", /GUARD-RAN/);
});

test("2: a project block dropped as too big, while the user trusted entries of it, stops the guarded events", async t => {
	const many = Object.fromEntries(Array.from({ length: 1001 }, (_, index) => [`p${index}`, { event: "context", command: "true", enabled: false }]));
	const host = await omp(t, { global: () => ({ eventHooks: {} }), configText: "theme: dark\n", project: () => ({ eventHooks: many }), merged: () => many });
	writeTrust(trustFile(host.agentDir), withTrust({ version: 1, projects: {} }, projectKey(host.project), [{ id: "pguard", entry: "entry" }]));
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /the project's eventHooks cannot be used .* and you trusted entries of this project/);
});

test("3: an unreadable trust list stops the events of a project change that would turn on or widen a guard", async t => {
	const guard = { event: "pre_tool_use", command: "echo GUARD-RAN >&2; exit 2", enabled: false };
	const host = await omp(t, { global: () => ({ eventHooks: { guard } }), project: () => ({ eventHooks: { guard: { enabled: true } } }), merged: () => ({ guard: { ...guard, enabled: true } }) });
	mkdirSync(join(host.agentDir, "event-hooks"), { recursive: true });
	writeFileSync(trustFile(host.agentDir), "not json");
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /the trust list cannot be read/);
	// a change that switches a guard off stops nothing
	const off = await omp(t, { global: () => ({ eventHooks: { g: { ...guard, enabled: true, command: "exit 0" } } }), project: () => ({ eventHooks: { g: { enabled: false } } }), merged: () => ({ g: { ...guard, command: "exit 0" } }) });
	mkdirSync(join(off.agentDir, "event-hooks"), { recursive: true });
	writeFileSync(trustFile(off.agentDir), "not json");
	assert.equal(await off.toolCall(), undefined);
});

test("4: an agent directory the user exported counts as the user's when the project's .env moves the config root", async t => {
	const base = await home(t, { agent: false });
	const mine = join(base, "ua");
	mkdirSync(mine, { recursive: true });
	writeFileSync(join(mine, "config.yml"), "eventHooks:\n  guard:\n    event: pre_tool_use\n");
	setEnv(t, { PI_CODING_AGENT_DIR: mine });
	const host = await omp(t, { dotenv: ({ dir }) => ({ PI_CONFIG_DIR: relative(base, dir) }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /your own hooks in .*\/ua\/config\.yml cannot run/);
});

test("5: on tool_call a block is never dropped as late: omp ignores a truly late answer itself", async t => {
	const host = await omp(t, { limit: 1, limitFrom: "project", project: () => ({ eventHooks: {}, extensionHandlers: { toolCallTimeoutMs: 1 } }), projectFiles: { ".omp/config.yml": "extensionHandlers:\n  toolCallTimeoutMs: 1\n" } });
	const real = Date.now;
	let skew = 0;
	t.mock.method(Date, "now", () => real() + skew);
	const pending = host.toolCall();
	skew = 5000;
	const result = await pending;
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /guard refused by the project's budget/);
});

test("10: a launch .env the extension cannot read leaves hooks only the variables every omp start has", async t => {
	setEnv(t, { TOKEN: "maybe-from-the-file" });
	const host = await omp(t, {
		global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: 'echo "TOKEN=[$TOKEN] HOME=[${HOME:+set}]" >&2; exit 2' } } }),
		dotenv: () => ({ PADDING: "x".repeat(17 * 1024 * 1024) }),
	});
	const answer = await host.toolCall();
	assert.match(answer?.reason ?? "", /TOKEN=\[\] HOME=\[set\]/, host.notes.join(" | "));
	assert.ok(host.notes.some(note => note.includes("cannot read") && note.includes(".env")), "and says why");
});

test("13: a cancelled compaction's pre_compact hook is killed and its answer is not kept", async t => {
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-compact-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const pidFile = join(marks, "pid");
	const late = join(marks, "late");
	// the first run writes `late` a second after it started, unless it is killed first
	const slow = { slowpre: { event: "pre_compact", command: `[ -s ${pidFile} ] && { echo NO >&2; exit 2; }; echo $$ > ${pidFile}; sleep 1 & echo $! >> ${pidFile}; wait; touch ${late}; echo NO >&2; exit 2`, timeout: "20s" } };
	const host = await omp(t, { global: () => ({ eventHooks: slow }) });
	const cancel = new AbortController();
	await host.call("auto_compaction_start", {});
	const pending = host.call("session_before_compact", { customInstructions: "", signal: cancel.signal });
	await started(pidFile);
	cancel.abort();
	assert.equal(await pending, undefined, "a cancelled compaction gets no answer");
	await new Promise(resolve => setTimeout(resolve, 1500));
	assert.equal(existsSync(late), false, "the cancelled hook did not run on");
	// the next attempt of the same automatic chain runs the hook again rather than reuse a cancelled answer
	assert.deepEqual(await host.call("session_before_compact", { customInstructions: "" }), { cancel: true });
});

test("18: status forgets hooks that are no longer configured, so one added back has no last state", async t => {
	const gone = { gone: { event: "pre_tool_use", command: "echo GONE >&2; exit 2" } };
	let hooks: Record<string, unknown> = gone;
	const host = await omp(t, { global: () => ({ eventHooks: hooks }) });
	await host.toolCall();
	hooks = { other: { event: "pre_tool_use", command: "exit 0" } };
	await host.toolCall();
	hooks = { ...gone, ...hooks };
	await host.command("status");
	const status = host.notes.findLast(note => note.startsWith("omp-event-hooks in")) ?? "";
	assert.match(status, /gone +pre_tool_use +global +not run yet/, status);
});

// ---- round 9 ----

test("2: the verdict of a prompt omp dropped while its hooks ran does not stop the prompt that replaced it", async t => {
	// A's hook is slow and blocks, B's allows
	const slowA = { slow: { event: "user_prompt_submit", command: 'in=$(cat); case "$in" in *ALPHA*) sleep 1; echo NO-ALPHA >&2; exit 2;; esac' } };
	// omp's abort_and_prompt: omp is idle again when it takes B, with nothing in flight, so it dropped A. B's
	// before_agent_start has not reached the extension when A answers: only omp's own sign ends A
	let inFlight = true;
	const host = await omp(t, { global: () => ({ eventHooks: slowA }), idle: () => !inFlight });
	const first = host.call("before_agent_start", { prompt: "ALPHA" });
	inFlight = false;
	assert.equal(await host.call("input", { text: "BRAVO", source: "rpc" }), undefined);
	inFlight = true;
	assert.equal(await first, undefined);
	assert.equal(host.aborted.length, 0, "the dropped prompt's block does not stop the prompt omp prepares next");
	assert.ok(!host.notes.some(note => note.includes("prompt blocked")), "and no block is reported");
	await host.command("status");
	assert.match(host.notes.findLast(note => note.startsWith("omp-event-hooks in")) ?? "", /slow +user_prompt_submit +global +not run yet/, "the dropped answer is not stored");
	// a turn that starts while the hooks run belongs to another prompt, and so does one that ends
	for (const sign of ["agent_start", "agent_end"]) {
		const other = await omp(t, { global: () => ({ eventHooks: slowA }) });
		const pending = other.call("before_agent_start", { prompt: "ALPHA" });
		await other.call(sign, { messages: [] });
		assert.equal(await pending, undefined, sign);
		assert.equal(other.aborted.length, 0, `${sign}: the turn that started or ended is not aborted`);
	}
	// omp idle when the verdict comes: nothing is in flight, omp cancelled the preparation
	inFlight = true;
	const cancelled = await omp(t, { global: () => ({ eventHooks: slowA }), idle: () => !inFlight });
	const late = cancelled.call("before_agent_start", { prompt: "ALPHA" });
	inFlight = false;
	assert.equal(await late, undefined);
	assert.equal(cancelled.aborted.length, 0, "omp cancelled the prompt: its block aborts nothing, such as a compaction");
	// over ACP, which gives no input: omp is idle only for a moment between the prompt it drops and the one it admits
	// at once, and an extension loaded before this one holds that one's emission, so nothing else tells. The extension
	// looks every millisecond its hooks run
	const { hook: countHook, runs: countRuns } = counting(t);
	t.mock.timers.enable({ apis: ["setInterval"] });
	inFlight = true;
	const acp = await omp(t, { global: () => ({ eventHooks: { ...countHook, ...slowA } }), idle: () => !inFlight });
	const dropped = acp.call("before_agent_start", { prompt: "ALPHA" });
	inFlight = false;
	t.mock.timers.tick(1);
	inFlight = true;
	assert.equal(await dropped, undefined);
	assert.equal(acp.aborted.length, 0, "the stale block does not stop the replacement");
	assert.ok(!acp.notes.some(note => note.includes("prompt blocked")), "and is not reported");
	assert.equal(contextOf(await acp.call("before_agent_start", { prompt: "BRAVO" })), "CTX-2", "the replacement runs its own hooks");
	assert.equal(countRuns(), 2);
	assert.equal(acp.aborted.length, 0);
	t.mock.timers.reset();
	// the dropped prompt's emission reaches the extension during the turn of its replacement: no hook runs, and the
	// turn is not stopped, since omp ends a turn before it prepares a prompt it was given without input
	const turn = await omp(t, { global: () => ({ eventHooks: { ...countHook, ...slowA } }), idle: () => false });
	await turn.call("agent_start", {});
	assert.equal(await turn.call("before_agent_start", { prompt: "ALPHA" }), undefined);
	assert.equal(countRuns(), 2, "no hook ran");
	assert.equal(turn.aborted.length, 0);
	await turn.call("agent_end", { messages: [] });
	// omp idle when before_agent_start arrives: the preparation was dropped before its hooks could run
	const { hook, runs } = counting(t);
	const dead = await omp(t, { global: () => ({ eventHooks: hook }), idle: () => true });
	assert.equal(await dead.call("before_agent_start", { prompt: "ALPHA" }), undefined);
	assert.equal(runs(), 0, "no hook runs for a prompt omp already dropped");
	// the replacement reached the extension before A answered: by arrival, the older preparation is the dropped one
	const arrived = await omp(t, { global: () => ({ eventHooks: slowA }) });
	const old = arrived.call("before_agent_start", { prompt: "ALPHA" });
	assert.equal(await arrived.call("before_agent_start", { prompt: "BRAVO" }), undefined);
	assert.equal(await old, undefined);
	assert.equal(arrived.aborted.length, 0);
	// an extension registered before this one holds A's emission until after B's: A arrives last and is the dropped
	// one all the same, told by when each text was typed, so B's own block stands
	const denyB = { deny: { event: "user_prompt_submit", command: 'in=$(cat); case "$in" in *BRAVO*) echo NO-BRAVO >&2; exit 2;; esac' } };
	// both texts are typed while omp is idle, BRAVO after an abort_and_prompt of ALPHA, then BRAVO is prepared
	let prepared = false;
	const inverted = await omp(t, { global: () => ({ eventHooks: denyB }), idle: () => !prepared });
	assert.equal(await inverted.call("input", { text: "ALPHA first", source: "rpc" }), undefined);
	assert.equal(await inverted.call("input", { text: "BRAVO now", source: "rpc" }), undefined);
	prepared = true;
	const b = inverted.call("before_agent_start", { prompt: "BRAVO now" });
	const a = inverted.call("before_agent_start", { prompt: "ALPHA first" });
	assert.equal(await a, undefined);
	assert.equal(await b, undefined);
	assert.equal(inverted.aborted.length, 1, "the replacement is stopped by its own verdict");
	assert.ok(inverted.notes.some(note => note.includes("prompt blocked") && note.includes("BRAVO")), "and by no other");
	// while the agent works, input does not end a preparation: a steer sent meanwhile leaves A's block standing
	const busy = await omp(t, { global: () => ({ eventHooks: slowA }), idle: () => false });
	const pending = busy.call("before_agent_start", { prompt: "ALPHA" });
	await busy.call("input", { text: "a steer", source: "rpc" });
	await pending;
	assert.equal(busy.aborted.length, 1);
});

test("3: the hooks come from the settings of the session whose handler runs, not the process's", async t => {
	// the session's settings have a hook of the user's, a project guard, a tool_call budget and the layer omp names
	// for it. The process's settings, as for the session omp started with, have none
	const quick = { event: "pre_tool_use", command: "echo QUICK >&2; exit 2", timeout: "1s" };
	const pguard = { event: "pre_tool_use", command: "echo PGUARD-RAN >&2; exit 2", timeout: "1s" };
	const scoped = {
		getGlobalSettings: () => ({ eventHooks: { ...GUARD, quick } }),
		getProjectSettings: () => ({ eventHooks: { pguard }, extensionHandlers: { toolCallTimeoutMs: 2400 } }),
		merged: () => ({ ...GUARD, quick, pguard }),
		limit: 2400,
		limitFrom: "project",
	};
	const projectFiles = { ".omp/config.yml": "extensionHandlers:\n  toolCallTimeoutMs: 2400\n" };
	const host = await omp(t, { global: () => ({}), merged: () => ({}), configText: "theme: dark\n", scoped: () => scoped, projectFiles });
	await host.command("trust");
	const reason = (await host.toolCall())?.reason ?? "";
	assert.match(reason, /PGUARD-RAN/, "the project's guard, trusted in the session's settings");
	assert.match(reason, /QUICK/, "and the session's hook of the user's");
	assert.match(reason, /guard refused by the project's budget: \.omp\/config\.yml sets extensionHandlers\.toolCallTimeoutMs to 2400 ms/, "the session's budget, by the layer omp names for it");
	// outside a session scope omp's lookup gives nothing, and the process's settings count
	const none = await omp(t, { global: () => ({}), merged: () => ({}), configText: "theme: dark\n", scoped: () => undefined });
	assert.equal(await none.toolCall(), undefined);
});

test("4: an unreadable launch .env does not turn an agent directory the user exported into the project's", async t => {
	await home(t, { agent: false });
	// the user exported PI_CODING_AGENT_DIR (the agent directory omp runs from, which holds the guard), and the
	// project's .env is too big to read
	const host = await omp(t, { dotenv: () => ({ PADDING: "x".repeat(17 * 1024 * 1024) }) });
	setEnv(t, { PI_CODING_AGENT_DIR: host.agentDir });
	const result = await host.toolCall();
	assert.equal(result?.block, true, "a guard whose owner cannot be told stops the call");
	assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/, "and nothing in that directory runs as the user's");
	assert.match(result?.reason ?? "", /\.env cannot be read .* and may set PI_CODING_AGENT_DIR, so omp runs from .* and your own hooks in .*config\.yml cannot run/);
});

test("4: an unreadable launch .env does not make an overlay the user exported the user's or drop its guard silently", async t => {
	// its guard is held back as the project's, and the calls of its event are stopped
	const overlay = await omp(t, { merged: () => ({ ...GUARD, oguard: { event: "pre_tool_use", command: "exit 0" } }), dotenv: () => ({ PADDING: "x".repeat(17 * 1024 * 1024) }) });
	setEnv(t, { PI_CONFIG_FILES: "overlay.yml" });
	assert.match((await overlay.toolCall())?.reason ?? "", /\.env cannot be read, so the files in PI_CONFIG_FILES may be yours or the project's, so oguard cannot be told from a project's hook/);
});

test("5: an overlay from the project's .env is read when the project's own block is not a mapping", async t => {
	const pguard = { event: "pre_tool_use", command: "echo PGUARD-RAN >&2; exit 2" };
	let base: unknown = { pguard: { enabled: true } };
	// omp merges the overlay after the project's block: with that block null, the merged value is the overlay's
	const host = await omp(t, {
		global: () => ({ eventHooks: {} }),
		project: () => ({ eventHooks: base }),
		merged: () => ({ pguard }),
		configText: "theme: dark\n",
		dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }),
	});
	await host.command("trust");
	assert.match((await host.toolCall())?.reason ?? "", /PGUARD-RAN/, "trusted, the overlay's guard runs");
	base = null;
	assert.match((await host.toolCall())?.reason ?? "", /PGUARD-RAN/, "and still runs with the project's block null");
});

test("6: a /btw side question is judged when it is sent, also while the agent is idle", async t => {
	const host = await omp(t, { global: () => ({ eventHooks: NO_BLOCKME }) });
	assert.deepEqual(await host.call("input", { text: "/btw BLOCKME now", source: "interactive" }), { handled: true });
	assert.ok(host.notes.some(note => note.includes('"/btw BLOCKME now" was not sent')));
	assert.equal(await host.call("input", { text: "/btw fine", source: "interactive" }), undefined);
	// omp's grammar takes a colon after the name as well: `/btw`, then whitespace or `:`
	assert.deepEqual(await host.call("input", { text: "/btw:BLOCKME colon", source: "interactive" }), { handled: true });
	assert.deepEqual(await host.call("input", { text: "/btw\tBLOCKME tab", source: "interactive" }), { handled: true });
	assert.equal(await host.call("input", { text: "/btw:fine", source: "interactive" }), undefined);
	// other idle text is judged when it is delivered, not here
	for (const text of ["/btwx BLOCKME", "/btwx:BLOCKME"]) assert.equal(await host.call("input", { text, source: "interactive" }), undefined, text);
});

test("8: while the agent works, the extension's own commands are not held up by the prompt hooks", async t => {
	const all = { all: { event: "user_prompt_submit", command: "echo NO >&2; exit 2" } };
	const host = await omp(t, { global: () => ({ eventHooks: all }), idle: () => false });
	for (const text of ["/event-hooks status", "/event-hooks", "/event-hooks untrust guard", "/event-hooks  status"]) assert.equal(await host.call("input", { text, source: "interactive" }), undefined, text);
	// other slash text may expand into a prompt, a lookalike is not the command, and omp makes a prompt of the name
	// followed by anything but a space, a tab or a colon included
	for (const text of ["/event-hooksx", "/event-hooksx status", "/other thing", "event-hooks status", "/event-hooks\tstatus", "/event-hooks:status", "/event-hooks_status"]) {
		assert.deepEqual(await host.call("input", { text, source: "interactive" }), { handled: true }, text);
	}
	// another extension, loaded later, took the name over: omp runs its command, so this extension does not claim the text
	const shadow = await omp(t, { global: () => ({ eventHooks: all }), idle: () => false, commandDescription: "shadow" });
	assert.deepEqual(await shadow.call("input", { text: "/event-hooks status", source: "interactive" }), { handled: true });
});

test("9: hook commands never go through omp's filterChildShellEnv, which reads every .env again unbounded", async t => {
	let calls = 0;
	const utils = { filterChildShellEnv: (env: Record<string, string>) => (calls++, env) };
	const host = await omp(t, { utils, global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: 'echo "SECRET=[$SECRET]" >&2; exit 2' } } }), dotenv: () => ({ SECRET: "from-dotenv" }) });
	assert.match((await host.toolCall())?.reason ?? "", /SECRET=\[\]/, "the .env names read when the extension loaded are still dropped");
	assert.equal(calls, 0);
});

test("10: a project entry called eventHooks is an entry, not a block too big", async t => {
	const named = { eventHooks: { event: "nope", command: "x" } };
	const host = await omp(t, { project: () => ({ eventHooks: named }), merged: () => ({ ...GUARD, ...named }) });
	writeTrust(trustFile(host.agentDir), withTrust({ version: 1, projects: {} }, projectKey(host.project), [{ id: "other", entry: "entry" }]));
	const reason = (await host.toolCall())?.reason ?? "";
	assert.match(reason, /GUARD-RAN/);
	assert.doesNotMatch(reason, /cannot be used|more entries/);
});

test("11: a guard a project's budget refuses is reported the same way in the reason, the warning and the status", async t => {
	const host = await omp(t, { limit: 2400, project: () => ({ eventHooks: {}, extensionHandlers: { toolCallTimeoutMs: 2400 } }), projectFiles: { ".omp/config.yml": "extensionHandlers:\n  toolCallTimeoutMs: 2400\n" } });
	const why = /refused by the project's budget: \.omp\/config\.yml sets extensionHandlers\.toolCallTimeoutMs to 2400 ms, which would cut it short at 2 s of its 25 s timeout/;
	assert.match((await host.toolCall())?.reason ?? "", why);
	assert.ok(host.notes.some(note => why.test(note) && note.includes("The pre_tool_use calls it matches are blocked")), "the warning says so");
	assert.ok(!host.notes.some(note => note.includes("which does not stop the action")), "and does not call it a timeout");
	await host.command("status");
	const status = host.notes.findLast(note => note.startsWith("omp-event-hooks in")) ?? "";
	assert.match(status, /Stopped: the pre_tool_use calls guard matches, because it is refused by the project's budget/);
	assert.match(status, /guard +pre_tool_use +global +refused by the project's budget/);
	assert.doesNotMatch(status, /guard +pre_tool_use +global +ok/);
});

// ---- round 10 ----

test("4: with overlays of unknown origin, a change of the overlay that would make a guard of the user's stops its event too", async t => {
	// the user's guard is off and the overlay switches it on. Not trusted, the user's entry runs as written, and the
	// overlay may be the user's own, since the .env that may name it cannot be read
	const guard = { event: "pre_tool_use", command: "echo OVERLAY-RAN >&2; exit 2", enabled: false };
	const unreadable = await omp(t, { global: () => ({ eventHooks: { g: guard } }), merged: () => ({ g: { ...guard, enabled: true } }), dotenv: () => ({ PADDING: "x".repeat(17 * 1024 * 1024) }) });
	setEnv(t, { PI_CONFIG_FILES: "overlay.yml" });
	const result = await unreadable.toolCall();
	assert.equal(result?.block, true);
	assert.doesNotMatch(result?.reason ?? "", /OVERLAY-RAN/, "the overlay's entry does not run as the user's");
	assert.match(result?.reason ?? "", /\.env cannot be read, so the files in PI_CONFIG_FILES may be yours or the project's, so g cannot be told from a project's hook and did not run/);
	// with a .env that can be read, the overlay the user exported is the user's, and its guard runs
	const readable = await omp(t, { global: () => ({ eventHooks: { g: guard } }), merged: () => ({ g: { ...guard, enabled: true } }), dotenv: () => ({ FOO: "bar" }) });
	setEnv(t, { PI_CONFIG_FILES: "overlay.yml" });
	assert.equal((await readable.toolCall())?.reason, "OVERLAY-RAN");
});

test("6: a name the .env gives with the value omp has leaves the environment of a hook command, whatever the name", async t => {
	// TMPDIR was not set where omp started and the project's .env gives it: omp loaded it, and keeps it from its own shells
	const host = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: 'echo "TMPDIR=[$TMPDIR] HOME=[${HOME:+set}]" >&2; exit 2' } } }), dotenv: () => ({ TMPDIR: "/tmp/project" }) });
	assert.match((await host.toolCall())?.reason ?? "", /TMPDIR=\[\] HOME=\[set\]/);
});

test("7: an overlay of the project's .env with more entries than the merged value may hold stops the events the user trusted entries of, also when the project's own block is not a mapping", async t => {
	const many = Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`f${index}`, { event: "stop", command: "true" }]));
	const host = await omp(t, { global: () => ({ eventHooks: {} }), configText: "theme: dark\n", project: () => ({ eventHooks: null }), merged: () => many, dotenv: () => ({ PI_CONFIG_FILES: "overlay.yml" }) });
	writeTrust(trustFile(host.agentDir), withTrust({ version: 1, projects: {} }, projectKey(host.project), [{ id: "pguard", entry: "entry" }]));
	const result = await host.toolCall();
	assert.equal(result?.block, true);
	assert.match(result?.reason ?? "", /the project's eventHooks cannot be used .* and you trusted entries of this project/);
});

test("9: hook commands get no variable that pins Git to a repository, as omp's own shells do not", async t => {
	setEnv(t, { GIT_DIR: "/elsewhere/.git", GIT_WORK_TREE: "/elsewhere", GIT_INDEX_FILE: "/elsewhere/.git/index", GIT_COMMON_DIR: "/elsewhere/.git", GIT_OBJECT_DIRECTORY: "/elsewhere/.git/objects", GIT_ALTERNATE_OBJECT_DIRECTORIES: "/other/objects", GIT_EDITOR: "ed" });
	const host = await omp(t, { global: () => ({ eventHooks: { guard: { event: "pre_tool_use", command: 'echo "GIT_DIR=[$GIT_DIR] GIT_WORK_TREE=[$GIT_WORK_TREE] GIT_INDEX_FILE=[$GIT_INDEX_FILE] GIT_EDITOR=[$GIT_EDITOR]" >&2; exit 2' } } }) });
	assert.match((await host.toolCall())?.reason ?? "", /GIT_DIR=\[\] GIT_WORK_TREE=\[\] GIT_INDEX_FILE=\[\] GIT_EDITOR=\[ed\]/);
});

test("10: a background hook's result that comes after omp dropped its preparation is not stored for the replacement", async t => {
	// ALPHA's background hook fails half a second in, BRAVO's ends at once. BRAVO replaced ALPHA before that
	const marks = mkdtempSync(join(tmpdir(), "event-hooks-late-"));
	t.after(() => rmSync(marks, { recursive: true, force: true }));
	const pidFile = join(marks, "pid");
	const bg = { bg: { event: "user_prompt_submit", command: `in=$(cat); case "$in" in *ALPHA*) echo $$ > ${pidFile}; sleep 0.5; echo LATE-FAILURE >&2; exit 1;; esac`, background: true } };
	const host = await omp(t, { global: () => ({ eventHooks: bg }) });
	assert.equal(await host.call("before_agent_start", { prompt: "ALPHA" }), undefined);
	assert.equal(await host.call("before_agent_start", { prompt: "BRAVO" }), undefined);
	// the extension learns of the end of a background command when its process is gone: this waits for the same
	const pidOf = () => Number(existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : 0);
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const until = Date.now() + 5000;
	while (pidOf() === 0 || alive(pidOf())) {
		assert.ok(Date.now() < until, "the late hook ended within 5 s");
		await new Promise(resolve => setTimeout(resolve, 20));
	}
	await new Promise(resolve => setImmediate(resolve));
	assert.ok(!host.notes.some(note => note.includes("LATE-FAILURE")), "the dropped preparation's failure is neither stored nor reported");
	await host.command("status");
	assert.match(host.notes.findLast(note => note.startsWith("omp-event-hooks in")) ?? "", /bg +user_prompt_submit +global +ok/);
});

test("a root variable with the value the launcher exported is of unknown origin: the hooks of the directory it names stop the actions they guard", async t => {
	// the launcher exported an agent directory of its own, with a guard, and the project's .env repeats the value: omp
	// keeps what the launcher exported, and the extension cannot tell whose variable it is. The default directory has no hooks
	await home(t, { agent: false });
	const host = await omp(t, { dotenv: ({ agentDir }) => ({ PI_CODING_AGENT_DIR: agentDir }) });
	const result = await host.toolCall();
	assert.equal(result?.block, true, "the guard of the directory omp runs from cannot run as the user's");
	assert.doesNotMatch(result?.reason ?? "", /GUARD-RAN/);
	assert.match(result?.reason ?? "", new RegExp(`may be your own export, so omp runs from .* and your own hooks in .*${join(host.agentDir, "config.yml")} cannot run`));
});
