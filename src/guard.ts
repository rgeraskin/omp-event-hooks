// Keeps an error inside the extension from passing in silence or from switching the user's hooks off unseen. No omp
// imports, so the tests call it directly.

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * `handler` with its errors caught: each gives `report` the error, and `fallback` decides what the handler returns
 * instead, undefined without one. A handler that returns a plain value stays synchronous, since omp calls some
 * handlers without waiting.
 */
export function guarded<C>(
	name: string,
	handler: (event: any, ctx: C) => unknown,
	report: (ctx: C, text: string) => void,
	fallback?: (ctx: C, error: unknown) => unknown,
): (event: unknown, ctx: C) => unknown {
	return (event, ctx) => {
		const recover = (error: unknown) => {
			try {
				report(ctx, `omp-event-hooks failed internally in ${name}: ${messageOf(error)}.`);
			} catch {
				// the report itself must not throw out of the handler
			}
			try {
				return fallback?.(ctx, error);
			} catch {
				return undefined;
			}
		};
		try {
			const result = handler(event, ctx);
			return result instanceof Promise ? result.catch(recover) : result;
		} catch (error) {
			return recover(error);
		}
	};
}

// ---- the fail-closed rule ----
// One rule for every event that can stop an action: when the user has a hook there that the extension cannot run,
// or the extension cannot tell which hooks the user has, the action is stopped. A hook that ran and timed out or
// exited with a code other than 0 and 2 keeps Claude Code's meaning: it does not stop anything.

/** Events whose hooks can stop an action. */
export const BLOCKING: ReadonlySet<string> = new Set(["pre_tool_use", "user_prompt_submit", "permission_request", "pre_compact"]);

interface GuardHook {
	id: string;
	event: string;
	command?: string;
	background: boolean;
	enabled: boolean;
	layer: string;
	trusted: boolean;
}

/** Whether `hook` is a guard: a command of the user's, or of a trusted project entry, that can stop its event's action. */
export function isGuard(hook: GuardHook): boolean {
	return hook.enabled && hook.command !== undefined && !hook.background && BLOCKING.has(hook.event) && (hook.layer !== "project" || hook.trusted);
}

/** Why the guards of `event` could not be run, or undefined when every one of them ran. */
export function failureOf(
	event: string,
	runs: readonly { hook: GuardHook; notRun?: true; outcome: { detail?: string } }[],
	unknown?: { cause: string; events?: ReadonlySet<string> },
): string | undefined {
	if (!BLOCKING.has(event)) return undefined;
	const causes = [
		...(unknown && (unknown.events === undefined || unknown.events.has(event)) ? [unknown.cause] : []),
		...runs.filter(run => run.notRun && isGuard(run.hook)).map(run => `${run.hook.id} ${run.outcome.detail ?? "could not be run"}`),
	];
	return causes.length > 0 ? causes.join("; ") : undefined;
}

/** The text an action stopped by the rule shows, with the way out. */
export function blockedText(event: string, cause: string): string {
	return `omp-event-hooks stopped this because your ${event} hooks could not be run: ${cause}. A guard that cannot run does not let the action through. Run /event-hooks status to see what failed, then fix or remove what it names.`;
}

/**
 * The verdict with the rule applied: a block for an event that can block, with the reasons of hooks that blocked
 * kept. For `permission_request` an `allow` is dropped and a `deny` kept, so omp asks the user, who decides.
 */
export function failClosed<V extends { block?: string; permission?: "allow" | "deny" }>(event: string, verdict: V, cause: string): V {
	if (event === "permission_request") {
		if (verdict.permission === "deny") return verdict;
		const { permission: _, ...rest } = verdict;
		return rest as V;
	}
	const text = blockedText(event, cause);
	return { ...verdict, block: verdict.block ? `${verdict.block}\n${text}` : text };
}
