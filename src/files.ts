// Reads files the extension does not own: the file of a `file` hook and a project's small config files. Only a
// regular file, only up to a size, and never waiting for ever: a FIFO, a device, a socket or a directory would
// otherwise hang omp or fill its memory. A hook's file is opened once, and the path it is judged by is the path of
// what was opened, so a symlink switched between a check and the read cannot slip another file in.
import { closeSync, constants, fstatSync, openSync, readSync, readlinkSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** Largest file a `file` hook reads, checked before reading. Its text is then held to MAX_CONTEXT_CHARS in run.ts. */
export const MAX_FILE_BYTES = 256 * 1024;

/** How long reading one file may take before it is given up. */
export const FILE_TIMEOUT_MS = 5_000;

export interface ReadLimits {
	maxBytes?: number;
	timeout?: number;
}

export interface Opened {
	text: string;
	/** The real path of the file that was opened and read, or undefined when this system cannot tell. */
	path?: string;
}

/**
 * The path of the file open on `fd`, as the kernel knows it. Linux names it in `/proc/self/fd`. On macOS omp's
 * runtime (Bun) resolves `/dev/fd/N` with `fcntl(F_GETPATH)`. Undefined where neither works, as under Node on macOS,
 * which answers with a path under `/dev/fd`.
 */
export function descriptorPath(fd: number): string | undefined {
	if (process.platform === "linux") {
		try {
			const path = readlinkSync(`/proc/self/fd/${fd}`);
			return isAbsolute(path) && !path.endsWith(" (deleted)") ? path : undefined;
		} catch {
			// no procfs
		}
	}
	try {
		const path = realpathSync(`/dev/fd/${fd}`);
		return isAbsolute(path) && !path.startsWith("/dev/") ? path : undefined;
	} catch {
		return undefined;
	}
}

async function readRegular(path: string, maxBytes: number, where: (fd: number) => string | undefined, allow: (opened: string | undefined) => boolean): Promise<Opened | undefined> {
	// non-blocking, so opening a FIFO without a writer returns at once, and the check below refuses it
	const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error(`${path} is not a regular file`);
		if (stat.size > maxBytes) throw new Error(`${path} has ${stat.size} bytes, more than ${maxBytes}`);
		const real = where(handle.fd);
		// decided on the file that is open, before a byte of it is read
		if (!allow(real)) return undefined;
		const buffer = Buffer.alloc(maxBytes + 1);
		let total = 0;
		while (total < buffer.length) {
			const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
			if (bytesRead === 0) break;
			total += bytesRead;
		}
		// the file grew after the check
		if (total > maxBytes) throw new Error(`${path} has more than ${maxBytes} bytes`);
		const text = buffer.subarray(0, total).toString("utf8");
		return real !== undefined ? { text, path: real } : { text };
	} finally {
		await handle.close();
	}
}

/** `work`, or an error once `timeout` milliseconds have passed. */
export function withTimeout<T>(work: Promise<T>, timeout: number, what: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} took more than ${timeout} ms`)), timeout);
		timer.unref?.();
	});
	return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * The text of a regular file of at most `maxBytes` and the real path of what was read, undefined when `allow` refused
 * the path of the opened file (nothing of it is read then), or an error that says why it was not read. `where` names
 * the open file, `descriptorPath` unless a test passes its own.
 */
export function readContextFile(
	path: string,
	{ maxBytes = MAX_FILE_BYTES, timeout = FILE_TIMEOUT_MS }: ReadLimits = {},
	where: (fd: number) => string | undefined = descriptorPath,
	allow: (opened: string | undefined) => boolean = () => true,
): Promise<Opened | undefined> {
	return withTimeout(readRegular(path, maxBytes, where, allow), timeout, `reading ${path}`);
}

/** The text of a small regular file such as a project's `.env`, or undefined when it is missing, too big or not a regular file. */
export function readSmallFile(path: string, maxBytes = 1024 * 1024): string | undefined {
	let fd: number;
	try {
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch {
		return undefined;
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > maxBytes) return undefined;
		const buffer = Buffer.alloc(stat.size);
		let total = 0;
		while (total < buffer.length) {
			const read = readSync(fd, buffer, total, buffer.length - total, total);
			if (read === 0) break;
			total += read;
		}
		return buffer.subarray(0, total).toString("utf8");
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}
