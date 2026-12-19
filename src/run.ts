// Runs the hooks of one event and combines what they say. No omp imports: index.ts passes in what touches the
// system, so the tests pass fakes.
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { CommandOptions, CommandResult } from "./command.ts";
import { type Hook, isPattern } from "./config.ts";
import type { Opened } from "./files.ts";
import { type Reply, interpret } from "./interpret.ts";

/** Longest text one hook may add to the model's input. A longer output is dropped with a warning rather than cut. */
export const MAX_CONTEXT_CHARS = 64 * 1024;

export interface Deps {
	cwd: string;
	home: string;
	/** The project directory with symlinks resolved: a project's file needs no trust only inside it. */
	root: string;
	/** The path with every symlink resolved. Throws when it does not exist. */
	realpath(path: string): string;
	/** Opens `path` once and, when `allow` accepts the real path of what was opened, reads it from that descriptor. */
	readFile(path: string, allow: (opened: string | undefined) => boolean): Promise<Opened | undefined>;
	/** Whether the user trusted `text`, a project entry followed by the path its file resolves to, for `id`. */
	trusts(id: string, text: string): boolean;
	run(command: string, options: CommandOptions): Promise<CommandResult>;
	/** The environment a hook command starts from, omp's own when not given. */
	env?: () => Readonly<Record<string, string | undefined>>;
	/** Variables a hook command does not get, such as those a project's `.env` set for omp. */
	unset?: readonly string[];
	/**
	 * Milliseconds left of omp's budget for the handler that runs these hooks. A foreground hook is stopped when it
	 * runs out, so the extension answers before omp stops waiting and goes on without it.
	 */
	remaining?: () => number;
	/** Ends the foreground commands of the owner that runs these hooks, its session or its turn, and starts no more. */
	signal?: AbortSignal;
}

/** `refused`: a guard the extension did not run because a setting of the project's would cut it short, see limits.ts. */
export type State = "ok" | "empty" | "blocked" | "disabled" | "untrusted" | "failed" | "started" | "refused";

export interface Outcome {
	id: string;
	state: State;
	/** Why it failed or blocked, or how many characters it added. */
	detail?: string;
}

export interface HookRun {
	hook: Hook;
	outcome: Outcome;
	reply: Reply;
	/**
	 * The extension could not run the hook at all: the shell did not start or its input could not be written. Unlike
	 * a timeout or an exit code, this is no verdict of the hook's, and a guard that could not run blocks its action.
	 */
	notRun?: true;
}

/** A command the extension could not run. */
function notRun(hook: Hook, detail: string): HookRun {
	return { hook, reply: { failure: detail }, outcome: { id: hook.id, state: "failed", detail }, notRun: true };
}

/** `~` and `~/…` from the home directory, a relative path from the project directory. */
export function expandPath(file: string, home: string, cwd: string): string {
	if (file === "~") return home;
	if (file.startsWith("~/")) return join(home, file.slice(2));
	return isAbsolute(file) ? file : resolve(cwd, file);
}

/**
 * Whether `path` lies inside the project directory and outside every `.git` directory in it. A repository's
 * `.git/config` can hold a token in a remote URL, and nothing a hook legitimately needs is in there.
 */
export function inside(path: string, root: string): boolean {
	const rel = relative(root, path);
	if (rel === "") return true;
	const parts = rel.split(sep);
	return parts[0] !== ".." && !isAbsolute(rel) && !parts.includes(".git");
}

/**
 * Where a hook's file really is, symlinks resolved, and whether that is inside the project directory. A file that
 * does not exist is judged by its path, and reading it fails anyway.
 */
export function locate(file: string, deps: Pick<Deps, "home" | "cwd" | "root" | "realpath">): { path: string; inside: boolean } {
	const path = expandPath(file, deps.home, deps.cwd);
	let real: string;
	try {
		real = deps.realpath(path);
	} catch {
		real = path;
	}
	return { path: real, inside: inside(real, deps.root) };
}

