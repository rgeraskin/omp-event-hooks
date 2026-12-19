// The `eventHooks` setting: a record keyed by hook id, merged by omp per id and per field between the global and the
// project config. Pure functions without omp imports.
import { BLOCKING } from "./guard.ts";

/** What an event of this extension does, and the Claude Code event it carries over. */
export interface EventSpec {
	/** Claude Code's name, sent as `hook_event_name`. Undefined for `context`, which Claude Code does not have. */
	claude?: string;
	/** What `matcher` is tested against, or undefined when the event takes no matcher. */
	matcher?: string;
	/** Whether the output becomes context for the model, so a `file` may stand in for a command. */
	context: boolean;
	/** Default timeout of a command in the foreground. */
	timeout: number;
}

export const EVENTS = {
	context: { context: true, timeout: 10_000 },
	session_start: { claude: "SessionStart", matcher: "source", context: true, timeout: 25_000 },
	user_prompt_submit: { claude: "UserPromptSubmit", context: true, timeout: 25_000 },
	pre_tool_use: { claude: "PreToolUse", matcher: "tool name", context: false, timeout: 25_000 },
	permission_request: { claude: "PermissionRequest", matcher: "tool name", context: false, timeout: 25_000 },
	post_tool_use: { claude: "PostToolUse", matcher: "tool name", context: false, timeout: 25_000 },
	post_tool_use_failure: { claude: "PostToolUseFailure", matcher: "tool name", context: false, timeout: 25_000 },
	subagent_start: { claude: "SubagentStart", matcher: "agent type", context: true, timeout: 25_000 },
	subagent_stop: { claude: "SubagentStop", matcher: "agent type", context: false, timeout: 25_000 },
	stop: { claude: "Stop", context: false, timeout: 25_000 },
	stop_failure: { claude: "StopFailure", matcher: "error type", context: false, timeout: 25_000 },
	interrupt: { claude: "Interrupt", matcher: "source", context: false, timeout: 25_000 },
	pre_compact: { claude: "PreCompact", matcher: "trigger", context: false, timeout: 25_000 },
	post_compact: { claude: "PostCompact", matcher: "trigger", context: false, timeout: 25_000 },
	session_end: { claude: "SessionEnd", matcher: "reason", context: false, timeout: 1_500 },
} as const satisfies Record<string, EventSpec>;
export type HookEvent = keyof typeof EVENTS;

/**
 * Claude Code events that omp 19.8.4 has no counterpart for, by the name an entry would use, with the reason.
 * docs/design.md has the full table.
 */
export const UNSUPPORTED: Readonly<Record<string, string>> = {
	setup: "omp has no --init or --maintenance run",
	instructions_loaded: "omp tells extensions nothing when it loads context files",
	user_prompt_expansion: "omp has no event between a slash command and the prompt it expands to",
	pre_skill_shell_command: "omp skills inject no shell commands",
	message_display: "omp can rewrite an assistant message only for history as well, not for display alone",
	permission_denied: "omp has no auto mode classifier whose denials could be retried",
	post_tool_batch: "omp's turn_end cannot add context or stop the loop",
	notification: "omp has no event for its notifications",
	task_created: "omp has no task list with creation events",
	task_completed: "omp has no task list with completion events",
	teammate_idle: "omp has no agent teams",
	config_change: "omp gives extensions no event for a settings reload, and no way to stop one",
	cwd_changed: "omp changes the directory on /move without an event",
	directory_added: "omp has no /add-dir",
	file_changed: "omp has no file watcher event for extensions",
	worktree_create: "omp creates worktrees without an extension event",
	worktree_remove: "omp removes worktrees without an extension event",
	pre_model_switch: "omp has no extension event before a model switch",
	post_model_switch: "omp has no extension event after a model switch",
	elicitation: "omp has no extension event for MCP elicitation",
	elicitation_result: "omp has no extension event for MCP elicitation",
};

/**
 * Where a hook comes from. `global`: the user's own entry, also when the project changed it without trust and the
 * change is ignored. `project`: an entry only the project has. `override`: the user's entry with the project's
 * changes, which the user trusted.
 */
export type Layer = "global" | "project" | "override";

