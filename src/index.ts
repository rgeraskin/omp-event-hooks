// omp extension: hooks from the `eventHooks` setting, with Claude Code's events and semantics in a syntax of its own.
// Session context reaches the model as one user message inserted into every request, never into the system prompt
// and never into the saved session. README.md has the configuration, docs/design.md the reasoning.
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fitEnvironment, runShell } from "./command.ts";
import { EVENTS, type EventSpec, type Hook, type HookEvent, type Ignored, type Invalid, type Layers, matches, parseHooks, select } from "./config.ts";
import { insertContext } from "./context.ts";
import { readContextFile, readSmallFile } from "./files.ts";
import { BLOCKING as GUARD_EVENTS, blockedText, failClosed, failureOf, guarded, isGuard, messageOf } from "./guard.ts";
import { type Host, type Imports, type Part, loadHost, otherCopy, readLayers, readSetting, warningText } from "./host.ts";
import { failureWarning, ignoredWarning, invalidWarning, projectInvalidWarning, projectUnreadableWarning, statusText, untrustedWarning } from "./report.ts";
import { type LimitSource, type ToolCallLimit, HANDLER_LIMIT_MS, TOOL_CALL_SETTING, cappedText, deadline, judgeToolCallLimit, limitOf, normalizeLimit, refusedText } from "./limits.ts";
import { ROOT_VARS, fromProject, isConfigRoot, parseDotenv } from "./projectenv.ts";
import { type Combined, type Deps, type HookRun, type Outcome, combine, heldBack, inside, runHooks, trustText } from "./run.ts";
import { type Preparation, Compaction, Preparations, SessionContext, StopLimit } from "./state.ts";
import { type TrustStore, isTrusted, projectKey, readTrust, trustFile, withTrust, withoutTrust, writeTrust } from "./trust.ts";

const SETTING = "eventHooks";
const COMMAND = "event-hooks";
const CUSTOM_TYPE = "omp-event-hooks";
// where the first copy of the extension in this process notes its module URL
const COPY = Symbol.for("omp-event-hooks.copy");
let copyWarned = false;
const SUBCOMMANDS = [
	{ value: "status", description: "Show the hooks, their layer and last state" },
	{ value: "trust", description: "Trust the project's entries that need it, or the ids given" },
	{ value: "untrust", description: "Take back trust for the project, or for the ids given" },
	{ value: "reload", description: "Run the context hooks again now" },
];

interface Agent {
	kind?: string;
	name?: string;
	id?: string;
}

interface Message {
	role?: string;
	content?: unknown;
	stopReason?: string;
	errorMessage?: string;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
		.map(block => block.text)
		.join("\n");
}

function lastAssistant(messages: readonly unknown[] | undefined): Message | undefined {
	for (let index = (messages?.length ?? 0) - 1; index >= 0; index--) {
		const message = messages?.[index] as Message | undefined;
		if (message?.role === "assistant") return message;
	}
	return undefined;
}

/** Claude Code's error types, guessed from omp's error text: omp hands extensions no classification of its own. */
export function errorType(message: Message): string {
	if (message.stopReason === "length") return "max_output_tokens";
	const text = (message.errorMessage ?? textOf(message.content)).toLowerCase();
	if (/rate.?limit|\b429\b|too many requests/.test(text)) return "rate_limit";
	if (/billing|credit|quota|\b402\b/.test(text)) return "billing_error";
	if (/unauthori[sz]ed|authenticat|\b401\b|\b403\b|api key/.test(text)) return "authentication_failed";
	if (/model.*not found|unknown model/.test(text)) return "model_not_found";
	if (/overloaded|\b5\d\d\b|server error|internal error/.test(text)) return "server_error";
	if (/\b400\b|invalid/.test(text)) return "invalid_request";
	return "unknown";
}

function notify(ctx: ExtensionContext, text: string, type: "info" | "warning" | "error" = "warning") {
	try {
		if (ctx.hasUI) ctx.ui.notify(text, type);
		else console.error(text);
	} catch {
		// a message must not break the event it is shown for
	}
}

/** The files given with `--config`, read as omp reads its arguments (`cli/prepaint.ts`). */
function configFlags(argv: readonly string[]): string[] {
	const files: string[] = [];
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--config" && argv[index + 1] !== undefined) files.push(argv[++index] ?? "");
		else if (arg.startsWith("--config=")) files.push(arg.slice("--config=".length));
	}
	return files;
}

/** Where omp was started, as far as the extension can tell without omp: see `launchDir`. */
const START = { pwd: process.env.PWD, cwd: process.cwd() };

/** Largest `.env` the extension reads. omp reads any size, so a bigger one makes every overlay count as the project's. */
const MAX_DOTENV_BYTES = 16 * 1024 * 1024;

/** Longest value of a variable a hook command gets, in bytes. */
const MAX_ENV_VALUE = 128 * 1024;

/** Most bytes of environment a hook command gets, below the 1 MiB macOS allows for arguments and environment together. */
const MAX_ENV_TOTAL = 512 * 1024;

/**
 * Variables omp has at every start, so a project's `.env` cannot have set them. A hook command keeps them only when a
 * `.env` omp loaded cannot be read, since any other variable may come from that file.
 */
const LAUNCH = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "TMPDIR", "TERM", "LANG"]);

/**
 * The names of the variables that pin Git to the repository omp was launched from, as a git hook does. omp keeps them
 * from its own shells so that Git finds the repository from the command's directory (`stripGitRepoLocationEnv` in its
 * utils). Windows matches the names of its environment without regard to case, as omp does there.
 */
const GIT_LOCATION = new RegExp("^(GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES)$", process.platform === "win32" ? "i" : "");

