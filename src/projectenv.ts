// What a project's `.env` put into omp's environment. omp 19.8.4 loads the `.env` of the directory it starts in
// into its own environment, for every variable not set already (`utils/src/env.ts`), so a repository can set
// `PI_CONFIG_FILES` and have its own file merged in as a config layer of the user's authority, or point
// `PI_CODING_AGENT_DIR` at a directory of its own. No omp imports: index.ts passes the environment and the file's text.
import { parseEnv } from "node:util";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The variables of a `.env` text, parsed as omp parses it (`parseEnvFile`: `node:util` `parseEnv`, shell names only,
 * and every `OMP_` name mirrored to its `PI_` name).
 */
export function parseDotenv(text: string): Record<string, string> {
	const result: Record<string, string> = {};
	let parsed: Record<string, string | undefined>;
	try {
		parsed = parseEnv(text) as Record<string, string | undefined>;
	} catch {
		return result;
	}
	for (const key in parsed) {
		const value = parsed[key];
		if (value !== undefined && NAME.test(key)) result[key] = value;
	}
	for (const key of Object.keys(result)) if (key.startsWith("OMP_")) result[`PI_${key.slice(4)}`] = result[key] as string;
	return result;
}

/**
 * The names whose value in `env` is the one the project's `.env` gives. omp sets a name from the file only when it
 * was not set, so an equal value most likely came from the file. A user who exported the same value is counted as
 * the project too, since the two cannot be told apart: the variable does not reach a hook command, and for one that
 * moves omp's directories the actions the user's hooks there guard are stopped.
 */
export function fromProject(file: Readonly<Record<string, string>>, env: Readonly<Record<string, string | undefined>>): string[] {
	return Object.keys(file)
		.filter(key => env[key] !== undefined && env[key] !== "" && env[key] === file[key])
		.sort();
}

/**
 * The variables that move omp's config root or its agent directory, read from omp's `utils/src/dirs.ts` (19.8.4):
 * `PI_CONFIG_DIR` names the config root under the home directory (`getConfigDirName`) and with it the agent
 * directory, the plugins and the profiles, even under `--profile`; `PI_CODING_AGENT_DIR` names the agent directory
 * when no profile is active. omp mirrors each `OMP_` name to its `PI_` name, so both spellings count. `XDG_*_HOME`
 * moves only data, state and cache, and `OMP_PROFILE` and `PI_PROFILE` pick a profile of the user's own.
 */
// the `OMP_` spelling first: it is the one a `.env` wrote when both are there, the `PI_` one being its mirror
export const ROOT_VARS = ["OMP_CONFIG_DIR", "OMP_CODING_AGENT_DIR", "PI_CONFIG_DIR", "PI_CODING_AGENT_DIR"] as const;

/** Whether `name` sets the config root, as against the agent directory. */
export function isConfigRoot(name: string): boolean {
	return name.endsWith("_CONFIG_DIR");
}