export interface Hook {
	id: string;
	event: HookEvent;
	/** Exactly one of `file` and `command` is set. A file only for events whose output is context. */
	file?: string;
	command?: string;
	matcher?: string;
	/** Milliseconds, or undefined for no limit (a background command without `timeout`). */
	timeout?: number;
	/** Started without waiting: it never blocks and adds no context. */
	background: boolean;
	enabled: boolean;
	layer: Layer;
	/**
	 * Whether the trust list holds the project's entry for this id as it is now. Always true for `global` and
	 * `override`. A `project` hook that is not trusted runs only when it is a file inside the project.
	 */
	trusted: boolean;
	/** The project's entry for this id in canonical JSON, when the project has one: what trust is given for. */
	projectEntry?: string;
}

/** A project change to one of the user's entries that is not trusted, so the user's entry runs as written. */
export interface Ignored {
	id: string;
	/** The project's entry in canonical JSON. */
	projectEntry: string;
	/** The file the entry would read with the project's change, which trust is bound to as well. */
	file?: string;
	/** The event on which the project's change makes a guard, a trusted change being the only way to know it applied. */
	guards?: HookEvent;
}

/** The raw `eventHooks` blocks of the user's config and of the project config. */
export interface Layers {
	global: Record<string, unknown>;
	/** `{}` when the project has no block, and also when its block is not a mapping: then `projectInvalid` is set. */
	project: Record<string, unknown>;
	/** The project's `eventHooks` is not a mapping. omp then drops the whole setting, and the extension ignores the project's block. */
	projectInvalid?: boolean;
	/**
	 * A config overlay (`PI_CONFIG_FILES`) came from the project's `.env`, not from the user. The merged value is then
	 * the project's work as much as the project layer is: whatever in it differs from the user's own config needs trust.
	 */
	overlayFromProject?: boolean;
	/** Why omp could not hand over the project's layer. The project's block is then ignored as a whole. */
	projectError?: string;
}

/** Most entries one block may have: more makes the whole block invalid. */
export const MAX_ENTRIES = 1000;

/** Longest text in an entry, a command or a matcher included. */
export const MAX_TEXT = 64 * 1024;

/** Whether the user trusted the project's entry for `id`, given as canonical JSON, with the `file` the entry would read, if any. */
export type TrustCheck = (id: string, projectEntry: string, file?: string) => boolean;

function fileOf(entry: unknown): string | undefined {
	return isRecord(entry) && typeof entry.file === "string" ? entry.file : undefined;
}

export interface Invalid {
	id: string;
	reason: string;
	layer: Layer;
	/** The entry's `event`, when it names one: a guard of the user's that is invalid still counts for its event. */
	event?: string;
	/**
	 * Not an entry: the whole block of `layer` is unusable (more entries than allowed). The flag, not the id, tells
	 * it apart, since an entry may be called `eventHooks` too. In the user's block every event may have lost a guard.
	 */
	block?: true;
	/** The entry could not be a guard whatever is wrong with it: it is off, runs in the background or reads a file. */
	notGuard?: true;
}

/** What an invalid entry says about itself, read without trusting its shape. A value it cannot read counts as a guard's. */
function about(entry: unknown): Pick<Invalid, "event" | "notGuard"> {
	if (!isRecord(entry)) return {};
	const own = (key: string) => (Object.hasOwn(entry, key) ? entry[key] : undefined);
	const event = typeof own("event") === "string" && (own("event") as string).length <= 64 ? (own("event") as string) : undefined;
	const notGuard = own("enabled") === false || own("background") === true || (own("file") !== undefined && own("command") === undefined);
	return { ...(event !== undefined ? { event } : {}), ...(notGuard ? { notGuard: true as const } : {}) };
}

const KEYS = new Set(["event", "file", "command", "matcher", "timeout", "background", "enabled"]);

/**
 * Why `entry` is not even worth a closer look, or undefined. An entry is a flat mapping of a few plain values, so
 * anything nested, with many keys or with a huge text is refused here, before any recursive walk such as
 * `canonical`. The work is bounded by the size of the entry, never by its depth.
 */
export function shapeProblem(entry: unknown): string | undefined {
	if (typeof entry === "string" && entry.length > MAX_TEXT) return `longer than ${MAX_TEXT} characters`;
	if (Array.isArray(entry)) return "not a mapping";
	if (!isRecord(entry)) return undefined;
	let count = 0;
	for (const key in entry) {
		if (!Object.hasOwn(entry, key)) continue;
		if (++count > KEYS.size) return "more keys than an entry has";
		if (key.length > 64) return "a key longer than 64 characters";
		const value = entry[key];
		if (typeof value === "object" && value !== null) return `${key} is nested, an entry holds only plain values`;
		if (typeof value === "string" && value.length > MAX_TEXT) return `${key} is longer than ${MAX_TEXT} characters`;
	}
	return undefined;
}

