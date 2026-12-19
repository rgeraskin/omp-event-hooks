// What a finished hook says, read by Claude Code's rules: exit code 0 with plain text or one JSON object, exit code 2
// to block where the event can be blocked, any other code a failure that lets the action go on. Pure functions.
import type { CommandResult } from "./command.ts";
import type { HookEvent } from "./config.ts";

export interface Reply {
	/** Stop the action. The text, possibly empty, is the reason given to the model. */
	block?: string;
	/** Text for the model. */
	context?: string;
	/** Replacement tool input (pre_tool_use). */
	input?: Record<string, unknown>;
	/** An answer to an approval prompt (permission_request). */
	permission?: "allow" | "deny";
	/** Text for the user. */
	message?: string;
	/** Summary instructions (pre_compact). */
	instructions?: string;
	/** Why the hook failed. The action goes on. */
	failure?: string;
}

/** Events where exit code 2 stops the action. */
const BLOCKS: ReadonlySet<HookEvent> = new Set(["pre_tool_use", "user_prompt_submit", "stop", "pre_compact"]);
/** Events whose plain stdout is context for the model. */
const PLAIN_CONTEXT: ReadonlySet<HookEvent> = new Set(["context", "session_start", "user_prompt_submit", "subagent_start"]);
/** Events that take `additionalContext` from JSON. */
const JSON_CONTEXT: ReadonlySet<HookEvent> = new Set([
	"session_start",
	"user_prompt_submit",
	"subagent_start",
	"pre_tool_use",
	"post_tool_use",
	"post_tool_use_failure",
	"stop",
]);
/** Events where `decision: "block"` stops the action, or for the post-tool events sends the reason to the model. */
const DECISION: ReadonlySet<HookEvent> = new Set(["user_prompt_submit", "stop", "pre_compact", "pre_tool_use", "post_tool_use", "post_tool_use_failure"]);
/** Events whose output and exit code are ignored. */
const SILENT: ReadonlySet<HookEvent> = new Set(["stop_failure", "interrupt"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstLine(text: string): string {
	const line = text.trim().split("\n")[0] ?? "";
	return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function duration(ms: number): string {
	return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

/** stdout as one JSON object, when it is exactly that apart from surrounding whitespace. */
export function jsonOutput(stdout: string): Record<string, unknown> | undefined {
	const text = stdout.trim();
	if (!text.startsWith("{")) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function fromJson(event: HookEvent, json: Record<string, unknown>): Reply {
	const reply: Reply = {};
	const specific = isRecord(json.hookSpecificOutput) ? json.hookSpecificOutput : {};
	const message = text(json.systemMessage);
	if (message) reply.message = message;
	const context = text(specific.additionalContext) ?? text(json.additionalContext);
	if (context && JSON_CONTEXT.has(event)) reply.context = context;
	if (json.decision === "block" && DECISION.has(event)) {
		const reason = typeof json.reason === "string" ? json.reason : "";
		if (event === "post_tool_use" || event === "post_tool_use_failure") {
			if (reason.trim()) reply.context = reply.context ? `${reason}\n\n${reply.context}` : reason;
		} else {
			reply.block = reason;
		}
	}
	if (event === "pre_tool_use") {
		if (specific.permissionDecision === "deny") {
			reply.block = typeof specific.permissionDecisionReason === "string" ? specific.permissionDecisionReason : "";
		}
		if (isRecord(specific.updatedInput)) reply.input = specific.updatedInput;
	}
	if (event === "permission_request" && isRecord(specific.decision)) {
		const behavior = specific.decision.behavior;
		if (behavior === "allow" || behavior === "deny") reply.permission = behavior;
		if (behavior === "deny" && text(specific.decision.message)) reply.block = specific.decision.message as string;
	}
	if (event === "stop" && reply.context && reply.block === undefined) {
		// additionalContext alone keeps the agent going with that feedback, as in Claude Code
		reply.block = "";
	}
	return reply;
}

/** What the finished command of an `event` hook says. `timeout` is only used to word a failure. */
export function interpret(event: HookEvent, result: CommandResult, timeout: number | undefined): Reply {
	if (result.killed) return SILENT.has(event) ? {} : { failure: timeout === undefined ? "was stopped" : `timed out after ${duration(timeout)}` };
	if (SILENT.has(event)) return {};
	if (result.code === 2) {
		const stderr = result.stderr.trim();
		if (BLOCKS.has(event)) return { block: stderr };
		if (event === "post_tool_use" || event === "post_tool_use_failure") return stderr ? { context: stderr } : {};
		if (event === "permission_request") return { failure: `exited with 2, which is no answer to an approval: ${firstLine(stderr)}` };
		return stderr ? { message: stderr } : {};
	}
	if (result.code !== 0) {
		const stderr = firstLine(result.stderr);
		return { failure: `exited with ${result.code}${stderr ? `: ${stderr}` : ""}` };
	}
	const json = jsonOutput(result.stdout);
	if (json) return fromJson(event, json);
	if (PLAIN_CONTEXT.has(event) && result.stdout.trim() !== "") return { context: result.stdout };
	if (event === "pre_compact" && result.stdout.trim() !== "") return { instructions: result.stdout };
	return {};
}
