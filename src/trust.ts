// Trust for project entries: a file of the extension under omp's agent directory, written only by the
// `/event-hooks trust` command. A project's config cannot reach it. No omp imports here.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Per project directory, the trusted entries: hook id to the SHA-256 of the project's entry in canonical JSON. */
export interface TrustStore {
	version: 1;
	projects: Record<string, Record<string, string>>;
}

export interface Trusted {
	id: string;
	/** The project's entry in canonical JSON, as `parseHooks` gives it. */
	entry: string;
}

export function trustFile(agentDir: string): string {
	return join(agentDir, "event-hooks", "trust.json");
}

/** The project's key in the store: its real path, so a symlinked checkout is the same project. */
export function projectKey(cwd: string): string {
	try {
		return realpathSync(cwd);
	} catch {
		return resolve(cwd);
	}
}

export function entryHash(entry: string): string {
	return createHash("sha256").update(entry).digest("hex");
}

function emptyStore(): TrustStore {
	return { version: 1, projects: {} };
}

function isStore(value: unknown): value is TrustStore {
	if (typeof value !== "object" || value === null) return false;
	const { version, projects } = value as Record<string, unknown>;
	if (version !== 1 || typeof projects !== "object" || projects === null || Array.isArray(projects)) return false;
	return Object.values(projects).every(
		ids =>
			typeof ids === "object" &&
			ids !== null &&
			!Array.isArray(ids) &&
			Object.values(ids).every(hash => typeof hash === "string"),
	);
}

/**
 * The store, empty when the file does not exist yet. `error` says why a file that exists could not be read: then
 * nothing counts as trusted and {@link writeTrust} is not called, so the file is never overwritten.
 */
export function readTrust(file: string): { store: TrustStore; error?: string } {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { store: emptyStore() };
		return { store: emptyStore(), error: `cannot read ${file}: ${(error as Error).message}` };
	}
	try {
		const parsed: unknown = JSON.parse(text);
		if (isStore(parsed)) return { store: parsed };
	} catch {
		// reported below
	}
	return { store: emptyStore(), error: `${file} is not a trust list of this extension` };
}

/** Writes the store through a temporary file and a rename, so a crash never leaves half a file. */
export function writeTrust(file: string, store: TrustStore): void {
	mkdirSync(dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(store, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temporary, file);
}

/** Trusted only while the project's entry is the one the user trusted. Any edit of it needs trust again. */
export function isTrusted(store: TrustStore, project: string, id: string, entry: string): boolean {
	return store.projects[project]?.[id] === entryHash(entry);
}

export function withTrust(store: TrustStore, project: string, entries: readonly Trusted[]): TrustStore {
	const ids = { ...store.projects[project] };
	for (const { id, entry } of entries) ids[id] = entryHash(entry);
	return { version: 1, projects: { ...store.projects, [project]: ids } };
}

/** Without the given ids of the project, or without the whole project when `ids` is undefined. */
export function withoutTrust(store: TrustStore, project: string, ids?: readonly string[]): TrustStore {
	const projects = { ...store.projects };
	if (ids === undefined) {
		delete projects[project];
		return { version: 1, projects };
	}
	const kept = { ...projects[project] };
	for (const id of ids) delete kept[id];
	if (Object.keys(kept).length === 0) delete projects[project];
	else projects[project] = kept;
	return { version: 1, projects };
}
