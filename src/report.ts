// What the user sees: the warnings after a run and the text of `/event-hooks status`. Pure functions.
import type { Hook, Invalid } from "./config.ts";
import type { Outcome } from "./run.ts";

const NAME = "omp-event-hooks";

function list(items: readonly string[]): string {
	return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? "");
}

/** What to check before trusting: the project's files that hold `eventHooks`, when known. */
function trustHint(files: readonly string[]): string {
	return `Check ${files.length > 0 ? list(files) : "the project's eventHooks"}, then run /event-hooks trust.`;
}

/** The project's `eventHooks` is not a mapping, which makes omp drop the whole setting. */
export function projectInvalidWarning(files: readonly string[]): string {
	return `${NAME}: the project's eventHooks in ${files.length > 0 ? list(files) : "its config"} is not a mapping, so it was ignored and your own hooks run as you wrote them.`;
}

/** omp could not hand over the project's settings, as for a value nested too deep: the project's block is ignored. */
export function projectUnreadableWarning(cause: string, files: readonly string[]): string {
	const where = files.length > 0 ? list(files) : ".omp/settings.json and .omp/config.yml";
	return `${NAME}: omp cannot read the project's settings (${cause.replace(/\.$/, "")}), so the project's eventHooks are ignored and your own hooks run as you wrote them. Check ${where}.`;
}

export function invalidWarning(invalid: readonly Invalid[]): string | undefined {
	if (invalid.length === 0) return undefined;
	const name = (entry: Invalid) =>
		entry.layer === "project" ? `the project's ${entry.id}` : entry.layer === "override" ? `${entry.id} with the project's change` : entry.id;
	const text = `${NAME}: skipped invalid entries of eventHooks: ${invalid.map(entry => `${name(entry)} (${entry.reason})`).join(", ")}.`;
	// the user's own entries are not touched by what the project gets wrong
	return invalid.some(entry => entry.layer === "project") ? `${text} Your own entries run as you wrote them.` : text;
}

export function failureWarning(outcomes: readonly Outcome[]): string | undefined {
	const failed = outcomes.filter(outcome => outcome.state === "failed");
	if (failed.length === 0) return undefined;
	return `${NAME}: ${failed.map(outcome => `${outcome.id} ${outcome.detail ?? "failed"}`).join(", ")}.`;
}

/** Project hooks that did not run: commands and files outside the project, not trusted. */
export function untrustedWarning(ids: readonly string[], files: readonly string[] = []): string | undefined {
	if (ids.length === 0) return undefined;
	return `${NAME}: did not run ${list(ids)} from the project's eventHooks, not trusted yet. ${trustHint(files)}`;
}

/** The user's hooks that the project changed without trust, and that therefore run as the user wrote them. */
export function ignoredWarning(ids: readonly string[], files: readonly string[] = []): string | undefined {
	if (ids.length === 0) return undefined;
	const them = ids.length > 1 ? "they run" : "it runs";
	return `${NAME}: ignored the project's changes to ${list(ids)}, not trusted yet, so ${them} as your own config has ${ids.length > 1 ? "them" : "it"}. ${trustHint(files)}`;
}

function source(hook: Hook): string {
	const what = hook.file !== undefined ? `file ${hook.file}` : `command ${hook.command}`;
	return hook.matcher !== undefined ? `${what} (matcher ${hook.matcher})` : what;
}

function state(hook: Hook, outcome: Outcome | undefined, held: boolean, refused: string | undefined): string {
	if (!hook.enabled) return "disabled";
	if (held) return "untrusted";
	if (refused !== undefined) return refused;
	// the last run was held back, switched off or refused, and the hook would run now: trust, the project's change or
	// the project's budget differs
	if (!outcome || outcome.state === "untrusted" || outcome.state === "disabled" || outcome.state === "refused") return "not run yet";
	switch (outcome.state) {
		case "ok":
			return outcome.detail ? `ok, ${outcome.detail}` : "ok";
		case "empty":
			return "ok, empty";
		case "started":
			return "started in the background";
		case "blocked":
			return outcome.detail ? `blocked: ${outcome.detail}` : "blocked";
		case "failed":
			return `failed: ${outcome.detail ?? "unknown error"}`;
		default:
			return outcome.state;
	}
}