/**
 * The text trust is given for: the project's entry, and for a file outside the project also the path it resolves
 * to, so a symlink that later points elsewhere, as after a `git pull`, needs trust again.
 */
export function trustText(entry: string, file: string | undefined, deps: Pick<Deps, "home" | "cwd" | "root" | "realpath">): string {
	if (file === undefined) return entry;
	const { path, inside } = locate(file, deps);
	return inside ? entry : `${entry}\0${path}`;
}

/**
 * Whether a hook waits for trust: a project command the user has not trusted, a project file outside the project
 * directory, such as `~/.ssh/id_ed25519` or `../other/secret`, or a project hook whose matcher is a regular
 * expression, which is not run before the user has seen it. For a file this is the check before opening it: the read
 * checks again on what it opened.
 */
export function heldBack(hook: Hook, deps: Pick<Deps, "home" | "cwd" | "root" | "realpath">): boolean {
	if (hook.trusted) return false;
	if (hook.matcher !== undefined && isPattern(hook.matcher)) return true;
	return hook.file === undefined || !locate(hook.file, deps).inside;
}

/**
 * Whether the file a hook opened may reach the model: always for the user's own hook, and for a project's when what
 * was opened lies inside the project, or when the user trusted the entry with this very path.
 */
function mayRead(hook: Hook, opened: string | undefined, deps: Deps): "yes" | "untrusted" | "unknown" {
	if (hook.projectEntry === undefined) return "yes";
	if (opened === undefined) return "unknown";
	if (inside(opened, deps.root)) return "yes";
	return deps.trusts(hook.id, `${hook.projectEntry}\0${opened}`) ? "yes" : "untrusted";
}