/** Whether a block has more than `max` entries, counted without building a list of them all. */
function tooMany(block: Record<string, unknown>, max = MAX_ENTRIES): boolean {
	let count = 0;
	for (const key in block) if (Object.hasOwn(block, key) && ++count > max) return true;
	return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Milliseconds from `500ms`, `5s`, `2m` or a bare number of seconds. Undefined for anything else, zero and negative
 * values included.
 */
export function parseDuration(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) : undefined;
	if (typeof value !== "string") return undefined;
	const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?\s*$/.exec(value);
	if (!match) return undefined;
	const amount = Number(match[1]);
	const ms = match[2] === "ms" ? amount : match[2] === "m" ? amount * 60_000 : amount * 1000;
	return ms > 0 ? Math.round(ms) : undefined;
}

/**
 * Whether `value` passes `matcher`, by Claude Code's rules: empty or `*` passes everything, letters, digits, `_`,
 * `-`, spaces, `,` and `|` make a list of exact names, anything else is an unanchored regular expression.
 */
export function matches(matcher: string | undefined, value: string): boolean {
	if (matcher === undefined || matcher.trim() === "" || matcher.trim() === "*") return true;
	if (!isPattern(matcher)) {
		return matcher
			.split(/[|,]/)
			.map(name => name.trim())
			.includes(value);
	}
	try {
		return new RegExp(matcher).test(value);
	} catch {
		return false;
	}
}

/** Whether `matcher` is a regular expression rather than `*` or a list of names. */
export function isPattern(matcher: string): boolean {
	return matcher.trim() !== "" && matcher.trim() !== "*" && !/^[\w\s,|-]+$/.test(matcher);
}

function badMatcher(matcher: string): boolean {
	if (!isPattern(matcher)) return false;
	try {
		new RegExp(matcher);
		return false;
	} catch {
		return true;
	}
}

/** JSON with the keys of every object sorted, so the same entry always gives the same text. */
export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.sort()
			.map(key => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/**
 * The entry as it would be without the project's changes: every field the project set takes the user's value again,
 * or goes when the user has none. A field the project set but a later layer (a `--config` file) changed again keeps
 * that layer's value. Undefined when nothing is left, that is when only the project has the entry.
 */
function userVersion(merged: unknown, project: unknown, global: unknown): Record<string, unknown> | undefined {
	const user = isRecord(global) ? global : {};
	if (!isRecord(merged) || !isRecord(project)) return Object.keys(user).length > 0 ? { ...user } : undefined;
	const entry: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(merged), ...Object.keys(user)])) {
		const fromProject = Object.hasOwn(project, key) && (!Object.hasOwn(merged, key) || canonical(merged[key]) === canonical(project[key]));
		if (!fromProject) {
			if (Object.hasOwn(merged, key)) entry[key] = merged[key];
		} else if (Object.hasOwn(user, key)) {
			entry[key] = user[key];
		}
	}
	return Object.keys(entry).length > 0 ? entry : undefined;
}

/** Why `entry` is not a valid hook, or undefined when it is. */
function problem(entry: unknown): string | undefined {
	if (!isRecord(entry)) return "not a mapping";
	const unknown = Object.keys(entry).filter(key => !KEYS.has(key));
	if (unknown.length > 0) return `unknown ${unknown.length > 1 ? "keys" : "key"} ${unknown.join(", ")}`;
	const event = entry.event;
	if (event === undefined) return "no event";
	if (typeof event !== "string") return `unknown event ${JSON.stringify(event)}`;
	if (Object.hasOwn(UNSUPPORTED, event)) return `${event} has no counterpart in omp: ${UNSUPPORTED[event]}`;
	if (!Object.hasOwn(EVENTS, event)) return `unknown event ${JSON.stringify(event)}`;
	const spec: EventSpec = EVENTS[event as HookEvent];
	const hasFile = entry.file !== undefined;
	const hasCommand = entry.command !== undefined;
	if (hasFile && hasCommand) return "both file and command";
	if (!hasFile && !hasCommand) return "neither file nor command";
	const field = hasFile ? "file" : "command";
	if (typeof entry[field] !== "string" || (entry[field] as string).trim() === "") return `${field} is not a non-empty string`;
	if (hasFile && !spec.context) return `a ${event} hook runs a command, it has no file`;
	if (entry.matcher !== undefined) {
		if (spec.matcher === undefined) return `a ${event} hook has no matcher`;
		if (typeof entry.matcher !== "string") return "matcher is not a string";
		if (badMatcher(entry.matcher)) return `matcher ${JSON.stringify(entry.matcher)} is not a valid regular expression`;
	}
	for (const flag of ["enabled", "background"] as const) {
		if (entry[flag] !== undefined && typeof entry[flag] !== "boolean") return `${flag} is not true or false`;
	}
	if (entry.background === true && (hasFile || event === "context")) return "only a command of an event other than context runs in the background";
	if (entry.timeout !== undefined) {
		if (hasFile) return "a file entry has no timeout";
		if (parseDuration(entry.timeout) === undefined) return `bad timeout ${JSON.stringify(entry.timeout)}, use for example 500ms, 5s or 2m`;
	}
	return undefined;
}

