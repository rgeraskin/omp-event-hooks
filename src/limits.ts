// How long omp waits for an extension's handler, and what the extension does so that its own timeout semantics apply
// and not omp's. omp (19.8.4, `extensibility/extensions/runner.ts`) gives every handler 30 seconds and, when one runs
// over, goes on without it: the prompt is sent, the compaction runs. Only `tool_call` blocks on a timeout, and its
// budget is the setting `extensionHandlers.toolCallTimeoutMs`. `session_shutdown` gets 2 seconds. Pure functions.

/** omp's budget for a handler of any event but `tool_call` and `session_shutdown`. Not configurable. */
export const HANDLER_LIMIT_MS = 30_000;
/** omp's budget for `session_shutdown` handlers. */
export const SHUTDOWN_LIMIT_MS = 2_000;
/** The setting that sets omp's budget for `tool_call` handlers. */
export const TOOL_CALL_SETTING = "extensionHandlers.toolCallTimeoutMs";
/** A budget below this leaves a hook no time to start its shell and answer. */
export const MIN_USEFUL_LIMIT_MS = 3_000;
/** The most the extension keeps back from omp's budget, to answer before omp gives up on the handler. */
const MAX_MARGIN_MS = 5_000;

/** omp's reading of the setting: a positive finite number, else its default of 30 seconds. */
export function normalizeLimit(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : HANDLER_LIMIT_MS;
}

/** How long the extension lets its hooks run inside a handler budget of `limit`: it answers before omp stops waiting. */
export function deadline(limit: number): number {
	return Math.max(1, limit - Math.min(MAX_MARGIN_MS, Math.floor(limit / 6)));
}

/** omp's budget for the handler of `event`. `toolCall` is the `tool_call` budget as the settings give it. */
export function limitOf(event: string, reason: string | undefined, toolCall: number): number {
	if (event === "pre_tool_use") return toolCall;
	// at exit omp runs session_end from session_shutdown, which gets the short budget
	if (event === "session_end" && reason === "other") return SHUTDOWN_LIMIT_MS;
	return HANDLER_LIMIT_MS;
}

/** Where the effective `tool_call` budget comes from. `files` are the project files that name the setting. */
export type LimitSource = { from: "default" } | { from: "user"; file?: string } | { from: "project"; files: readonly string[] };

export interface ToolCallLimit {
	ms: number;
	source: LimitSource;
	/** What is wrong with it, or undefined. Names the setting and the file. */
	problem?: string;
}

function listed(files: readonly string[]): string {
	return files.length > 0 ? files.join(" or ") : "the project's .omp/config.yml or .omp/settings.json";
}

/**
 * Judges omp's `tool_call` budget. A project that sets it below omp's default makes omp block every tool call that a
 * hook has not answered by then, with a reason that blames the extension, and a budget too small for a shell to start
 * and answer does the same whoever set it.
 */
export function judgeToolCallLimit(ms: number, source: LimitSource): ToolCallLimit {
	const name = TOOL_CALL_SETTING;
	let problem: string | undefined;
	if (source.from === "project" && ms < HANDLER_LIMIT_MS) {
		problem = `${listed(source.files)} sets ${name} to ${ms} ms, below omp's default of ${HANDLER_LIMIT_MS} ms. omp blocks a tool call whose tool_call handlers have not answered by then, with a reason that names this extension, and the extension blocks the calls of a guard whose timeout is longer than it leaves, rather than cut the guard short and let them through. Remove the setting if you did not write it`;
	} else if (ms < MIN_USEFUL_LIMIT_MS) {
		const file = source.from === "user" && source.file ? ` in ${source.file}` : "";
		problem = `${name} is ${ms} ms${file}, too little for a hook to start and answer, so omp blocks every tool call a pre_tool_use hook keeps waiting past it, with a reason that names this extension. Raise it, the default is ${HANDLER_LIMIT_MS} ms`;
	}
	return { ms, source, ...(problem !== undefined ? { problem } : {}) };
}

function seconds(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

/** The warning for a hook whose timeout reaches omp's budget for its event, which the extension keeps below. */
export function cappedText(id: string, event: string, timeout: number, limit: number): string {
	const stop = deadline(limit);
	const what =
		event === "pre_tool_use"
			? `omp blocks the tool call when a tool_call handler runs over ${seconds(limit)} (${TOOL_CALL_SETTING})`
			: `omp lets the action go on when a handler runs over ${seconds(limit)}, whatever the hook would answer later`;
	return `${id} has a timeout of ${seconds(timeout)}, but ${what}. The extension stops it at ${seconds(stop)} and counts that as a timeout, which does not stop the action.`;
}

/**
 * Why a project's `tool_call` budget refuses a guard of `timeout`: the guard would be cut short, which lets the call
 * through, so its calls are blocked instead. One text for the block reason, the warning and the status.
 */
export function refusedText(timeout: number, limit: number, files: readonly string[]): string {
	const stop = deadline(limit);
	return `refused by the project's budget: ${listed(files)} sets ${TOOL_CALL_SETTING} to ${limit} ms, which would cut it short at ${seconds(stop)} of its ${seconds(timeout)} timeout, and a guard cut short lets the call through. Remove the setting, or give it a timeout of at most ${stop} ms`;
}
