// What the extension takes from omp beyond the documented extension API, loaded so that a part omp moved or renamed
// switches off only what depends on it. No omp imports here: index.ts passes the imports in, each with a literal
// specifier, because omp resolves an extension's `@oh-my-pi/...` imports by rewriting the literal specifiers in its
// source. The approach follows omp-command-aliases.
/** One import per omp module the extension uses. */
export interface Imports {
	registry: () => Promise<unknown>;
	settings: () => Promise<unknown>;
	main: () => Promise<unknown>;
	/** `@oh-my-pi/pi-utils/dotenv-pin`: the directory omp started in, whose `.env` it loaded. */
	dotenvPin?: () => Promise<unknown>;
}

export interface HookSetting {
	get(scope: unknown): unknown;
}

import { TOOL_CALL_SETTING } from "./limits.ts";

export const ISSUES = "https://github.com/rgeraskin/omp-event-hooks/issues";

// each part omp can take away, what it is called in the warning and what stops working without it
const PARTS = {
	registry: { name: "the settings registry", effect: "Hooks are off." },
	settingsCheck: { name: "the settings check", effect: "Hooks are off." },
	settingsRead: { name: "reading the settings", effect: "Hooks are off." },
	layers: {
		name: "the raw settings layers",
		effect: "Every entry counts as the project's, so a command or a file outside the project runs only after /event-hooks trust.",
	},
	agentDir: { name: "the agent directory", effect: "Project commands cannot be trusted, so they do not run." },
	registerCommand: { name: "command registration", effect: "/event-hooks is not available." },
} as const;
export type Part = keyof typeof PARTS;

export interface Host {
	/** The `eventHooks` setting, or undefined when hooks cannot be read in this omp. */
	setting?: HookSetting;
	settingsReady: () => boolean;
	/** omp's agent directory, the profile's one, or undefined when this omp no longer exports it. */
	agentDir?: string;
	/** The directory omp started in, whose `.env` went into its environment, when omp tells. */
	launchDir?: string;
	/**
	 * The settings of the session whose handler or command runs (`findScopedSettings`): ACP and the SDK give each
	 * session settings of its own. Undefined outside a session scope, or when this omp has no such lookup.
	 */
	scopedSettings?: () => object | undefined;
	/** omp's `extensionHandlers.toolCallTimeoutMs` setting, when this omp has it, with the layer that supplies its value. */
	toolCallLimit?: HookSetting & { provenance?: (scope: unknown) => unknown };
	missing: Part[];
}

type Module = Record<string, unknown> | undefined;