/** The event on which `entry` is a valid guard: an enabled foreground command on an event that can block. */
function guardEvent(entry: unknown): HookEvent | undefined {
	if (!isRecord(entry) || problem(entry) !== undefined) return undefined;
	const hook = toHook("", entry, "global", true);
	return hook.enabled && !hook.background && hook.command !== undefined && BLOCKING.has(hook.event) ? hook.event : undefined;
}

function toHook(id: string, entry: Record<string, unknown>, layer: Layer, trusted: boolean, projectEntry?: string): Hook {
	const event = entry.event as HookEvent;
	const hasFile = entry.file !== undefined;
	const background = entry.background === true;
	const timeout = entry.timeout !== undefined ? parseDuration(entry.timeout) : hasFile || background ? undefined : EVENTS[event].timeout;
	return {
		id,
		event,
		...(hasFile ? { file: entry.file as string } : { command: entry.command as string }),
		...(entry.matcher !== undefined ? { matcher: entry.matcher as string } : {}),
		timeout,
		background,
		enabled: entry.enabled !== false,
		layer,
		trusted,
		...(projectEntry !== undefined ? { projectEntry } : {}),
	};
}

/**
 * Splits the setting into valid hooks and invalid entries, sorted by id. `merged` is the value omp resolved from every
 * layer, `layers` the raw blocks of the user's and the project's config, undefined when this omp cannot show them
 * apart: then every entry counts as the project's.
 *
 * The user's layer is the source of truth for the user's entries. A project change to one of them applies only when
 * trusted, and without trust the user's entry is used as written and the id is listed in `ignored`. An id that omp
 * lost from the merged value, as when a project block that is not a mapping makes omp drop the whole setting, is taken
 * from the user's layer as well.
 */
