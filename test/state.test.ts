import assert from "node:assert/strict";
import { test } from "node:test";
import { Compaction, MAX_STOP_CONTINUATIONS, Preparations, SessionContext, StopLimit } from "../src/state.ts";

test("caps the continuations of one chain by omp's own stop_hook_active, whatever runs in between", () => {
	const stops = new StopLimit();
	assert.equal(MAX_STOP_CONTINUATIONS, 3);
	// the first stop of a chain has stop_hook_active false, the ones omp continued have it true
	assert.equal(stops.continueOnce(false, "go on"), true);
	assert.equal(stops.continueOnce(true, "go on"), true);
	assert.equal(stops.continueOnce(true, "go on"), true);
	assert.equal(stops.continueOnce(true, "go on"), false, "a hook that always asks to go on is stopped");
	// a prompt of the user's, or any number of agent starts, does not restart the count: only a new chain does
	stops.isContinuation("go on");
	stops.settle();
	assert.equal(stops.continueOnce(true, "go on"), false);
	assert.equal(stops.continueOnce(false, "go on"), true, "a new chain starts the count again");
});

test("the continuation's text is exempt until omp starts, ends or is given new input, and never after", () => {
	const stops = new StopLimit();
	assert.equal(stops.isContinuation("go on"), false);
	stops.continueOnce(false, "go on");
	assert.equal(stops.isContinuation("something else"), false);
	assert.equal(stops.isContinuation("go on"), true);
	assert.equal(stops.isContinuation("go on"), true, "omp may prepare the same turn again");
	stops.settle();
	assert.equal(stops.isContinuation("go on"), false, "the same reason after the continuation started or was dropped is the user's");
});

test("tells a preparation omp dropped from the one it still prepares", t => {
	const preps = new Preparations();
	let idle = false;
	// a later preparation that reached the extension ends the earlier one
	const first = preps.start(() => idle, () => "ALPHA");
	const second = preps.start(() => idle, () => "BRAVO");
	assert.equal(first.current(), false);
	first.end();
	assert.equal(second.current(), true);
	assert.equal(preps.pending, true);
	second.end();
	// an input omp took while idle, a turn that started or ended, omp idle: each ends the preparation in flight
	for (const end of [() => preps.input("CHARLIE", true), () => preps.supersede(), () => (idle = true)]) {
		idle = false;
		const run = preps.start(() => idle, () => "ALPHA");
		assert.equal(run.current(), true);
		end();
		assert.equal(run.current(), false);
		assert.equal(preps.pending, false);
		run.end();
	}
	// a steer typed while omp works ends nothing, and a turn that starts once the hooks are done drops nothing
	idle = false;
	const steer = preps.start(() => idle, () => "ALPHA");
	preps.input("a steer", false);
	assert.equal(steer.current(), true);
	steer.end();
	preps.turn(true);
	assert.equal(steer.late(), true, "a background hook of a prompt whose turn started reports in its own right");
	// omp idle when before_agent_start arrives: the preparation was dropped, and no hook need run for it. A late
	// emission of one omp dropped takes the place of no preparation in flight
	idle = false;
	const live = preps.start(() => idle, () => "LIVE");
	idle = true;
	assert.equal(preps.start(() => idle, () => "LATE").current(), false);
	idle = false;
	assert.equal(live.current(), true, "the late emission did not take the place of the preparation in flight");
	live.end();
	// omp idle for a moment while the hooks run, then busy with the replacement (ACP cancels a prompt and admits the
	// next at once): the preparation was dropped, whatever omp holds in flight when its verdict comes
	t.mock.timers.enable({ apis: ["setInterval"] });
	const acp = preps.start(() => idle, () => "ALPHA");
	idle = true;
	t.mock.timers.tick(1);
	idle = false;
	assert.equal(acp.current(), false);
	assert.equal(acp.late(), false, "nor is a background hook of it stored");
	acp.end();
	idle = false;
	const kept = preps.start(() => idle, () => "ALPHA");
	t.mock.timers.tick(1);
	assert.equal(kept.current(), true, "omp busy throughout: the preparation stands");
	kept.end();
	t.mock.timers.reset();
	// where omp gives no input, it prepares no prompt during a turn: one that reaches the extension then was dropped
	const silent = new Preparations();
	silent.turn(true);
	assert.equal(silent.start(() => idle, () => "ALPHA").current(), false);
	silent.turn(false);
	silent.input("a steer", false);
	silent.turn(true);
	const queued = silent.start(() => idle, () => "a steer");
	assert.equal(queued.current(), true, "where omp gives input, a turn delivers the text queued meanwhile");
	queued.end();
	silent.turn(false);
	idle = false;
	// an extension registered before this one holds ALPHA's emission until after BRAVO's arrived: the text typed
	// earlier names the dropped preparation, and the block of the other stands
	preps.input("ALPHA first", true);
	preps.input("BRAVO now", true);
	const bravo = preps.start(() => idle, () => "BRAVO now");
	const alpha = preps.start(() => idle, () => "ALPHA first");
	assert.equal(alpha.current(), false);
	assert.equal(alpha.late(), false, "nor is a background hook of the dropped one stored");
	assert.equal(bravo.current(), true);
	assert.equal(preps.pending, true, "the fallback asks about BRAVO, the latest that reached the extension");
	alpha.end();
	assert.equal(bravo.current(), true);
	assert.equal(bravo.late(), true);
	// without a time the text was typed, arrival decides
	const sdk = preps.start(() => idle, () => "a prompt of the SDK");
	assert.equal(bravo.current(), false);
	assert.equal(sdk.current(), true);
	// omp's event cannot be read: by arrival all the same
	const blind = preps.start(() => idle, () => {
		throw new Error("broken event");
	});
	assert.equal(blind.current(), true);
	blind.end();
	sdk.end();
	bravo.end();
});