async function load(importModule: () => Promise<unknown>): Promise<Module> {
	try {
		const module = await importModule();
		return typeof module === "object" && module !== null ? (module as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function hookSetting(registry: Module, id: string): HookSetting | undefined {
	const { lookup, register } = registry ?? {};
	if (typeof lookup !== "function" || typeof register !== "function") return undefined;
	try {
		// lookup first: the factory runs again for every session bound in this process
		const setting = lookup(id) ?? register({ id, type: "record", default: {} });
		return typeof setting?.get === "function" ? (setting as HookSetting) : undefined;
	} catch {
		return undefined;
	}
}

/** A setting omp registered, found without registering it. */
function existingSetting(registry: Module, id: string): HookSetting | undefined {
	const lookup = registry?.lookup;
	if (typeof lookup !== "function") return undefined;
	try {
		const setting = lookup(id);
		return typeof setting?.get === "function" ? (setting as HookSetting) : undefined;
	} catch {
		return undefined;
	}
}

function agentDir(main: Module): string | undefined {
	const get = main?.getAgentDir;
	if (typeof get !== "function") return undefined;
	try {
		const dir = get();
		return typeof dir === "string" && dir !== "" ? dir : undefined;
	} catch {
		return undefined;
	}
}

export async function loadHost(imports: Imports, id: string): Promise<Host> {
	const none = async () => undefined;
	const [registry, settings, main, pin] = await Promise.all([imports.registry, imports.settings, imports.main, imports.dotenvPin ?? none].map(load));
	const missing: Part[] = [];
	const setting = hookSetting(registry, id);
	if (!setting) missing.push("registry");
	const ready = settings?.isSettingsInitialized;
	if (typeof ready !== "function") missing.push("settingsCheck");
	const dir = agentDir(main);
	if (dir === undefined) missing.push("agentDir");
	const pinned = pin?.getDotenvProjectDir;
	const launch = typeof pinned === "function" ? safely(() => (pinned as () => unknown)()) : pin?.launchProjectDir;
	const find = settings?.findScopedSettings;
	return {
		setting: typeof ready === "function" ? setting : undefined,
		settingsReady: typeof ready === "function" ? () => ready() === true : () => false,
		agentDir: dir,
		...(typeof launch === "string" && launch !== "" ? { launchDir: launch } : {}),
		...(typeof find === "function" ? { scopedSettings: () => scoped(find as () => unknown) } : {}),
		...(existingSetting(registry, TOOL_CALL_SETTING) ? { toolCallLimit: existingSetting(registry, TOOL_CALL_SETTING) } : {}),
		missing,
	};
}

/** The scoped settings instance, when the lookup gives an object: anything else counts as none. */
function scoped(find: () => unknown): object | undefined {
	const found = safely(find);
	return typeof found === "object" && found !== null ? found : undefined;
}

function safely(get: () => unknown): unknown {
	try {
		return get();
	} catch {
		return undefined;
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A value read from omp, or why it could not be read. */
export type Readout<T> = { value: T; error?: undefined } | { value?: undefined; error: string };

/** The merged `eventHooks` value, or why reading it failed. `scope` is a function because getting omp's settings can throw as well. */
export function readSetting(setting: HookSetting, scope: () => unknown): Readout<Record<string, unknown>> {
	try {
		const value = setting.get(scope());
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? { value: value as Record<string, unknown> }
			: { error: "the merged eventHooks is not a mapping" };
	} catch (error) {
		return { error: messageOf(error) };
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The block under `id` in a raw layer: `{}` when absent, `invalid` when present but not a mapping. Undefined when the layer itself is not readable. */
function block(layer: unknown, id: string): { value: Record<string, unknown>; invalid: boolean } | undefined {
	if (!isRecord(layer)) return undefined;
	if (!Object.hasOwn(layer, id) || layer[id] === undefined) return { value: {}, invalid: false };
	const value = layer[id];
	return isRecord(value) ? { value, invalid: false } : { value: {}, invalid: true };
}

/** The two raw layers, each read on its own, so a project layer omp cannot copy does not cost the user's. */
export interface LayerRead {
	global: Readout<Record<string, unknown>>;
	project: Readout<Record<string, unknown>>;
	/**
	 * The user's own layers without the project's, as omp grants authority (`grantAuthority`): config.yml, `--config`
	 * and `PI_CONFIG_FILES` overlays and runtime overrides. Undefined when this omp has no such view.
	 */
	operator?: Readout<Record<string, unknown>>;
	/** The project's `eventHooks` is present but not a mapping. */
	projectInvalid?: boolean;
	/** The value at `path` in each raw layer, when `readLayers` was asked for one. */
	at?: { global?: unknown; project?: unknown };
}

/** The value at a dotted `path` in a raw layer, nested (`a: {b: 1}`) or as one flat key (`"a.b": 1`). */
export function valueAt(layer: unknown, path: string): unknown {
	if (!isRecord(layer)) return undefined;
	if (Object.hasOwn(layer, path)) return layer[path];
	let node: unknown = layer;
	for (const key of path.split(".")) {
		if (!isRecord(node) || !Object.hasOwn(node, key)) return undefined;
		node = node[key];
	}
	return node;
}

function readLayer(settings: Record<string, unknown>, getter: string, id: string, path?: string): Readout<Record<string, unknown>> & { invalid?: boolean; at?: unknown } {
	try {
		const raw = (settings[getter] as () => unknown).call(settings);
		const found = block(raw, id);
		if (!found) return { error: "the layer is not a mapping" };
		const at = path !== undefined ? valueAt(raw, path) : undefined;
		return found.invalid ? { value: {}, invalid: true, at } : { value: found.value, at };
	} catch (error) {
		// omp copies the whole layer, and a value nested deep enough makes the copy overflow the stack
		return { error: messageOf(error) };
	}
}

/**
 * The raw `eventHooks` blocks of the user's config and of the project config, each `{}` when it has none, each read
 * separately. A project block that is not a mapping (null, a list, a string) is reported with `projectInvalid`.
 * Undefined when this omp cannot show the layers apart.
 */
export function readLayers(scope: () => unknown, id: string, path?: string): LayerRead | undefined {
	let settings: Record<string, unknown> | undefined;
	try {
		settings = scope() as Record<string, unknown> | undefined;
	} catch {
		return undefined;
	}
	if (typeof settings?.getGlobalSettings !== "function" || typeof settings.getProjectSettings !== "function") return undefined;
	const global = readLayer(settings, "getGlobalSettings", id, path);
	const project = readLayer(settings, "getProjectSettings", id, path);
	let view: unknown;
	try {
		view = typeof settings.grantAuthority === "function" ? settings.grantAuthority() : undefined;
	} catch {
		// as if this omp had no such view
	}
	const operator = isRecord(view) && typeof view.getGlobalSettings === "function" ? readLayer(view, "getGlobalSettings", id) : undefined;
	return {
		...(path !== undefined ? { at: { global: global.at, project: project.at } } : {}),
		global: global.error !== undefined ? { error: global.error } : { value: global.value },
		project: project.error !== undefined ? { error: project.error } : { value: project.value },
		...(operator ? { operator: operator.error !== undefined ? { error: operator.error } : { value: operator.value } } : {}),
		...(project.invalid ? { projectInvalid: true } : {}),
	};
}

/**
 * Whether this copy of the extension is the one that runs. omp binds the same module once per session, which is the
 * same copy. A second copy, such as an installed package plus `-e` with a clone, is another module URL: it gets the
 * URL of the first one back and stays off, so no hook runs twice.
 */
export function otherCopy(registry: Record<symbol, unknown>, key: symbol, url: string): string | undefined {
	const here = url.replace(/[?#].*$/, "");
	if (typeof registry[key] !== "string") registry[key] = here;
	return registry[key] === here ? undefined : (registry[key] as string);
}

export function warningText(missing: readonly Part[]): string {
	const names = missing.map(part => PARTS[part].name);
	const what = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
	const effects = [...new Set(missing.map(part => PARTS[part].effect))];
	const effect = effects.includes("Hooks are off.") ? "Hooks are off." : effects.join(" ");
	return `omp-event-hooks: this omp version changed ${what}, which the extension relies on. ${effect} Please report it at ${ISSUES}.`;
}