function duration(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The outcome that goes with a reply, with an oversized context dropped. */
function settle(hook: Hook, reply: Reply): HookRun {
	if (reply.context !== undefined && reply.context.length > MAX_CONTEXT_CHARS) {
		const { context, ...rest } = reply;
		const failure = `gave ${context.length} characters, more than ${MAX_CONTEXT_CHARS}`;
		return { hook, reply: { ...rest, failure }, outcome: { id: hook.id, state: "failed", detail: failure } };
	}
	if (reply.failure !== undefined) return { hook, reply, outcome: { id: hook.id, state: "failed", detail: reply.failure } };
	if (reply.block !== undefined) {
		return { hook, reply, outcome: { id: hook.id, state: "blocked", ...(reply.block.trim() ? { detail: reply.block.trim() } : {}) } };
	}
	if (reply.context !== undefined && reply.context.trim() !== "") {
		return { hook, reply, outcome: { id: hook.id, state: "ok", detail: `${reply.context.trimEnd().length} characters` } };
	}
	return { hook, reply, outcome: { id: hook.id, state: hook.file !== undefined ? "empty" : "ok" } };
}

async function runOne(
	hook: Hook,
	input: Readonly<Record<string, unknown>>,
	deps: Deps,
	onBackground: (run: HookRun) => void,
): Promise<HookRun> {
	if (!hook.enabled) return { hook, reply: {}, outcome: { id: hook.id, state: "disabled" } };
	if (heldBack(hook, deps)) return { hook, reply: {}, outcome: { id: hook.id, state: "untrusted" } };
	if (hook.file !== undefined) {
		let opened: Opened | undefined;
		let verdict = "yes" as ReturnType<typeof mayRead>;
		try {
			// opened once: what decides is the path of the file that was opened, before it is read, not a second lookup
			opened = await deps.readFile(expandPath(hook.file, deps.home, deps.cwd), path => (verdict = mayRead(hook, path, deps)) === "yes");
		} catch (error) {
			return settle(hook, { failure: errorText(error) });
		}
		if (verdict === "untrusted") return { hook, reply: {}, outcome: { id: hook.id, state: "untrusted" } };
		if (verdict === "unknown" || opened === undefined) return settle(hook, { failure: "not read: this system cannot tell which file was opened" });
		return settle(hook, { context: opened.text });
	}
	let options: CommandOptions;
	try {
		options = {
			cwd: deps.cwd,
			timeout: hook.timeout,
			stdin: JSON.stringify(input),
			env: { OMP_PROJECT_DIR: deps.cwd, CLAUDE_PROJECT_DIR: deps.cwd },
			...(deps.env !== undefined ? { base: deps.env() } : {}),
			...(deps.unset !== undefined ? { unset: deps.unset } : {}),
		};
	} catch (error) {
		return notRun(hook, `could not be given its input: ${errorText(error)}`);
	}
	const run = async (): Promise<HookRun> => {
		try {
			// a foreground hook never runs past omp's budget for the handler, whatever its own timeout says. The time left
			// is taken right before the start, and nothing starts once it is gone: that counts as a timeout
			const left = hook.background ? undefined : deps.remaining?.();
			if (left !== undefined && left <= 0) return settle(hook, { failure: "was not started: omp's time for the handler was used up" });
			const capped = left !== undefined && (hook.timeout === undefined || left < hook.timeout);
			const timeout = capped ? left : hook.timeout;
			const result = await deps.run(hook.command ?? "", {
				...options,
				...(timeout !== undefined ? { timeout } : {}),
				...(!hook.background && deps.signal ? { signal: deps.signal } : {}),
			});
			if (result.error !== undefined) return notRun(hook, `could not be started: ${result.error}`);
			if (result.stopped) return notRun(hook, "was stopped because the session ended or the turn was aborted");
			const reply = interpret(hook.event, result, timeout);
			if (capped && result.killed && reply.failure !== undefined && hook.timeout !== undefined) {
				reply.failure += `, which is all the time omp leaves a handler (the hook's own timeout is ${duration(hook.timeout)})`;
			}
			return settle(hook, reply);
		} catch (error) {
			return notRun(hook, `could not be started: ${errorText(error)}`);
		}
	};
	if (hook.background) {
		// a background command never blocks and adds no context: only a failure is reported, when it ends
		void run().then(done => onBackground(done.reply.failure ? done : { hook, reply: {}, outcome: { id: hook.id, state: "ok" } }));
		return { hook, reply: {}, outcome: { id: hook.id, state: "started" } };
	}
	return run();
}

/** Runs `hooks` together, with `input` as JSON on the stdin of each command, and returns their runs in the same order. */
export function runHooks(
	hooks: readonly Hook[],
	input: Readonly<Record<string, unknown>>,
	deps: Deps,
	onBackground: (run: HookRun) => void = () => undefined,
): Promise<HookRun[]> {
	return Promise.all(hooks.map(hook => runOne(hook, input, deps, onBackground)));
}

export interface Combined {
	/** Set when a hook blocks: the reasons of every blocking hook, joined, possibly empty. */
	block?: string;
	/** Texts for the model, in the order of the hook ids. */
	context: string[];
	input?: Record<string, unknown>;
	/** `deny` from any hook wins over `allow`. */
	permission?: "allow" | "deny";
	instructions: string[];
	messages: string[];
}

export function combine(runs: readonly HookRun[]): Combined {
	const combined: Combined = { context: [], instructions: [], messages: [] };
	const reasons: string[] = [];
	for (const { reply } of runs) {
		if (reply.block !== undefined) {
			combined.block = "";
			if (reply.block.trim()) reasons.push(reply.block.trim());
		}
		if (reply.context !== undefined && reply.context.trim() !== "") combined.context.push(reply.context);
		if (reply.input) combined.input = reply.input;
		if (reply.permission === "deny" || (reply.permission === "allow" && combined.permission === undefined)) {
			combined.permission = reply.permission;
		}
		if (reply.instructions?.trim()) combined.instructions.push(reply.instructions.trim());
		if (reply.message) combined.messages.push(reply.message);
	}
	if (combined.block !== undefined) combined.block = reasons.join("\n");
	return combined;
}