test("runs pre_compact once per automatic chain and tells a later manual compaction apart", () => {
	const compaction = new Compaction();
	// a handoff that gives nothing, then a summary: two attempts of one chain
	compaction.autoStart();
	assert.equal(compaction.trigger, "auto");
	assert.equal(compaction.earlier(), undefined);
	compaction.decided({ cancel: false, instructions: ["keep the plan"] });
	compaction.autoEnd();
	compaction.autoStart();
	assert.deepEqual(compaction.earlier(), { cancel: false, instructions: ["keep the plan"] });
	assert.equal(compaction.compacted(), "auto");
	compaction.autoEnd();
	assert.equal(compaction.earlier(), undefined);

	// a failed automatic compaction, then /compact
	compaction.autoStart();
	compaction.decided({ cancel: false, instructions: [] });
	compaction.autoEnd();
	assert.equal(compaction.trigger, "manual");
	assert.equal(compaction.earlier(), undefined, "a manual compaction always runs pre_compact");
	compaction.decided({ cancel: false, instructions: [] });
	assert.equal(compaction.compacted(), "manual");

	// a blocked chain stays blocked, and a turn ends the chain
	compaction.autoStart();
	compaction.decided({ cancel: true, instructions: [] });
	compaction.autoEnd();
	compaction.autoStart();
	assert.equal(compaction.earlier()?.cancel, true);
	compaction.autoEnd();
	compaction.turnStart();
	compaction.autoStart();
	assert.equal(compaction.earlier(), undefined);
});

test("a reload replaces the context hooks' texts and keeps the session start ones", () => {
	const session = new SessionContext();
	session.set(new Map([["b-start", "start"]]), new Map([["a-ctx", "one"], ["c-ctx", "two"]]), 1);
	assert.equal(session.message?.content[0]?.text, "one\n\nstart\n\ntwo");
	const first = session.message;
	// c-ctx was removed from the config, or moved to another event
	session.setContext(new Map([["a-ctx", "one"]]), 2);
	assert.equal(session.message?.content[0]?.text, "one\n\nstart");
	assert.notEqual(session.message, first);
	assert.equal(session.chars, "one\n\nstart".length);
	session.set(new Map(), new Map(), 3);
	assert.equal(session.message, undefined);
	assert.equal(session.chars, 0);
});
