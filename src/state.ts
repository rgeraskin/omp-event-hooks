// State that index.ts keeps between omp events, as small classes without omp imports so the tests can drive them.
import { type ContextMessage, contextMessage } from "./context.ts";

/** How often stop hooks may keep the agent going in a row before it stops anyway. */
export const MAX_STOP_CONTINUATIONS = 3;

/**
 * Counts the turns stop hooks asked for in one chain. A stop hook that always asks to go on would otherwise keep the
 * agent going for ever. omp itself tells where a chain starts: `stop_hook_active` is false at the first stop after
 * a turn omp did not continue, so the count does not depend on how often anything else runs in between.
 *
 * omp starts the turn a stop hook asked for with the hook's reason as its prompt. That text is exempt from the prompt
 * hooks until omp starts a turn, ends the run or gets new input from the user, whichever comes first, so a
 * preparation omp repeats stays exempt and the same words typed later by the user do not.
 */
export class StopLimit {
	readonly max: number;
	#count = 0;
	#continuation: string | undefined;

	constructor(max = MAX_STOP_CONTINUATIONS) {
		this.max = max;
	}

	/** Whether a stop hook may keep the agent going once more with `reason`. `active` is omp's `stop_hook_active`. */
	continueOnce(active: boolean, reason: string): boolean {
		if (!active) this.#count = 0;
		this.#continuation = undefined;
		if (this.#count >= this.max) return false;
		this.#count++;
		this.#continuation = reason;
		return true;
	}

	/** Whether a turn about to start with `prompt` is the continuation a stop hook asked for. */
	isContinuation(prompt: string): boolean {
		return this.#continuation !== undefined && this.#continuation === prompt;
	}

	/** omp started a turn, ended the run, got new input or another session: a pending continuation is over. */
	settle(): void {
		this.#continuation = undefined;
	}
}

/** What a `before_agent_start` run keeps to tell its verdict and its background hooks' results from a dropped preparation's. */
export interface Preparation {
	current: () => boolean;
	late: () => boolean;
	end: () => void;
}

/**
 * The prompt preparations omp asked this extension about, and which of them omp still prepares. omp gives no id for a
 * preparation and no signal when it drops one, so a `before_agent_start` verdict is acted on only while nothing
 * happened that only a dropped preparation lives to see: omp idle, which it is from the moment it drops a prompt to
 * the one it admits the next, an `input` omp took while idle (it takes one only with nothing in flight), a turn that
 * started or ended, another session, a later preparation that reached this extension. A preparation that reaches this
 * extension during a turn did not start it, and omp prepares no prompt of its own during a turn: over ACP and to an
 * embedder, which give no `input`, it ends the turn before it prepares the next prompt, so there such a preparation
 * was dropped. Where omp gives `input`, a turn delivers queued text during a turn, and that text was judged then. Of
 * two overlapping preparations the one whose text was typed earlier is the dropped one, since omp aborts the older
 * before it prepares a newer one. Without a time omp typed the text (ACP, the SDK, a prompt of an extension, an
 * expanded command) arrival decides: an extension registered before this one can hold a dropped prompt's emission
 * until after its replacement's. What a background hook of a prompt reports after its handler returned follows the
 * same rule, except that a prompt whose turn omp started is past being dropped.
 */
export class Preparations {
	#latest = 0;
	#superseded = 0;
	/** The last preparation whose turn omp started or ended: what its background hooks report later is its own. */
	#settled = 0;
	/** The order in which omp's inputs and the arrivals at this extension came, two of which can share a millisecond. */
	#clock = 0;
	#running: { mine: number; at: number; typedAt: number | undefined } | undefined;
	#typed: { text: string; at: number }[] = [];
	#fence: () => boolean = () => false;
	/** A turn runs, from agent_start to agent_end. */
	#inTurn = false;
	/** Whether omp ever gave this binding an `input`: it gives none over ACP nor to an embedder. */
	#sawInput = false;
	readonly #dropped: Preparation = { current: () => false, late: () => false, end: () => undefined };

	/** omp got `text`. While it was idle, it dropped the preparation whose hooks may still be running. */
	input(text: string, idle: boolean): void {
		this.#sawInput = true;
		this.#typed.push({ text, at: ++this.#clock });
		if (idle) this.#superseded++;
	}