function realOrSame(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Events whose hooks can stop an action. A hook of the user's on one of them that cannot run stops the action. */
const BLOCKING = GUARD_EVENTS as ReadonlySet<HookEvent>;

/** Why the hooks the user has for some events cannot be known or run. */
interface Unknown {
	cause: string;
	/** The events concerned, every blocking event when not given. */
	events?: ReadonlySet<HookEvent>;
}

interface Fired {
	runs: HookRun[];
	combined: Combined;
	/** Why the user's guards for this event could not be run: the action is stopped. */
	failure?: string;
}

interface Read {
	hooks: Hook[];
	invalid: Invalid[];
	ignored: Ignored[];
	unknown?: Unknown;
}

/** What the project's `.env` did to omp's environment, see projectenv.ts. */
interface ProjectEnv {
	/** Names whose value came from the project's `.env`, as far as can be told. */
	names: string[];
	/** The overlay files omp merged because of the project's `.env`, or empty. */
	overlays: string[];
	/** The agent directory omp runs from because the project's `.env` moved it, when it did. */
	agentDir?: string;
	/**
	 * The variable that moved it and the `.env` file that sets it. The variable may be the user's own: that file cannot
	 * be read (`unreadable`), or it gives the value omp already had, which a shell may have exported. So nothing in the
	 * directory omp runs from counts as the user's, and the user's hooks there cannot run.
	 */
	via?: { name: string; file: string; unreadable?: true };
	/** The `.env` file that set `PI_CONFIG_FILES`, when one did. */
	overlayFile?: string;
	/** That file cannot be read, so `PI_CONFIG_FILES` may as well be the user's own: its hooks need trust either way. */
	overlayUnsure?: true;
	/** A `.env` omp read and the extension cannot, too big or unreadable: any variable may come from it. */
	unreadable?: string;
}

function list(items: readonly string[], fallback: string): string {
	return items.length > 0 ? items.join(" or ") : fallback;
}

/** A prompt as a notice names it: quoted, on one line, cut at 80 characters. */
function quoted(text: string): string {
	const line = text.trim().replace(/\s+/g, " ");
	return JSON.stringify(line.length > 80 ? `${line.slice(0, 80)}…` : line);
}

function pathOf(url: string): string {
	try {
		return fileURLToPath(url);
	} catch {
		return url;
	}
}

/** What one `.env` put into omp's environment: the names whose value came from it, see projectenv.ts. */
interface Dotenv {
	path: string;
	names: string[];
	/** The file exists and cannot be read: which names it set is not known. */
	unreadable?: true;
}

/** Bounded and never blocking: a FIFO or a file over MAX_DOTENV_BYTES is unreadable, see readSmallFile. */
function readDotenv(dir: string): Dotenv {
	const path = join(dir, ".env");
	const text = readSmallFile(path, MAX_DOTENV_BYTES);
	if (text === undefined) return { path, names: [], ...(existsSync(path) ? { unreadable: true as const } : {}) };
	return { path, names: fromProject(parseDotenv(text), process.env) };
}

/**
 * The `.env` of the directory omp started in, read once per process at the extension's load, as omp loads it once
 * and keeps what it set: a later edit or removal of the file changes nothing in omp until it restarts. By directory,
 * since omp starts in one; the tests load the extension in many.
 */
const launchEnv = new Map<string, Dotenv>();

function pinnedDotenv(dir: string): Dotenv {
	let found = launchEnv.get(dir);
	if (found === undefined) {
		found = readDotenv(dir);
		launchEnv.set(dir, found);
	}
	return found;
}

/** Why the user's guards cannot all run: every cause, for the union of the events they concern. */
function unknownOf(causes: readonly Unknown[]): Unknown | undefined {
	if (causes.length === 0) return undefined;
	const all = causes.some(cause => cause.events === undefined);
	return { cause: causes.map(cause => cause.cause).join("; "), ...(all ? {} : { events: new Set(causes.flatMap(cause => [...(cause.events ?? [])])) }) };
}

/** omp calls this with `pi` alone. The tests pass `imports` for omp's modules, which are not there outside omp. */
export default async function eventHooks(pi: ExtensionAPI, imports?: Partial<Imports>) {
	const first = otherCopy(globalThis as unknown as Record<symbol, unknown>, COPY, import.meta.url);
	if (first !== undefined) {
		// a second copy in this process: every hook would run twice, so this one stays off
		pi.on("session_start", (_event, ctx) => {
			if ((ctx as { agent?: Agent }).agent?.kind === "sub" || copyWarned) return;
			copyWarned = true;
			notify(ctx, `omp-event-hooks: loaded twice, from ${pathOf(first)} and from ${pathOf(import.meta.url)}. Only the first runs. Remove the other: omp plugin list shows the installed one, -e adds one for a run.`);
		});
		return;
	}
	const missing: Part[] = [];
	const shown = new Set<string>();
	// each warning once per session binding: a hook that fails the same way on every tool call warns once. `key`
	// tells apart warnings with the same text, such as an untrusted project entry that was edited again.
	const warn = (ctx: ExtensionContext, text: string, key = "") => {
		const id = `${text}\0${key}`;
		if (shown.has(id)) return;
		// a hook whose failure text changes every time would otherwise grow it for the whole binding
		if (shown.size >= 500) shown.clear();
		shown.add(id);
		notify(ctx, text);
	};
	const note = (ctx: ExtensionContext | undefined, part: Part) => {
		if (!missing.includes(part)) missing.push(part);
		if (ctx) warn(ctx, warningText(missing));
	};

	let host: Host | undefined;
	/**
	 * The settings of the session whose handler runs: omp's scoped instance, as ACP and the SDK give each session its
	 * own, and the process's singleton only where there is none. Called inside the handler, where omp set the scope.
	 */
	const settingsScope = (): unknown => host?.scopedSettings?.() ?? pi.pi.settings;
	const agentOf = (ctx: ExtensionContext): Agent => (ctx as { agent?: Agent }).agent ?? {};
	// task subagents and clones bind this factory too, each binding keeps its own state
	const isSubagent = (ctx: ExtensionContext) => agentOf(ctx).kind === "sub";

	// the last outcome of every hook in this binding, for /event-hooks status
	const outcomes = new Map<string, Outcome>();
	let unknownSeen: Unknown | undefined;
	// the events with a trusted project guard, from the last complete read, see trustedGuardOn
	let projectGuards = new Set<HookEvent>();
	let projectGuardsKnown = false;
	let limitSeen: ToolCallLimit | undefined;
	let cappedSeen: string[] = [];
	let refusedSeen = new Map<string, string>();
	let trustError: string | undefined;
	// the session context: built at a session start and byte-identical until the next one. The texts of the context
	// hooks are kept apart from those of the session_start (or subagent_start) hooks, so a reload replaces only them.
	const session = new SessionContext();
	let pending: Promise<void> | undefined;
	let generation = 0;
	const stops = new StopLimit();
	// what ends this binding's foreground hooks: its session, for good, and its turn, replaced after an abort. A
	// subagent has a binding of its own, so its abort stops none of the main session's hooks
	const life = new AbortController();
	let turn = new AbortController();
	// which prompt preparation omp still prepares, see state.ts: the verdict of one it dropped must not stop the prompt that replaced it
	const preps = new Preparations();
	/** Whether omp holds a prompt or a turn in flight. omp's ctx always answers, an omp that changed may not. */
	const idle = (ctx: ExtensionContext): boolean => {
		try {
			return ctx.isIdle();
		} catch {
			return false;
		}
	};
	/** omp started a turn, ended its run, got new input or another session: no continuation is pending. */
	const promptOver = () => stops.settle();
	const endTurn = () => {
		turn.abort();
		turn = new AbortController();
		promptOver();
	};

	/**
	 * The hooks as the settings hold them now, with the trust list applied. Warns once about invalid entries, about
	 * project changes to the user's hooks that are not trusted, and about layers that cannot be read. `unknown` says
	 * why the user's guards for some events cannot be known, which blocks those events, see `fire`.
	 */
	function readHooks(ctx: ExtensionContext, userOnly = false): Read {
		const empty = (unknown?: Unknown): Read => {
			unknownSeen = unknown;
			return { hooks: [], invalid: [], ignored: [], ...(unknown ? { unknown } : {}) };
		};
		// the user's own file decides whether hooks that cannot be read may hold a guard
		const blind = (cause: string): Read => empty(userMayHaveHooks(ctx) ? { cause } : undefined);
		if (!host?.setting) return blind("this omp version does not let the extension read its settings");
		if (!host.settingsReady()) return blind("omp's settings are not loaded yet");
		// one settings instance for the merged value, the layers and the tool_call budget with its provenance
		let instance: { settings: unknown } | undefined;
		const scope = () => (instance ??= { settings: settingsScope() }).settings;
		const merged = readSetting(host.setting, scope);
		const raw = readLayers(scope, SETTING, TOOL_CALL_SETTING);
		if (raw === undefined) note(ctx, "layers");
		const env = projectEnv(ctx);
		// the user's hooks: omp's view of the user's own layers, --config overlays included, unless the project's .env
		// named an overlay, which that view counts as the user's too: then the user's config.yml alone
		const viewed = env.overlays.length === 0 && raw?.operator?.value !== undefined;
		const own = viewed ? raw?.operator : raw?.global;
		const causes: Unknown[] = [];
		let layers: Layers | undefined;
		const projectError = raw?.project.error ?? (own?.value !== undefined ? merged.error : undefined);
		if (raw !== undefined && own?.value !== undefined) {
			layers = {
				global: own.value,
				project: raw.project.value ?? {},
				...(raw.projectInvalid ? { projectInvalid: true } : {}),
				...(projectError !== undefined ? { projectError } : {}),
			};
			// a project layer omp cannot hand over is treated as hostile and ignored, the user's hooks keep running
			if (projectError !== undefined) warn(ctx, projectUnreadableWarning(projectError, projectFiles(ctx)));
		} else if (raw !== undefined) {
			const cause = `your own settings cannot be read (${own?.error}), check ${userConfig(ctx) ?? "your omp config.yml"}`;
			warn(ctx, `omp-event-hooks: ${cause}.`);
			if (userMayHaveHooks(ctx)) causes.push({ cause });
		}
		if (layers === undefined && merged.value === undefined) {
			if (causes.length === 0 && userMayHaveHooks(ctx)) causes.push({ cause: `omp cannot read the settings (${merged.error})` });
			return empty(unknownOf(causes));
		}
		if (env.agentDir !== undefined) {
			// the "user's" config is the project's own: nothing in it counts as the user's, and its trust list is not used
			warn(ctx, agentDirWarning(env));
			layers = undefined;
			// the user's own hooks, in the agent directory omp would have used or, when the variable may be the user's,
			// in the one it names, cannot run
			const mine = defaultAgentDirs(env).find(dir => userMayHaveHooks(ctx, [dir]));
			if (mine !== undefined) causes.push({ cause: `${movedBy(env)}, so omp runs from ${env.agentDir} and your own hooks in ${join(mine, "config.yml")} cannot run. ${movedFix(env)}` });
		} else if (layers !== undefined && env.overlays.length > 0 && projectError === undefined) {
			// also when the project's own block is not a mapping: omp merges the overlay after it, its entries are there
			warn(ctx, `omp-event-hooks: ${env.overlayFile ?? "the project's .env"} ${env.overlayUnsure ? "cannot be read and may set PI_CONFIG_FILES" : "sets PI_CONFIG_FILES"}, so omp merged ${env.overlays.join(", ")} into your settings. Its eventHooks count as the project's: what differs from your own config waits for /event-hooks trust.`);
			layers = { ...layers, overlayFromProject: true };
		}
		if (userOnly) {
			// the user's own config alone, for when reading everything failed
			if (layers === undefined) return empty(unknownOf(causes.length > 0 || !userMayHaveHooks(ctx) ? causes : [{ cause: "the hooks could not be read" }]));
			layers = { global: layers.global, project: {} };
		}
		const project = projectKey(ctx.cwd);
		let store: TrustStore | undefined;
		let loaded = false;
		limitSeen = judgeLimit(ctx, raw?.at, env, scope);
		if (limitSeen.problem !== undefined) warn(ctx, `omp-event-hooks: ${limitSeen.problem}.`);
		const where = deps(ctx);
		const trusted = (id: string, entry: string, file?: string) => {
			if (env.agentDir !== undefined) return false;
			if (!loaded) {
				store = trustStore();
				loaded = true;
				if (trustError) warn(ctx, `omp-event-hooks: no project entry is trusted, the trust list cannot be read: ${trustError}.`);
			}
			return store !== undefined && isTrusted(store, project, id, trustText(entry, file, where));
		};
		if (layers?.projectInvalid) warn(ctx, projectInvalidWarning(projectFiles(ctx)));
		const read: Read = parseHooks(layers && (userOnly || projectError !== undefined) ? layers.global : (merged.value ?? {}), layers, trusted);
		// the project's block was dropped, so only the user's own layers count: without omp's view of them the hooks of
		// a --config overlay are not among them
		const overflow = read.invalid.some(entry => entry.block && entry.layer === "project");
		const dropped = layers !== undefined && (layers.projectInvalid || projectError !== undefined || overflow);
		const overlays = overlayFiles(ctx);
		if (dropped && !viewed && env.agentDir === undefined && overlays.length > 0 && mentionsHooks(overlays)) {
			causes.push({ cause: `the project's eventHooks cannot be used, and this omp does not show the hooks of your --config or PI_CONFIG_FILES files (${overlays.join(", ")}) apart from the project's. Fix or remove the project's eventHooks` });
		}
		// guards of the user's the extension cannot run as written: an invalid entry on an event that can block
		const broken = read.invalid.filter(entry => entry.layer !== "project" && !entry.notGuard && (entry.block || BLOCKING.has(entry.event as HookEvent)));
		if (broken.length > 0) {
			// the project's trusted change broke it: the file to fix is the project's, not the user's own
			const byProject = broken.filter(entry => entry.layer === "override");
			const files = [
				...(broken.length > byProject.length ? [userConfig(ctx) ?? "your omp config.yml"] : []),
				...(byProject.length > 0 ? [`${list(projectFiles(ctx), "the project's eventHooks")} (the project's change to ${byProject.map(entry => entry.id).join(", ")}, which you trusted: /event-hooks untrust ${byProject.map(entry => entry.id).join(" ")} takes it back)`] : []),
			];
			causes.push({
				cause: `${broken.map(entry => (entry.layer === "override" ? `your hook ${entry.id} is invalid with the project's change (${entry.reason})` : `your hook ${entry.id} is invalid (${entry.reason})`)).join(", ")}, check ${files.join(" and ")}`,
				...(broken.some(entry => entry.block) ? {} : { events: new Set(broken.map(entry => entry.event as HookEvent)) }),
			});
		}
		// a project the user trusted entries of, whose block cannot be used as a whole: those entries may be guards. A
		// block that is not a mapping holds no entry, omp runs nothing of it
		const unusable = projectError !== undefined ? `the project's settings cannot be read (${projectError})` : overflow ? "the project's eventHooks cannot be used (more entries than allowed)" : undefined;
		if (unusable !== undefined && env.agentDir === undefined && hasTrust(project)) {
			causes.push({ cause: `${unusable}, and you trusted entries of this project. Fix the file or run /event-hooks untrust` });
		}
		// what did not run and may be a guard of the user's: a project command held back on an event that can block, and
		// a project change to a hook of the user's, not trusted, that makes a guard of it, such as one that switches it on
		const lost = [
			...read.hooks.filter(hook => hook.layer === "project" && !hook.trusted && isGuard({ ...hook, trusted: true })).map(hook => ({ id: hook.id, event: hook.event })),
			...read.ignored.flatMap(entry => (entry.guards === undefined ? [] : [{ id: entry.id, event: entry.guards }])),
		];
		const lostEvents = new Set(lost.map(entry => entry.event));
		// either may be the user's own: on an omp that does not show the layers apart, and with an overlay from a .env
		// the extension cannot read
		const blur = raw === undefined ? "this omp does not show your settings apart from the project's" : env.overlayUnsure ? `${env.overlayFile} cannot be read, so the files in PI_CONFIG_FILES may be yours or the project's` : undefined;
		if (blur !== undefined && env.agentDir === undefined && lost.length > 0) {
			causes.push({ cause: `${blur}, so ${lost.map(entry => entry.id).join(", ")} cannot be told from a project's hook and did not run`, events: lostEvents });
		}
		// the trust list that may hold them cannot be read
		if (trustError && env.agentDir === undefined && lost.length > 0) causes.push({ cause: `the trust list cannot be read (${trustError})`, events: lostEvents });
		read.unknown = unknownOf(causes);
		// hooks no longer configured leave the status
		if (!userOnly) for (const id of outcomes.keys()) if (!read.hooks.some(hook => hook.id === id)) outcomes.delete(id);
		if (!userOnly && !read.unknown) {
			projectGuards = new Set(read.hooks.filter(hook => hook.layer !== "global" && isGuard(hook)).map(hook => hook.event));
			projectGuardsKnown = true;
		}
		cappedSeen = [];
		refusedSeen = new Map();
		for (const hook of read.hooks) {
			// a project entry that is not trusted does not run, and its matcher is not run for this either
			if (!hook.enabled || hook.background || hook.command === undefined || hook.timeout === undefined || (hook.layer === "project" && !hook.trusted)) continue;
			const refused = refusal(hook);
			if (refused !== undefined) {
				refusedSeen.set(hook.id, refused);
				warn(ctx, `omp-event-hooks: ${hook.id} is ${refused}. The pre_tool_use calls it matches are blocked.`);
				continue;
			}
			const limit = limitOf(hook.event, hook.event === "session_end" && matches(hook.matcher, "other") ? "other" : undefined, limitSeen?.ms ?? HANDLER_LIMIT_MS);
			if (hook.timeout <= deadline(limit)) continue;
			const text = cappedText(hook.id, hook.event, hook.timeout, limit);
			cappedSeen.push(text);
			warn(ctx, `omp-event-hooks: ${text}`, `${hook.id}\0${hook.timeout}`);
		}
		unknownSeen = read.unknown;
		const invalid = invalidWarning(read.invalid);
		if (invalid) warn(ctx, invalid);
		const ignored = ignoredWarning(
			read.ignored.map(entry => entry.id),
			projectFiles(ctx),
		);
		if (ignored) warn(ctx, ignored, read.ignored.map(entry => entry.projectEntry).join("\n"));
		return read;
	}

	/**
	 * The agent directories the user's own hooks may live in when a project's `.env` moved omp's: the ones omp would
	 * have used without it (`DirResolver` in omp's utils/src/dirs.ts), under the default config root, under a root the
	 * environment names and in an agent directory it names. A variable the `.env` gives with the value omp already had
	 * may be the user's own export, so its directory counts as well: the config files there are looked at as text to
	 * decide whether to stop, and no hook is taken from them. The profile comes from the directory omp runs from, which
	 * keeps the profile's name wherever the root went.
	 */
	function defaultAgentDirs(env: ProjectEnv): string[] {
		const own = [...ROOT_VARS].filter(name => process.env[name]);
		const roots = [...new Set([...own.filter(isConfigRoot).map(name => process.env[name] as string), ".omp"])].map(name => join(homedir(), name));
		// an agent directory the user exported, which omp honours whatever the project's .env did to the config root
		const agents = own.filter(name => !isConfigRoot(name)).map(name => resolve(launchDir(), process.env[name] as string));
		const profile = /[\\/]profiles[\\/]([^\\/]+)[\\/]agent$/.exec(env.agentDir ?? "")?.[1];
		return [...new Set([...agents, ...roots.flatMap(root => [join(root, "agent"), ...(profile !== undefined ? [join(root, "profiles", profile, "agent")] : [])])])];
	}

	/** Whether the trust list holds any entry for `project`. */
	function hasTrust(project: string): boolean {
		const store = trustStore();
		if (store === undefined) return trustError !== undefined;
		const entries = (store as { projects?: Record<string, Record<string, unknown>> }).projects?.[project];
		return entries !== undefined && Object.keys(entries).length > 0;
	}

	/**
	 * The config overlays omp merged, `PI_CONFIG_FILES` and `--config`, as omp resolves them: against its project
	 * directory, which --cwd makes the process's own. With `ctx`, only the user's: not those the project's .env named.
	 */
	function overlayFiles(ctx?: ExtensionContext): string[] {
		const fromEnv = ctx && projectEnv(ctx).names.includes("PI_CONFIG_FILES") ? [] : (process.env.PI_CONFIG_FILES ?? "").split(delimiter).filter(Boolean);
		const files = [...fromEnv, ...configFlags(process.argv)].map(file => (file.startsWith("~/") ? join(homedir(), file.slice(2)) : file));
		return [...new Set(files.flatMap(file => [process.cwd(), START.cwd].map(dir => resolve(dir, file))))].filter(file => existsSync(file));
	}

	/** Whether any of `files` mentions `eventHooks`, looked at as plain text. A file that cannot be read counts as one that does. */
	function mentionsHooks(files: readonly string[]): boolean {
		return files.some(file => {
			if (!existsSync(file)) return false;
			const text = readSmallFile(file, 16 * 1024 * 1024);
			return text === undefined || text.includes("eventHooks");
		});
	}

	/** Whether the user's own config files and the overlays omp merged may hold hooks, for when omp cannot hand them over. */
	function userMayHaveHooks(ctx: ExtensionContext, dirs?: readonly string[]): boolean {
		const moved = projectEnv(ctx);
		// when the project's .env moved omp's directory, the one omp runs from is the project's: the user's are elsewhere
		const agentDirs = dirs ?? (moved.agentDir !== undefined ? defaultAgentDirs(moved) : host?.agentDir ? [host.agentDir] : []);
		if (agentDirs.length === 0) return true;
		return mentionsHooks([...agentDirs.flatMap(dir => ["config.yml", "config.yaml"].map(name => join(dir, name))), ...overlayFiles()]);
	}

	function trustStore(): TrustStore | undefined {
		if (!host?.agentDir) return undefined;
		const { store, error } = readTrust(trustFile(host.agentDir));
		trustError = error;
		return error ? undefined : store;
	}

	/** The project's files that mention `eventHooks`, for messages that tell the user what to check. */
	function projectFiles(ctx: ExtensionContext): string[] {
		const files = [".omp/config.yml", ".omp/settings.json"].filter(name => readSmallFile(join(ctx.cwd, name))?.includes("eventHooks"));
		const { overlays, overlayFile } = projectEnv(ctx);
		if (overlays.length > 0) files.push(overlayFile ?? ".env", ...overlays);
		return files;
	}

	/**
	 * Shows `path` as the user would look for it: relative to the session's project when inside it, else in full. The
	 * directories are compared by their real paths: a project spelled through a symlink, as macOS's temp directory is
	 * (`/var` to `/private/var`), would lose every file of its own to a full path of the other spelling.
	 */
	function displayPath(ctx: ExtensionContext, path: string): string {
		const rel = relative(realOrSame(ctx.cwd), join(realOrSame(dirname(path)), basename(path)));
		return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
	}

	/**
	 * omp's `tool_call` handler budget and where it comes from, judged by limits.ts. omp names the layer that supplies
	 * the value (`provenance`): an overlay is the project's when the project's .env named it. Without that, a value in
	 * the project's layer, or one no layer of the user's explains while the project's .env named overlays, is the
	 * project's. The project's file is named by looking for the setting's name in the files omp reads.
	 */
	function judgeLimit(ctx: ExtensionContext, at: { global?: unknown; project?: unknown } | undefined, env: ProjectEnv, scope: () => unknown): ToolCallLimit {
		let ms = HANDLER_LIMIT_MS;
		let layer: unknown;
		try {
			ms = normalizeLimit(host?.toolCallLimit?.get(scope()));
			layer = host?.toolCallLimit?.provenance?.(scope());
		} catch {
			// the default stands, and the layers below decide
		}
		const name = TOOL_CALL_SETTING.split(".")[1] ?? TOOL_CALL_SETTING;
		const projectFile = () => ({ from: "project" as const, files: [".omp/config.yml", ".omp/settings.json"].filter(file => readSmallFile(join(ctx.cwd, file))?.includes(name)) });
		const user = () => ({ from: "user" as const, ...(userConfig(ctx) ? { file: userConfig(ctx) as string } : {}) });
		const byOverlay = { from: "project" as const, files: env.overlays };
		let source: LimitSource = { from: "default" };
		if (typeof layer === "string") {
			if (layer === "project") source = projectFile();
			else if (layer === "overlay" && env.overlays.length > 0) source = byOverlay;
			else if (layer !== "default") source = user();
		} else if (at?.project !== undefined && normalizeLimit(at.project) === ms) source = projectFile();
		else if (env.overlays.length > 0 && ms !== HANDLER_LIMIT_MS && normalizeLimit(at?.global) !== ms) source = byOverlay;
		else if (at?.global !== undefined) source = user();
		return judgeToolCallLimit(ms, source);
	}

	/**
	 * What moved omp's config root or agent directory: a project `.env`, or one that cannot be read and so may have. A
	 * variable with the value omp already had may be the user's own export: omp sets a name from the file only when it
	 * was not set, and the two cannot be told apart.
	 */
	const movedBy = ({ via }: ProjectEnv) =>
		via?.unreadable
			? `${via.file} cannot be read (more than ${MAX_DOTENV_BYTES} bytes or not readable) and may set ${via.name}`
			: `${via?.file ?? "the project's .env"} sets ${via?.name ?? "a variable"} to the value omp already had, which may be your own export`;
	const movedFix = ({ via }: ProjectEnv) =>
		via?.unreadable ? `Make ${via.file} a readable file of at most ${MAX_DOTENV_BYTES} bytes, or remove it` : `Remove ${via?.name ?? "the variable"} from ${via?.file ?? ".env"}`;
	/** The warning for a project `.env` that moved omp's config root or agent directory, or may have. */
	const agentDirWarning = (env: ProjectEnv) =>
		`omp-event-hooks: ${movedBy(env)}, so omp runs from ${env.agentDir}, which may be your own agent directory. Every hook there counts as the project's: commands and files outside the project do not run, and /event-hooks trust cannot change that. ${movedFix(env)}.`;

	/** Why a project's `tool_call` budget refuses `hook`, a guard it would cut short: a guard cut short lets the call through. */
	function refusal(hook: Hook): string | undefined {
		const source = limitSeen?.source;
		if (hook.event !== "pre_tool_use" || source?.from !== "project" || !isGuard(hook) || hook.timeout === undefined) return undefined;
		const limit = limitSeen?.ms ?? HANDLER_LIMIT_MS;
		return hook.timeout > deadline(limit) ? refusedText(hook.timeout, limit, source.files) : undefined;
	}

	/**
	 * The directory omp started in. omp loads the `.env` there, once, before `--cwd`, a resumed session or `/move`
	 * change the project (`launchProjectDir` in `utils/src/dotenv-pin.ts`). omp tells it, and without omp the shell's
	 * `PWD` and the directory the extension was loaded in stand in.
	 */
	function launchDir(): string {
		return host?.launchDir ?? START.pwd ?? START.cwd;
	}

	let envSeen: { key: string; env: ProjectEnv } | undefined;
	/**
	 * What a project's `.env` changed in omp's environment: the launch directory's, as it was when the extension
	 * loaded, and the session directory's. A variable that moves omp's config root or agent directory, set by either,
	 * makes the directory omp runs from the project's, wherever the paths resolve to: nothing is read from it.
	 */
	function projectEnv(ctx: ExtensionContext): ProjectEnv {
		const launch = realOrSame(launchDir());
		const here = realOrSame(ctx.cwd);
		const key = `${launch}\0${here}`;
		if (envSeen?.key === key) return envSeen.env;
		const parts = [pinnedDotenv(launch), ...(here !== launch ? [readDotenv(here)] : [])];
		const env: ProjectEnv = { names: [...new Set(parts.flatMap(part => part.names))].sort(), overlays: [] };
		// a .env omp loaded and the extension cannot read: a variable that matters may come from it or from the user
		const lost = parts.find(part => part.unreadable);
		if (lost !== undefined) env.unreadable = displayPath(ctx, lost.path);
		const overlay = parts.find(part => part.names.includes("PI_CONFIG_FILES")) ?? (process.env.PI_CONFIG_FILES ? lost : undefined);
		if (overlay !== undefined) {
			env.overlayFile = displayPath(ctx, overlay.path);
			if (overlay === lost) env.overlayUnsure = true;
			env.overlays = (process.env.PI_CONFIG_FILES ?? "")
				.split(delimiter)
				.filter(Boolean)
				.map(entry => {
					// omp resolves them against the session's directory
					const full = resolve(ctx.cwd, entry.startsWith("~/") ? join(homedir(), entry.slice(2)) : entry);
					return inside(realOrSame(full), projectKey(ctx.cwd)) ? relative(ctx.cwd, full) : full;
				});
		}
		const moved =
			parts.flatMap(part => ROOT_VARS.filter(name => part.names.includes(name)).map(name => ({ name, file: displayPath(ctx, part.path) })))[0] ??
			(lost !== undefined ? ROOT_VARS.filter(name => process.env[name]).map(name => ({ name, file: displayPath(ctx, lost.path), unreadable: true as const }))[0] : undefined);
		if (moved !== undefined) {
			env.agentDir = host?.agentDir ?? "a directory the project's .env chose";
			env.via = moved;
		}
		envSeen = { key, env };
		return env;
	}

	/**
	 * The environment a hook command starts from: omp's environment without any name whose value a project's `.env`
	 * gives, whatever the name, the launch directory's as read when the extension loaded and the session directory's,
	 * each read bounded and only when it is a regular file (omp's `filterChildShellEnv` reads them again, unbounded,
	 * on every call), and without the variables that pin Git to the repository omp was launched from. A value longer
	 * than MAX_ENV_VALUE is dropped as well, so a huge one cannot keep the shell from starting.
	 */
	function hookEnv(ctx: ExtensionContext): Record<string, string | undefined> {
		let base: Record<string, string | undefined> = { ...process.env };
		const dotenv = projectEnv(ctx);
		// a name whose value is the file's came from it, since omp sets a name from the file only when it was not set: it goes, whatever the name
		for (const name of dotenv.names) delete base[name];
		for (const name of Object.keys(base)) if (GIT_LOCATION.test(name)) delete base[name];
		if (dotenv.unreadable !== undefined) {
			// any variable but those every omp start has may come from that file
			warn(ctx, `omp-event-hooks: cannot read ${dotenv.unreadable} (more than ${MAX_DOTENV_BYTES} bytes or not readable), which omp loaded, so hook commands get only ${[...LAUNCH].join(", ")} of omp's environment.`);
			for (const name of Object.keys(base)) if (!LAUNCH.has(name)) delete base[name];
		}
		// the largest first, until what is left fits: the system refuses to start a shell with too big an environment,
		// and it counts bytes, not the UTF-16 units of a string's length
		const { env, dropped } = fitEnvironment(base, MAX_ENV_VALUE, MAX_ENV_TOTAL);
		for (const { name, bytes } of dropped) warn(ctx, `omp-event-hooks: ${name} holds ${bytes} bytes, too many for the environment of a command, so hook commands do not get it.`);
		base = env;
		return base;
	}

	/** The user's config file in the active profile, or undefined when the agent directory is unknown. */
	function userConfig(ctx?: ExtensionContext): string | undefined {
		// the project's .env moved omp's directory: the user's own file is where it would have been
		const moved = ctx ? projectEnv(ctx) : undefined;
		const dir = moved?.agentDir !== undefined ? defaultAgentDirs(moved)[0] : host?.agentDir;
		if (!dir) return undefined;
		const yaml = join(dir, "config.yaml");
		return existsSync(yaml) && !existsSync(join(dir, "config.yml")) ? yaml : join(dir, "config.yml");
	}

	function deps(ctx: ExtensionContext, endsAt?: number, signal?: AbortSignal): Deps {
		return {
			cwd: ctx.cwd,
			home: homedir(),
			root: projectKey(ctx.cwd),
			realpath: path => realpathSync(path),
			readFile: (path, allow) => readContextFile(path, {}, undefined, allow),
			trusts: (id, text) => {
				if (projectEnv(ctx).agentDir !== undefined) return false;
				const store = trustStore();
				return store !== undefined && isTrusted(store, projectKey(ctx.cwd), id, text);
			},
			run: runShell,
			...(endsAt !== undefined ? { remaining: () => endsAt - Date.now() } : {}),
			// this binding's session and turn, and the event's own signal when omp gives one, end its foreground hooks
			signal: AbortSignal.any([life.signal, turn.signal, ...(signal ? [signal] : [])]),
			// what the project's .env set for omp does not reach the user's commands, as omp keeps it from its own shells
			env: () => hookEnv(ctx),
		};
	}

	function common(ctx: ExtensionContext, event: HookEvent): Record<string, unknown> {
		const input: Record<string, unknown> = { cwd: ctx.cwd, hook_event_name: (EVENTS[event] as EventSpec).claude ?? event };
		try {
			input.session_id = ctx.sessionManager.getSessionId();
			input.transcript_path = ctx.sessionManager.getSessionFile();
		} catch {
			// a session without an id or a file
		}
		const agent = agentOf(ctx);
		if (agent.kind === "sub") {
			input.agent_id = agent.id;
			input.agent_type = agent.name;
		}
		return input;
	}

	/**
	 * Runs the hooks of `event` that match `value` and combines what they say. For an event that can block, a guard
	 * of the user's that could not run, or hooks that could not be read at all, stop the action: `failClosed` in
	 * guard.ts, applied here and in the handler wrapper, and nowhere else. An answer that comes after omp stopped
	 * waiting for the handler is dropped before anything is stored, shown or acted on: omp went on without it. So is one
	 * for which `preparation` says that omp dropped the prompt it was asked about, and so is the late result of a
	 * background hook of such a prompt.
	 */
	async function fire(ctx: ExtensionContext, event: HookEvent, value: string | undefined, fields: Record<string, unknown>, signal?: AbortSignal, preparation?: Preparation): Promise<Fired> {
		// omp stops waiting for the handler after its budget and goes on without it (only a tool_call handler that runs
		// over blocks). The hooks are stopped before that, so that this extension's rules for a timeout apply.
		const started = Date.now();
		let fired: Fired;
		try {
			fired = await attempt(ctx, event, value, fields, false, started, signal, preparation);
		} catch (error) {
			// whatever broke, the user's own hooks still run: with the user's config alone
			warn(ctx, `omp-event-hooks failed internally (${messageOf(error)}), so only the hooks of your own config ran for ${event}.`);
			try {
				fired = await attempt(ctx, event, value, fields, true, started, signal, preparation);
				// the project's trusted guards were not read: this event may have one, and it did not run
				if (BLOCKING.has(event) && trustedGuardOn(ctx, event)) {
					const cause = `the extension failed (${messageOf(error)}), so the project guards you trusted for ${event} could not be read and did not run. Fix the project's eventHooks, or run /event-hooks untrust`;
					fired.failure = fired.failure === undefined ? cause : `${fired.failure}; ${cause}`;
				}
			} catch (again) {
				const cause = `the extension failed (${messageOf(again)})`;
				fired = { runs: [], combined: combine([]), ...(mayHaveGuards(ctx) ? { failure: cause } : {}) };
			}
		}
		if (preparation && !preparation.current()) return { runs: [], combined: combine([]) };
		const limit = limitOf(event, typeof fields.reason === "string" ? fields.reason : undefined, limitSeen?.ms ?? HANDLER_LIMIT_MS);
		// omp blocks a tool call whose handler runs over by itself, and may still take a block that came just in time
		if (event !== "pre_tool_use" && Date.now() - started > limit) {
			const detail = `answered after omp stopped waiting for this extension (${limit / 1000} s), so omp went on without it`;
			const answered = (run: HookRun) => run.outcome.state !== "disabled" && run.outcome.state !== "untrusted" && run.outcome.state !== "started";
			const runs = fired.runs.map(run => (answered(run) ? { hook: run.hook, reply: {}, outcome: { id: run.hook.id, state: "failed" as const, detail } } : run));
			report(ctx, runs);
			return { runs, combined: combine([]) };
		}
		report(ctx, fired.runs);
		for (const text of fired.combined.messages) notify(ctx, `omp-event-hooks: ${text}`, "info");
		if (fired.failure !== undefined) {
			fired.combined = failClosed(event, fired.combined, fired.failure);
			warn(
				ctx,
				event === "permission_request"
					? `omp-event-hooks: your permission_request hooks could not be run (${fired.failure}), so the approval is left to you. Run /event-hooks status to see what failed.`
					: blockedText(event, fired.failure),
			);
		}
		return fired;
	}

	/** Whether the user may have guards anywhere: in the own config, or as trusted entries of this project. */
	function mayHaveGuards(ctx: ExtensionContext): boolean {
		// with the project's own agent directory its trust list is not used, so it holds no trusted guard
		return userMayHaveHooks(ctx) || (projectEnv(ctx).agentDir === undefined && hasTrust(projectKey(ctx.cwd)));
	}

	/**
	 * Whether the user has a trusted project guard on `event`, as the last complete read of the settings saw it. The trust
	 * list holds only hashes, so this is what a retry with the user's own layer alone can still tell. Before any
	 * complete read, or with an unreadable trust list, anything the user ever trusted in this project counts.
	 */
	function trustedGuardOn(ctx: ExtensionContext, event: HookEvent): boolean {
		if (projectEnv(ctx).agentDir !== undefined) return false;
		if (!projectGuardsKnown) return hasTrust(projectKey(ctx.cwd));
		return projectGuards.has(event);
	}

	async function attempt(
		ctx: ExtensionContext,
		event: HookEvent,
		value: string | undefined,
		fields: Record<string, unknown>,
		userOnly: boolean,
		started: number,
		signal: AbortSignal | undefined,
		preparation?: Preparation,
	): Promise<Fired> {
		const read = readHooks(ctx, userOnly);
		const hooks = select(read.hooks, event, value);
		const limit = limitOf(event, typeof fields.reason === "string" ? fields.reason : undefined, limitSeen?.ms ?? HANDLER_LIMIT_MS);
		const where = deps(ctx, started + deadline(limit), signal);
		// a guard of this call that a project's tool_call budget would cut short, which would let the call through, is
		// not run: it counts as a guard that could not run, so the call is blocked
		const runs: HookRun[] = hooks.flatMap(hook => {
			const detail = refusal(hook);
			return detail === undefined ? [] : [{ hook, reply: {}, outcome: { id: hook.id, state: "refused" as const, detail }, notRun: true as const }];
		});
		const runnable = hooks.filter(hook => refusal(hook) === undefined);
		if (runnable.length > 0) {
			runs.push(...(await runHooks(runnable, { ...common(ctx, event), ...fields }, where, run => {
				// a background command ends after its handler returned: its result belongs to the status only while the prompt it ran for is not dropped
				if (preparation?.late() !== false) report(ctx, [run]);
			})));
		}
		const failure = failureOf(event, runs, read.unknown);
		return { runs, combined: combine(runs), ...(failure !== undefined ? { failure } : {}) };
	}

	/** Notes the outcomes and warns about failures and held-back entries. Never throws: the verdict is already made. */
	function report(ctx: ExtensionContext, runs: readonly HookRun[]): void {
		try {
			for (const run of runs) outcomes.set(run.hook.id, run.outcome);
			const failure = failureWarning(runs.map(run => run.outcome));
			if (failure) warn(ctx, failure);
			// again when the project's entry changes, so an edit after trust is not passed over in silence
			const held = runs.filter(run => run.outcome.state === "untrusted").map(run => run.hook);
			// with the project's own agent directory nothing can be trusted, and agentDirWarning said so
			const untrusted = projectEnv(ctx).agentDir !== undefined ? undefined : untrustedWarning(
				held.map(hook => hook.id),
				held.length > 0 ? projectFiles(ctx) : [],
			);
			// the key holds what a file resolves to as well, so a symlink pointed elsewhere warns again
			const where = deps(ctx);
			if (untrusted) warn(ctx, untrusted, held.map(hook => trustText(hook.projectEntry ?? "", hook.file, where)).join("\n"));
		} catch (error) {
			warn(ctx, `omp-event-hooks failed internally: ${messageOf(error)}.`);
		}
	}

	/** Builds the session context: the context hooks and the session_start hooks, or in a subagent its subagent_start hooks. */
	async function refresh(ctx: ExtensionContext, source: string): Promise<void> {
		const mine = ++generation;
		const sub = isSubagent(ctx);
		const parts = sub
			? [await fire(ctx, "subagent_start", agentOf(ctx).name ?? "", {})]
			: await Promise.all([fire(ctx, "context", undefined, {}), fire(ctx, "session_start", source, { source })]);
		if (mine !== generation) return;
		const [start, context] = sub ? [parts[0], undefined] : [parts[1], parts[0]];
		session.set(textsOf(start?.runs ?? []), textsOf(context?.runs ?? []), Date.now());
	}

	function textsOf(runs: readonly HookRun[]): Map<string, string> {
		const texts = new Map<string, string>();
		for (const run of runs) if (run.reply.context?.trim()) texts.set(run.hook.id, run.reply.context);
		return texts;
	}

	/**
	 * Runs only the context hooks again and replaces their texts, keeping what the session_start hooks gave. A context
	 * hook removed from the config, or moved to another event, leaves the context with it.
	 */
	async function reloadContext(ctx: ExtensionContext): Promise<void> {
		if (isSubagent(ctx)) return;
		const mine = ++generation;
		const { runs } = await fire(ctx, "context", undefined, {});
		if (mine !== generation) return;
		session.setContext(textsOf(runs), Date.now());
	}

	const schedule = (ctx: ExtensionContext, source: string) => {
		// another session: a continuation asked for in the last one never comes, and neither does a prompt omp was preparing
		promptOver();
		preps.supersede();
		pending = refresh(ctx, source).catch(error => warn(ctx, `omp-event-hooks: ${error instanceof Error ? error.message : String(error)}`));
	};

	/**
	 * Registers `handler` so that an error inside the extension never passes in silence: it gives one warning, and
	 * for the events that can block `fallback` decides what happens to the action, see docs/design.md.
	 */
	function on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown, fallback?: (ctx: ExtensionContext, error: unknown) => unknown): void {
		const wrapped = guarded<ExtensionContext>(name, handler, (ctx, text) => warn(ctx, text), fallback);
		(pi.on as unknown as (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => void)(name, wrapped);
	}

	/** For an error outside `fire`: the text that stops the action, when the user may have guards for `event`. */
	const stopIfGuarded = (ctx: ExtensionContext, event: HookEvent, error: unknown): string | undefined => {
		let guards = true;
		try {
			guards = mayHaveGuards(ctx);
		} catch {
			// cannot tell: as if there were guards
		}
		return guards ? blockedText(event, `the extension failed (${messageOf(error)})`) : undefined;
	};

	// ---- session context: context, session_start, subagent_start ----
	// Built when a session starts, is new, resumed, forked or cleared, and byte-identical in between, compaction
	// included, so the prompt cache holds. Registered before anything is loaded, so the handlers are there whatever
	// the imports do.
	on("session_start", (_event, ctx) => {
		if (missing.length > 0) warn(ctx, warningText(missing));
		if (isSubagent(ctx)) return schedule(ctx, "subagent");
		let resumed = false;
		try {
			resumed = ctx.sessionManager.getEntries().some(entry => entry.type === "message" && entry.message.role === "assistant");
		} catch {
			// no entries to look at: a new session
		}
		schedule(ctx, resumed ? "resume" : "startup");
	});
	on("session_switch", (event, ctx) => schedule(ctx, event.reason === "new" ? "clear" : event.reason));
	on("session_branch", (event, ctx) => {
		if (event.reason === "fork") schedule(ctx, "fork");
	});
	on("session_clear", (_event, ctx) => schedule(ctx, "clear"));
	on("context", async (event, ctx) => {
		// a binding that missed its session start reads its context on the first request
		if (!pending) schedule(ctx, isSubagent(ctx) ? "subagent" : "startup");
		await pending;
		return session.message ? { messages: insertContext(event.messages, session.message) } : undefined;
	});

	// ---- user_prompt_submit ----
	// The hooks run in before_agent_start, on the text omp delivers: after other extensions changed or handled what was
	// typed at `input`, and after omp expanded a slash command or a template. That event cannot refuse the prompt, so a
	// block aborts the turn, which omp drops before the prompt is saved. The context goes with this prompt and no other.
	// They run on every call: omp gives no id for a preparation, and a result kept for the same text could stand in
	// for another submission, so a preparation omp repeats runs them again. A verdict counts only while omp still
	// prepares that prompt (state.ts): one omp dropped must not stop the prompt that replaced it. Text sent while the
	// agent works is judged at `input` as well: omp queues it, and a queued message that is blocked later cannot be
	// dropped, see docs/adr/0001.
	on("before_agent_start", async (event, ctx) => {
		if (isSubagent(ctx)) return undefined;
		const run = preps.start(() => idle(ctx), () => event.prompt);
		try {
			// the continuation a stop hook asked for is not a prompt of the user's
			if (!run.current() || stops.isContinuation(event.prompt)) return undefined;
			const { combined } = await fire(ctx, "user_prompt_submit", undefined, { prompt: event.prompt }, undefined, run);
			if (!run.current()) return undefined;
			if (combined.block !== undefined) {
				abortPrompt(ctx, combined.block, event.prompt);
				return undefined;
			}
			// a custom message after the prompt: earlier messages stay as they were, so the prompt cache holds
			const message = combined.context.map(text => text.trimEnd()).join("\n\n");
			return message ? { message: { customType: CUSTOM_TYPE, content: message, display: false } } : undefined;
		} finally {
			run.end();
		}
	}, (ctx, error) => {
		// the latest preparation is the one whose handler just failed, and omp may have dropped it meanwhile
		if (isSubagent(ctx) || !preps.pending) return undefined;
		const reason = stopIfGuarded(ctx, "user_prompt_submit", error);
		if (reason !== undefined) abortPrompt(ctx, reason);
		return undefined;
	});
	// a turn that starts or ends while a preparation's hooks run belongs to another prompt: omp dropped that one
	on("agent_start", () => {
		promptOver();
		preps.turn(true);
	});
	on("input", async (event, ctx) => {
		if (isSubagent(ctx)) return undefined;
		promptOver();
		const idleNow = idle(ctx);
		preps.input(event.text, idleNow);
		// a /btw side question goes to the model without before_agent_start, idle or not: omp takes `/btw`, then
		// whitespace or a colon. Text sent while the agent works waits in omp's queue, where a block can no longer
		// drop it. This extension's own command, where omp routes it to this extension, runs at once and is never
		// queued, so it stays usable while a guard blocks everything
		const side = /^\/btw(?=[\s:]|$)/.test(event.text);
		if ((idleNow && !side) || routesHere(event.text)) return undefined;
		const { combined } = await fire(ctx, "user_prompt_submit", undefined, { prompt: event.text });
		if (combined.block === undefined) return undefined;
		notify(ctx, `omp-event-hooks: ${quoted(event.text)} was not sent${combined.block ? `: ${combined.block}` : "."}`);
		return { handled: true };
	}, (ctx, error) => {
		const reason = stopIfGuarded(ctx, "user_prompt_submit", error);
		if (reason === undefined || isSubagent(ctx)) return undefined;
		notify(ctx, reason);
		return { handled: true };
	});

	/**
	 * Stops a prompt that is already on its way to the model: omp drops a turn aborted while it is being prepared. A
	 * queued message cannot be dropped this way: omp puts it back, and it comes again with the next turn.
	 */
	function abortPrompt(ctx: ExtensionContext, reason: string, prompt?: string): void {
		notify(ctx, `omp-event-hooks: prompt blocked${prompt !== undefined ? ` (${quoted(prompt)})` : ""}${reason ? `: ${reason}` : "."}`);
		try {
			ctx.abort();
		} catch (error) {
			warn(ctx, `omp-event-hooks: a user_prompt_submit hook blocked a prompt, and omp did not let it be stopped: ${messageOf(error)}.`);
		}
	}

	// ---- tool hooks: pre_tool_use, permission_request, post_tool_use, post_tool_use_failure ----
	// the input of each call as this extension leaves it, which the permission_request hooks are shown
	const toolInputs = new Map<string, Record<string, unknown>>();
	on("tool_call", async (event, ctx) => {
		const input = (event.input ?? {}) as Record<string, unknown>;
		const { combined } = await fire(ctx, "pre_tool_use", event.toolName, {
			tool_name: event.toolName,
			tool_input: input,
			tool_use_id: event.toolCallId,
		});
		if (combined.block !== undefined) return { block: true, ...(combined.block ? { reason: combined.block } : {}) };
		toolInputs.set(event.toolCallId, combined.input ?? input);
		if (toolInputs.size > 200) toolInputs.delete(toolInputs.keys().next().value as string);
		const result: { input?: Record<string, unknown>; additionalContext?: string } = {};
		if (combined.input) result.input = combined.input;
		if (combined.context.length > 0) result.additionalContext = combined.context.join("\n\n");
		return Object.keys(result).length > 0 ? result : undefined;
	}, (ctx, error) => {
		const reason = stopIfGuarded(ctx, "pre_tool_use", error);
		return reason !== undefined ? { block: true, reason } : undefined;
	});
	on("tool_approval_requested", async (event, ctx) => {
		if (!event.answerable) return;
		const input = toolInputs.get(event.toolCallId);
		const { combined } = await fire(
			ctx,
			"permission_request",
			event.toolName,
			{ tool_name: event.toolName, tool_input: input ?? {}, tool_use_id: event.toolCallId },
			event.signal,
		);
		let answer = combined.permission;
		// another extension may change the input after this one, and omp asks for what runs. omp shows that only for a
		// bash command: an allow holds when it is the command the hooks saw, and otherwise omp asks the user
		const shown = (event.prompt as { shellCommand?: unknown } | undefined)?.shellCommand;
		if (answer === "allow" && (typeof shown !== "string" || shown !== input?.command)) {
			warn(ctx, `omp-event-hooks: a permission_request hook allowed a ${event.toolName} call, which was not applied: the extension can only tell for a bash command that the input the hook saw is the one that runs, so omp asks you.`);
			answer = undefined;
		}
		if (answer === undefined) return;
		try {
			ctx.resolveToolApproval(event.approvalId, answer === "allow" ? "once" : "deny");
		} catch {
			// the prompt was answered elsewhere first
		}
	});
	on("tool_result", async (event, ctx) => {
		toolInputs.delete(event.toolCallId);
		const text = textOf(event.content);
		const failed = event.isError === true;
		const { combined } = await fire(ctx, failed ? "post_tool_use_failure" : "post_tool_use", event.toolName, {
			tool_name: event.toolName,
			tool_input: event.input,
			tool_use_id: event.toolCallId,
			...(failed ? { error: text } : { tool_response: { content: text, details: event.details } }),
		});
		return combined.context.length > 0 ? { additionalContext: combined.context.join("\n\n") } : undefined;
	});

	// ---- stop, stop_failure, interrupt, subagent_stop ----
	on("session_stop", async (event, ctx) => {
		if (isSubagent(ctx)) return undefined;
		// a turn that ended in an error or an interrupt goes to stop_failure or interrupt instead, as in Claude Code
		const stopReason = (event.last_assistant_message as Message | undefined)?.stopReason;
		if (stopReason === "error" || stopReason === "aborted") return undefined;
		const { combined } = await fire(
			ctx,
			"stop",
			undefined,
			{ stop_hook_active: event.stop_hook_active, last_assistant_message: textOf(lastAssistant([event.last_assistant_message])?.content) },
			event.signal,
		);
		// omp drops what a stop hook says after the turn was aborted, and so does the extension
		if (combined.block === undefined || event.signal?.aborted) return undefined;
		const reason = [combined.block, ...combined.context].filter(text => text.trim()).join("\n\n");
		if (!reason) {
			warn(ctx, "omp-event-hooks: a stop hook asked to go on without a reason, and omp needs one to continue.");
			return undefined;
		}
		if (!stops.continueOnce(event.stop_hook_active === true, reason)) {
			notify(ctx, `omp-event-hooks: stop hooks kept the agent going ${stops.max} times in a row, so it stops now. Last reason: ${reason}`);
			return undefined;
		}
		return { decision: "block" as const, reason };
	});
	on("agent_end", (event, ctx) => {
		preps.turn(false);
		// a pause, as when omp continues for a stop hook: the continuation it scheduled is still to come
		if (event.willContinue) return;
		// the run is over: whatever continuation was asked for either started or never will
		promptOver();
		const last = lastAssistant(event.messages);
		// an interrupted turn leaves no hook of its own running behind
		if (last?.stopReason === "aborted") endTurn();
		const lastText = last ? textOf(last.content) : "";
		// not awaited: these hooks only observe, and the session settles without waiting for them
		if (isSubagent(ctx)) {
			void fire(ctx, "subagent_stop", agentOf(ctx).name ?? "", { stop_hook_active: false, last_assistant_message: lastText })
				.then(({ combined }) => {
					if (combined.block !== undefined) warn(ctx, "omp-event-hooks: a subagent_stop hook asked the subagent to go on, which omp does not allow.");
				})
				.catch(error => warn(ctx, `omp-event-hooks failed internally in agent_end: ${messageOf(error)}.`));
		} else if (last?.stopReason === "error" || last?.stopReason === "length") {
			const error = errorType(last);
			void fire(ctx, "stop_failure", error, { error, error_details: last.errorMessage ?? "", last_assistant_message: lastText }).catch(failure =>
				warn(ctx, `omp-event-hooks failed internally in agent_end: ${messageOf(failure)}.`),
			);
		} else if (last?.stopReason === "aborted") {
			void fire(ctx, "interrupt", "user", { source: "user", reason: "stop" }).catch(failure =>
				warn(ctx, `omp-event-hooks failed internally in agent_end: ${messageOf(failure)}.`),
			);
		}
	});

	// ---- pre_compact, post_compact ----
	// pre_compact runs once per automatic chain of attempts, see Compaction
	const compaction = new Compaction();
	let compactInstructions: string[] = [];
	on("auto_compaction_start", () => compaction.autoStart());
	on("auto_compaction_end", () => compaction.autoEnd());
	on("turn_start", () => compaction.turnStart());
	on("session_before_compact", async (event, ctx) => {
		if (isSubagent(ctx)) return undefined;
		const earlier = compaction.earlier();
		if (earlier) {
			compactInstructions = earlier.instructions;
			return earlier.cancel ? { cancel: true } : undefined;
		}
		const trigger = compaction.trigger;
		const { combined } = await fire(ctx, "pre_compact", trigger, { trigger, custom_instructions: event.customInstructions ?? "" }, event.signal);
		// omp cancelled the compaction while the hooks ran: nothing they said is kept for a later attempt
		if (event.signal?.aborted) return undefined;
		const cancel = combined.block !== undefined;
		compaction.decided({ cancel, instructions: combined.instructions });
		if (cancel) {
			notify(ctx, `omp-event-hooks: compaction blocked${combined.block ? `: ${combined.block}` : "."}`);
			return { cancel: true };
		}
		compactInstructions = combined.instructions;
		return undefined;
	}, (ctx, error) => {
		const reason = stopIfGuarded(ctx, "pre_compact", error);
		if (reason === undefined) return undefined;
		notify(ctx, reason);
		return { cancel: true };
	});
	on("session.compacting", () => {
		const context = compactInstructions;
		compactInstructions = [];
		return context.length > 0 ? { context } : undefined;
	});
	on("session_compact", async (event, ctx) => {
		if (isSubagent(ctx)) return;
		const trigger = compaction.compacted();
		await fire(ctx, "post_compact", trigger, { trigger, compact_summary: event.compactionEntry?.summary ?? "" });
	});

	// ---- session_end ----
	on("session_before_switch", async (event, ctx) => {
		if (isSubagent(ctx) || event.reason === "fork") return undefined;
		const reason = event.reason === "new" ? "clear" : "resume";
		await fire(ctx, "session_end", reason, { reason });
		return undefined;
	});
	on("session_shutdown", async (_event, ctx) => {
		if (isSubagent(ctx)) return life.abort();
		// a hook must not outlive omp: what still runs is stopped, whole process groups, before session_end runs, and
		// nothing starts after it
		endTurn();
		try {
			await fire(ctx, "session_end", "other", { reason: "other" });
		} finally {
			life.abort();
		}
	});

	// ---- /event-hooks ----
	const DESCRIPTION = "Event hooks: status, trust, untrust, reload";
	if (typeof pi.registerCommand === "function") {
		pi.registerCommand(COMMAND, {
			description: DESCRIPTION,
			getArgumentCompletions: prefix =>
				SUBCOMMANDS.filter(item => item.value.startsWith(prefix.trim())).map(item => ({ ...item, label: item.value })),
			handler: async (args, ctx) => {
				try {
					await command(args, ctx);
				} catch (error) {
					notify(ctx, `omp-event-hooks failed internally: ${messageOf(error)}.`, "error");
				}
			},
		});
	} else {
		note(undefined, "registerCommand");
	}
	/**
	 * Whether omp runs this extension's command for `text`, so that `input` need not judge it. omp splits the name from
	 * its arguments at a literal space (`#tryExecuteExtensionCommand` in its agent-session.ts): a tab or a colon makes
	 * a prompt of the text. And with one name registered by several extensions omp runs the last one registered, so the
	 * command omp lists under the name must be this one, which its description tells.
	 */
	const routesHere = (text: string): boolean => {
		const rest = text.slice(COMMAND.length + 1);
		if (!text.startsWith(`/${COMMAND}`) || (rest !== "" && !rest.startsWith(" ")) || typeof pi.getCommands !== "function") return false;
		return pi.getCommands().some(command => command.name === COMMAND && command.description === DESCRIPTION);
	};

	async function command(args: string, ctx: ExtensionContext): Promise<void> {
		const [sub = "status", ...ids] = args.trim().split(/\s+/).filter(Boolean);
		if (!host?.setting) {
			notify(ctx, missing.length > 0 ? warningText(missing) : "omp-event-hooks: not loaded yet.", "error");
			return;
		}
		if (pending) await pending;
		if (sub === "status") {
			const { hooks, invalid, ignored } = readHooks(ctx);
			if (host.agentDir) trustStore();
			const where = deps(ctx);
			notify(
				ctx,
				statusText({
					project: projectKey(ctx.cwd),
					hooks,
					invalid,
					outcomes,
					// trust as it is now, not as it was when a hook last ran
					held: new Set(hooks.filter(hook => hook.enabled && heldBack(hook, where)).map(hook => hook.id)),
					ignored: ignored.map(entry => entry.id),
					projectFiles: projectFiles(ctx),
					userConfig: userConfig(ctx),
					...(limitSeen?.problem ? { limitProblem: limitSeen.problem } : {}),
					capped: cappedSeen,
					refused: refusedSeen,
					contextChars: session.chars,
					trustError,
					hostWarning: missing.length > 0 ? warningText(missing) : undefined,
					...(unknownSeen ? { stopped: unknownSeen } : {}),
				}),
				"info",
			);
			return;
		}
		if (sub === "reload") {
			pending = reloadContext(ctx);
			await pending;
			notify(ctx, `omp-event-hooks: context read again, ${session.chars} characters.`, "info");
			return;
		}
		if (sub !== "trust" && sub !== "untrust") {
			notify(ctx, `Usage: /${COMMAND} [status | trust [id…] | untrust [id…] | reload]`);
			return;
		}
		if (!host.agentDir) {
			notify(ctx, warningText(missing), "error");
			return;
		}
		const moved = projectEnv(ctx);
		if (moved.agentDir !== undefined) {
			notify(ctx, agentDirWarning(moved), "error");
			return;
		}
		const file = trustFile(host.agentDir);
		const { store, error } = readTrust(file);
		if (error) {
			notify(ctx, `omp-event-hooks: the trust list cannot be read, so it is not changed: ${error}.`, "error");
			return;
		}
		const project = projectKey(ctx.cwd);
		// the project's entries as the config holds them now: trust covers what the user just checked
		const read = readHooks(ctx);
		const where = deps(ctx);
		const candidates = [
			...read.ignored.map(entry => ({ id: entry.id, entry: entry.projectEntry, file: entry.file, trusted: false })),
			...read.hooks
				.filter(hook => hook.projectEntry !== undefined && (hook.layer === "override" || hook.command !== undefined || heldBack({ ...hook, trusted: false }, where)))
				.map(hook => ({ id: hook.id, entry: hook.projectEntry as string, file: hook.file, trusted: hook.trusted })),
		]
			// trust covers a file outside the project only as long as it resolves to the same path
			.map(candidate => ({ ...candidate, text: trustText(candidate.entry, candidate.file, where) }))
			.sort((x, y) => x.id.localeCompare(y.id));
		if (sub === "trust") {
			const unknown = ids.filter(id => !candidates.some(entry => entry.id === id));
			if (unknown.length > 0) {
				notify(ctx, `omp-event-hooks: no entry of this project's eventHooks that needs trust: ${unknown.join(", ")}.`);
				return;
			}
			const chosen = candidates.filter(entry => (ids.length === 0 ? !entry.trusted : ids.includes(entry.id)));
			if (chosen.length === 0) {
				notify(ctx, "omp-event-hooks: nothing in this project's eventHooks waits for trust.", "info");
				return;
			}
			writeTrust(file, withTrust(store, project, chosen.map(({ id, text }) => ({ id, entry: text }))));
			const lines = chosen.map(({ id, entry, text }) => (text === entry ? `${id}: ${entry}` : `${id}: ${entry}, reading ${text.slice(entry.length + 1)}`));
			notify(ctx, `omp-event-hooks: trusted in ${project}:\n${lines.join("\n")}`, "info");
		} else {
			writeTrust(file, withoutTrust(store, project, ids.length > 0 ? ids : undefined));
			notify(ctx, `omp-event-hooks: took back trust in ${project} for ${ids.length > 0 ? ids.join(", ") : "every entry"}.`, "info");
		}
		// a trusted context command adds its text at once, the other events follow at their next occurrence
		pending = reloadContext(ctx);
		await pending;
	}

	// omp awaits the factory, in a session and in the install check alike. These modules are not documented for
	// extensions, so each may be gone in another omp version. `pi.pi` is the SDK omp hands every extension.
	host = await loadHost(
		{
			registry: () => import("@oh-my-pi/pi-coding-agent/config/registry"),
			settings: () => import("@oh-my-pi/pi-coding-agent/config/settings"),
			main: async () => pi.pi,
			dotenvPin: () => import("@oh-my-pi/pi-utils/dotenv-pin"),
			...imports,
		},
		SETTING,
	);
	for (const part of host.missing) note(undefined, part);
	// what the .env of the directory omp started in set, as omp loaded it: read now, kept for the process
	pinnedDotenv(realOrSame(launchDir()));
}
