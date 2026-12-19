// Runs one hook command through the shell, with the event as JSON on stdin, as Claude Code does. node:child_process
// rather than omp's `pi.exec`, which has no stdin.
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

export interface CommandResult {
	code: number;
	stdout: string;
	stderr: string;
	/** Stopped at the timeout. */
	killed: boolean;
	/** Why the shell could not be started at all, such as `E2BIG` for an environment too big. The command never ran. */
	error?: string;
	/** Stopped, or never started, because its owner's `signal` aborted: the session ended or the turn was aborted. */
	stopped?: true;
}

export interface CommandOptions {
	cwd: string;
	/** Milliseconds, or undefined for no limit. */
	timeout?: number;
	stdin: string;
	env: Readonly<Record<string, string>>;
	/** The environment to start from, omp's own when not given. */
	base?: Readonly<Record<string, string | undefined>>;
	/** Variables of the base environment the command does not get. */
	unset?: readonly string[];
	/** Kills the command, its process group included, when it aborts. An aborted signal starts nothing. */
	signal?: AbortSignal;
}

/** More output than a hook needs to say anything: the rest is dropped so a chatty command cannot fill memory. */
const MAX_OUTPUT = 1024 * 1024;

/** Every command with an owner that is running now, so that none outlives omp's process. */
const running = new Set<ChildProcessWithoutNullStreams>();

function killGroup(child: ChildProcessWithoutNullStreams): void {
	try {
		if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
		else child.kill("SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	}
}

// omp exits without a session_shutdown in some paths (`omp -p` ends its process when the turn is done)
process.on("exit", () => {
	for (const child of running) killGroup(child);
});

/** The bytes a variable takes in the environment handed to a new process: name, value, `=` and the terminator. */
export function envBytes(name: string, value: string | undefined): number {
	return Buffer.byteLength(name) + Buffer.byteLength(value ?? "") + 2;
}

/**
 * `env` without the variables that would keep a shell from starting, counted in bytes as the system counts them:
 * every value of more than `maxValue` bytes, and then the largest ones until the whole is within `maxTotal`.
 * Returns what was left and what was dropped, with the byte size of each.
 */
export function fitEnvironment<V extends string | undefined>(
	env: Record<string, V>,
	maxValue: number,
	maxTotal: number,
): { env: Record<string, V>; dropped: { name: string; bytes: number }[] } {
	const kept = { ...env };
	const dropped: { name: string; bytes: number }[] = [];
	let total = 0;
	const sizes = new Map<string, number>();
	for (const [name, value] of Object.entries(kept)) {
		sizes.set(name, Buffer.byteLength(value ?? ""));
		total += envBytes(name, value);
	}
	const largest = Object.keys(kept).sort((a, b) => (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0));
	for (const name of largest) {
		const size = sizes.get(name) ?? 0;
		if (size <= maxValue && total <= maxTotal) break;
		delete kept[name];
		total -= envBytes(name, "") + size;
		dropped.push({ name, bytes: size });
	}
	return { env: kept, dropped };
}

/** The base environment without `unset`, with `env` over it. */
export function environment(options: Pick<CommandOptions, "env" | "unset" | "base">, fallback: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...(options.base ?? fallback) };
	for (const name of options.unset ?? []) delete env[name];
	return { ...env, ...options.env };
}

export function runShell(command: string, options: CommandOptions): Promise<CommandResult> {
	return new Promise(resolve => {
		const { signal } = options;
		if (signal?.aborted) {
			resolve({ code: -1, stdout: "", stderr: "", killed: true, stopped: true });
			return;
		}
		let child: ChildProcessWithoutNullStreams;
		try {
			// by its path, so no PATH can put another shell in its place, and in its own process group, so the
			// timeout stops what the shell started as well
			child = spawn(process.platform === "win32" ? "sh" : "/bin/sh", ["-c", command], {
				cwd: options.cwd,
				env: environment(options),
				stdio: "pipe",
				detached: process.platform !== "win32",
			});
		} catch (failure) {
			// Node refuses some failures, such as E2BIG, before there is a child at all
			const message = failure instanceof Error ? failure.message : String(failure);
			resolve({ code: -1, stdout: "", stderr: message, killed: false, error: message });
			return;
		}
		let stdout = "";
		let stderr = "";
		let killed = false;
		let stopped = false;
		let done = false;
		let error: string | undefined;
		const stop = () => {
			stopped = true;
			killGroup(child);
		};
		if (signal) {
			running.add(child);
			signal.addEventListener("abort", stop, { once: true });
		}
		const finish = (code: number) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			running.delete(child);
			signal?.removeEventListener("abort", stop);
			resolve({
				code,
				stdout,
				stderr,
				killed: killed || stopped,
				...(error !== undefined ? { error } : {}),
				...(stopped ? { stopped: true as const } : {}),
			});
		};
		const timer =
			options.timeout === undefined
				? undefined
				: setTimeout(() => {
						killed = true;
						killGroup(child);
					}, options.timeout);
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			if (stdout.length < MAX_OUTPUT) stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			if (stderr.length < MAX_OUTPUT) stderr += chunk;
		});
		child.on("error", failure => {
			// no process id: the shell never started
			if (child.pid === undefined) error = failure.message;
			stderr += failure.message;
			finish(-1);
		});
		child.on("close", code => finish(killed || stopped ? -1 : (code ?? -1)));
		// a command that does not read its stdin closes the pipe: that is not an error
		child.stdin.on("error", () => undefined);
		child.stdin.end(options.stdin);
	});
}