export function parseHooks(
	merged: unknown,
	layers: Layers | undefined,
	trusted: TrustCheck = () => false,
): { hooks: Hook[]; invalid: Invalid[]; ignored: Ignored[] } {
	const hooks: Hook[] = [];
	const invalid: Invalid[] = [];
	const ignored: Ignored[] = [];
	let resolved = isRecord(merged) ? merged : {};
	const add = (id: string, entry: unknown, layer: Layer, isTrusted: boolean, projectEntry?: string) => {
		const reason = problem(entry);
		if (reason !== undefined || !isRecord(entry)) invalid.push({ id, reason: reason ?? "not a mapping", layer, ...about(entry) });
		else hooks.push(toHook(id, entry, layer, isTrusted, projectEntry));
	};
	/** A project change to one of the user's entries that is not applied, with what it would have made of it. */
	const ignore = (id: string, projectEntry: string, full: unknown) => {
		const file = fileOf(full);
		const guards = guardEvent(full);
		ignored.push({ id, projectEntry, ...(file !== undefined ? { file } : {}), ...(guards !== undefined ? { guards } : {}) });
	};
	/** Whether `entry` passes the shape check, and if not, notes it as invalid. */
	const sane = (id: string, entry: unknown, layer: Layer) => {
		const reason = shapeProblem(entry);
		if (reason !== undefined) invalid.push({ id, reason, layer, ...about(entry) });
		return reason === undefined;
	};
	if (layers === undefined) {
		if (tooMany(resolved)) return { hooks, invalid: [{ id: "eventHooks", reason: `more than ${MAX_ENTRIES} entries`, layer: "project", block: true }], ignored };
		for (const id of Object.keys(resolved).sort()) {
			const entry = resolved[id];
			if (!sane(id, entry, "project")) continue;
			const projectEntry = canonical(entry);
			add(id, entry, "project", trusted(id, projectEntry, fileOf(entry)), projectEntry);
		}
		return { hooks, invalid, ignored };
	}
	const { global } = layers;
	let { project } = layers;
	// the user's own block too big to read: every event may have a guard in it
	if (tooMany(global)) return { hooks, invalid: [{ id: "eventHooks", reason: `more than ${MAX_ENTRIES} entries`, layer: "global", block: true }], ignored };
	if (layers.projectInvalid || layers.projectError !== undefined) {
		// what omp merged may hold the project's block: the user's own config is all that is used, but for an overlay
		// the project's .env named, which omp merges after the project's block: its entries are there, as the project's
		project = {};
		if (!layers.overlayFromProject) resolved = {};
	}
	if (tooMany(project) || tooMany(resolved, 2 * MAX_ENTRIES)) {
		// each layer is limited on its own: the merged value is the two of them, and more is the project's overlay,
		// also the one that stays when the project's own block is not a mapping
		// the project's block is ignored as a whole, like one that is not a mapping: the user's entries run as written
		invalid.push({ id: "eventHooks", reason: `more than ${MAX_ENTRIES} entries`, layer: "project", block: true });
		project = {};
		resolved = {};
	}
	const ids = new Set([...Object.keys(resolved), ...Object.keys(global), ...Object.keys(project)]);
	for (const id of [...ids].sort()) {
		const fromUser = Object.hasOwn(global, id) ? global[id] : undefined;
		if (fromUser !== undefined && !sane(id, fromUser, "global")) continue;
		let fromProject = Object.hasOwn(project, id) ? project[id] : undefined;
		let kept = Object.hasOwn(resolved, id);
		// a project value that fails the shape check is dropped with what omp merged from it
		if (fromProject !== undefined && !sane(id, fromProject, "project")) {
			fromProject = undefined;
			kept = false;
		}
		let entry = kept ? resolved[id] : undefined;
		// a merge that fails the check, while the user's own entry passed it, is the project's doing: the user's runs
		if (kept && !sane(id, entry, layers.overlayFromProject || fromProject !== undefined ? "project" : "global")) {
			kept = false;
			entry = undefined;
			fromProject = undefined;
		}
		if (layers.overlayFromProject) {
			// the merged value may hold the project's overlay: the user's own config is all that counts as the user's
			const full = kept ? entry : fromProject === undefined ? fromUser : isRecord(fromProject) ? { ...(isRecord(fromUser) ? fromUser : {}), ...fromProject } : fromProject;
			if (full === undefined) continue;
			if (fromUser === undefined) {
				const projectEntry = canonical(full);
				add(id, full, "project", trusted(id, projectEntry, fileOf(full)), projectEntry);
			} else if (canonical(full) === canonical(fromUser)) add(id, fromUser, "global", true);
			else {
				const projectEntry = canonical(full);
				if (trusted(id, projectEntry, fileOf(full))) add(id, full, "override", true, projectEntry);
				else {
					ignore(id, projectEntry, full);
					add(id, fromUser, "global", true);
				}
			}
			continue;
		}
		if (fromProject === undefined) {
			const own = kept ? entry : fromUser;
			if (own !== undefined) add(id, own, "global", true);
			continue;
		}
		const projectEntry = canonical(fromProject);
		// what the entry is with the project's changes: omp's merge, or the same merge done here when omp lost the id
		const full = kept ? entry : isRecord(fromProject) ? { ...(isRecord(fromUser) ? fromUser : {}), ...fromProject } : fromProject;
		const user = userVersion(entry, fromProject, fromUser);
		if (user === undefined) add(id, full, "project", trusted(id, projectEntry, fileOf(full)), projectEntry);
		// a project entry that changes nothing, such as the user's own value written again
		else if (canonical(user) === canonical(full)) add(id, full, "global", true);
		else if (trusted(id, projectEntry, fileOf(full))) add(id, full, "override", true, projectEntry);
		else {
			ignore(id, projectEntry, full);
			add(id, user, "global", true);
		}
	}
	return { hooks, invalid, ignored };
}

/**
 * The hooks of `event` whose matcher passes `value`, disabled ones included, in the order of their ids. A regular
 * expression from a project entry the user has not trusted is not run: the hook is selected and then held back.
 */
export function select(hooks: readonly Hook[], event: HookEvent, value?: string): Hook[] {
	return hooks.filter(
		hook =>
			hook.event === event &&
			(value === undefined || (!hook.trusted && hook.matcher !== undefined && isPattern(hook.matcher)) || matches(hook.matcher, value)),
	);
}