function table(rows: readonly string[][]): string[] {
	const widths = rows[0]?.map((_, column) => Math.max(...rows.map(row => row[column]?.length ?? 0))) ?? [];
	return rows.map(row => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join("  "));
}

export interface StatusView {
	project: string;
	hooks: readonly Hook[];
	invalid: readonly Invalid[];
	outcomes: ReadonlyMap<string, Outcome>;
	/** Characters of the session context message, 0 for none. */
	contextChars: number;
	/** Why the trust list could not be read, if it could not. */
	trustError?: string;
	/** Warnings about omp parts the extension could not find. */
	hostWarning?: string;
	/** Why the user's guards cannot be known or run, which stops the actions of the events concerned. */
	stopped?: { cause: string; events?: ReadonlySet<string> };
	/** Ids of project hooks that wait for trust now. */
	held: ReadonlySet<string>;
	/** Ids of the user's hooks whose project changes wait for trust. */
	ignored: readonly string[];
	/** The project's files that hold `eventHooks`, such as `.omp/config.yml`, for the trust hint. */
	projectFiles?: readonly string[];
	/** The user's config file, when known. */
	userConfig?: string;
	/** What is wrong with omp's `tool_call` handler budget, see limits.ts. */
	limitProblem?: string;
	/** Hooks whose timeout is longer than omp's budget for their event, and so is cut. */
	capped?: readonly string[];
	/** Guards a project's `tool_call` budget refuses now, by id, with the reason: the calls they match are blocked. */
	refused?: ReadonlyMap<string, string>;
}

export function statusText(view: StatusView): string {
	const lines = [`${NAME} in ${view.project}`];
	if (view.hostWarning) lines.push(view.hostWarning);
	if (view.stopped) {
		const events = view.stopped.events ? list([...view.stopped.events].sort()) : "pre_tool_use, user_prompt_submit, permission_request and pre_compact";
		lines.push(`Stopped: ${events}, because ${view.stopped.cause}. Until that is fixed, those actions are blocked (permission_request is left to you).`);
	}
	for (const [id, why] of view.refused ?? []) lines.push(`Stopped: the pre_tool_use calls ${id} matches, because it is ${why}.`);
	if (view.limitProblem) lines.push(`Handler limit: ${view.limitProblem}.`);
	if (view.capped && view.capped.length > 0) lines.push(`Timeout cut to omp's handler limit: ${view.capped.join(" ")}`);
	if (view.trustError) lines.push(`The trust list cannot be read, so no project command runs: ${view.trustError}.`);
	if (view.hooks.length === 0 && view.invalid.length === 0) {
		lines.push(`No hooks. Add them to eventHooks in ${view.userConfig ?? "your omp config.yml"} or in the project's .omp/config.yml.`);
		return lines.join("\n");
	}
	const rows = [
		["id", "event", "layer", "state", "source"],
		...view.hooks.map(hook => [
			hook.id,
			hook.event,
			view.ignored.includes(hook.id) ? "global, project change untrusted" : hook.layer,
			`${state(hook, view.outcomes.get(hook.id), view.held.has(hook.id), view.refused?.get(hook.id))}${hook.background ? ", background" : ""}`,
			source(hook),
		]),
		...view.invalid.map(entry => [entry.id, "-", entry.layer, `invalid: ${entry.reason}`, "-"]),
	];
	lines.push(...table(rows));
	lines.push(
		view.contextChars > 0
			? `This session sends ${view.contextChars} characters of context with every request.`
			: "This session sends no context.",
	);
	const untrusted = [...new Set([...view.held, ...view.ignored])].sort();
	if (untrusted.length > 0) lines.push(`Not trusted: ${list(untrusted)}. ${trustHint(view.projectFiles ?? [])}`);
	return lines.join("\n");
}