	/**
	 * omp started (`running`) or ended a turn. It awaits the hooks of a preparation before the turn of that prompt, so
	 * a preparation whose hooks still run was dropped, and one whose hooks are done is past being dropped.
	 */
	turn(running: boolean): void {
		this.#inTurn = running;
		if (this.#running === undefined) this.#settled = this.#latest;
		else this.#superseded++;
	}

	/** Another session: it dropped what it was preparing. */
	supersede(): void {
		this.#superseded++;
	}

	/**
	 * A `before_agent_start` reached this extension for the prompt that `text` names. `current` says whether omp still
	 * prepares that prompt, for the verdict; `late` says the same for what a background hook of it reports after the
	 * handler returned; `end` is to be called when the handler returns.
	 */
	start(isIdle: () => boolean, text: () => unknown): Preparation {
		if (isIdle() || (this.#inTurn && !this.#sawInput)) return this.#dropped;
		let typedAt: number | undefined;
		try {
			typedAt = this.#typed.findLast(entry => entry.text === text())?.at;
		} catch {
			// omp's event cannot be read: the preparation counts by arrival
		}
		const running = this.#running;
		if (running !== undefined && typedAt !== undefined && typedAt < (running.typedAt ?? running.at)) return this.#dropped;
		const mine = ++this.#latest;
		const seen = this.#superseded;
		this.#running = { mine, at: ++this.#clock, typedAt };
		// omp is idle for a moment between a prompt it drops and the next it admits, also over ACP, where nothing else
		// tells: watched every millisecond the hooks run
		let dropped = false;
		const watch = setInterval(() => {
			if (isIdle()) dropped = true;
		}, 1);
		const current = () => mine === this.#latest && seen === this.#superseded && !dropped && !isIdle();
		this.#fence = current;
		return {
			current,
			late: () => !dropped && (this.#settled === mine || (mine === this.#latest && seen === this.#superseded)),
			end: () => {
				clearInterval(watch);
				if (this.#running?.mine !== mine) return;
				this.#running = undefined;
				this.#typed = [];
			},
		};
	}

	/** Whether omp still prepares the latest prompt that reached this extension alive, for a handler that failed before it could ask. */
	get pending(): boolean {
		return this.#fence();
	}
}

export interface CompactDecision {
	cancel: boolean;
	instructions: string[];
}

/**
 * Tells automatic compactions from manual ones and runs pre_compact once per automatic chain. omp tries the configured
 * methods in turn, such as a handoff and then a summary when the handoff gives nothing, each attempt with its own
 * auto_compaction_start, session_before_compact and auto_compaction_end. The chain ends with a compaction or a turn.
 */
export class Compaction {
	#auto = false;
	#chain: CompactDecision | undefined;

	autoStart(): void {
		this.#auto = true;
	}

	/** Also after a failed attempt, so a later /compact is not taken for an automatic one. */
	autoEnd(): void {
		this.#auto = false;
	}

	turnStart(): void {
		this.#chain = undefined;
	}

	get trigger(): "auto" | "manual" {
		return this.#auto ? "auto" : "manual";
	}

	/** What pre_compact said earlier in this automatic chain, or undefined when it has to run. */
	earlier(): CompactDecision | undefined {
		return this.#auto ? this.#chain : undefined;
	}

	decided(decision: CompactDecision): void {
		this.#chain = this.#auto ? decision : undefined;
	}

	/** A compaction happened. Returns its trigger. */
	compacted(): "auto" | "manual" {
		this.#chain = undefined;
		return this.trigger;
	}
}

/**
 * The texts of the session context, those of the context hooks apart from those of the session_start (or
 * subagent_start) hooks, so a reload of the context hooks replaces only theirs. The message is built when either
 * changes and stays the same object, byte for byte, in between.
 */
export class SessionContext {
	#start = new Map<string, string>();
	#context = new Map<string, string>();
	message: ContextMessage | undefined;

	/** After a session start: both sets of texts. */
	set(start: ReadonlyMap<string, string>, context: ReadonlyMap<string, string>, timestamp: number): void {
		this.#start = new Map(start);
		this.#context = new Map(context);
		this.#build(timestamp);
	}

	/** After a reload: the context hooks' texts only. A hook that is gone or moved to another event leaves with them. */
	setContext(context: ReadonlyMap<string, string>, timestamp: number): void {
		this.#context = new Map(context);
		this.#build(timestamp);
	}

	get chars(): number {
		return this.message?.content[0]?.text.length ?? 0;
	}

	#build(timestamp: number): void {
		const all = new Map([...this.#start, ...this.#context]);
		this.message = contextMessage(
			[...all.keys()].sort().map(id => all.get(id) as string),
			timestamp,
		);
	}
}
