import assert from "node:assert/strict";
import { test } from "node:test";
import { ISSUES, type Imports, loadHost, otherCopy, readLayers, readSetting, warningText } from "../src/host.ts";

function fakeSetting(value: unknown = { a: { event: "context", file: "x" } }) {
	return { get: () => value };
}

// an omp whose modules can be taken away (undefined) or replaced by another shape
function fakeOmp(overrides: Partial<Record<keyof Imports, unknown>> = {}) {
	const setting = fakeSetting();
	const registered: unknown[] = [];
	const modules: Partial<Record<keyof Imports, unknown>> = {
		registry: {
			lookup: () => undefined,
			register: (definition: unknown) => {
				registered.push(definition);
				return setting;
			},
		},
		settings: { isSettingsInitialized: () => true },
		main: { getAgentDir: () => "/agent" },
		...overrides,
	};
	const load = (key: keyof Imports) => async () => {
		if (modules[key] === undefined) throw new Error(`Cannot find module for ${key}`);
		return modules[key];
	};
	const imports: Imports = { registry: load("registry"), settings: load("settings"), main: load("main"), dotenvPin: load("dotenvPin") };
	return { imports, setting, registered };
}

test("uses every part when omp offers them all", async () => {
	const omp = fakeOmp();
	const host = await loadHost(omp.imports, "eventHooks");
	assert.equal(host.setting, omp.setting);
	assert.equal(host.settingsReady(), true);
	assert.equal(host.agentDir, "/agent");
	assert.deepEqual(host.missing, []);
	assert.deepEqual(omp.registered, [{ id: "eventHooks", type: "record", default: {} }]);
});

test("takes a setting that is already registered instead of registering it again", async () => {
	const existing = fakeSetting();
	const omp = fakeOmp({ registry: { lookup: () => existing, register: () => assert.fail("registered twice") } });
	assert.equal((await loadHost(omp.imports, "eventHooks")).setting, existing);
});

test("turns hooks off when the registry is gone, changed or throws", async () => {
	for (const registry of [undefined, { lookup: () => undefined }, { lookup: () => ({ value: 1 }), register: () => undefined }, { lookup: () => undefined, register: () => { throw new Error("changed"); } }]) {
		const host = await loadHost(fakeOmp({ registry }).imports, "eventHooks");
		assert.equal(host.setting, undefined);
		assert.deepEqual(host.missing, ["registry"]);
	}
});

test("turns hooks off when the settings check is gone", async () => {
	const host = await loadHost(fakeOmp({ settings: { somethingElse: true } }).imports, "eventHooks");
	assert.equal(host.setting, undefined);
	assert.equal(host.settingsReady(), false);
	assert.deepEqual(host.missing, ["settingsCheck"]);
});

test("reports a missing agent directory and keeps the rest", async () => {
	for (const main of [undefined, {}, { getAgentDir: () => "" }, { getAgentDir: () => { throw new Error("x"); } }]) {
		const host = await loadHost(fakeOmp({ main }).imports, "eventHooks");
		assert.ok(host.setting);
		assert.equal(host.agentDir, undefined);
		assert.deepEqual(host.missing, ["agentDir"]);
	}
});

test("reads the setting without throwing, saying why it could not", () => {
	assert.deepEqual(readSetting(fakeSetting({ a: {} }), () => ({})), { value: { a: {} } });
	assert.deepEqual(readSetting(fakeSetting([]), () => ({})), { error: "the merged eventHooks is not a mapping" });
	assert.deepEqual(readSetting({ get: () => { throw new RangeError("Maximum call stack size exceeded"); } }, () => ({})), { error: "Maximum call stack size exceeded" });
	assert.deepEqual(readSetting(fakeSetting(), () => { throw new Error("Settings not initialized"); }), { error: "Settings not initialized" });
});

test("reads the user's and the project's layer each on its own", () => {
	const scope = (global: unknown, project: unknown) => () => ({ getGlobalSettings: () => global, getProjectSettings: () => project });
	assert.deepEqual(readLayers(scope({ eventHooks: { g: { command: "y" } } }, { eventHooks: { a: { command: "x" } } }), "eventHooks"), {
		global: { value: { g: { command: "y" } } },
		project: { value: { a: { command: "x" } } },
	});
	assert.deepEqual(readLayers(scope({}, { other: 1 }), "eventHooks"), { global: { value: {} }, project: { value: {} } });
	// a project block that is not a mapping is ignored and reported: omp drops the whole setting for it
	for (const bad of [null, [], "none", 0, false]) {
		assert.deepEqual(readLayers(scope({ eventHooks: { g: { command: "y" } } }, { eventHooks: bad }), "eventHooks"), {
			global: { value: { g: { command: "y" } } },
			project: { value: {} },
			projectInvalid: true,
		});
	}
	// omp's copy of a project layer nested too deep throws: the user's layer is still read
	const deep = () => ({ getGlobalSettings: () => ({ eventHooks: { g: { command: "y" } } }), getProjectSettings: () => { throw new RangeError("Maximum call stack size exceeded"); } });
	assert.deepEqual(readLayers(deep, "eventHooks"), { global: { value: { g: { command: "y" } } }, project: { error: "Maximum call stack size exceeded" } });
	const userBroken = () => ({ getGlobalSettings: () => { throw new Error("boom"); }, getProjectSettings: () => ({}) });
	assert.deepEqual(readLayers(userBroken, "eventHooks"), { global: { error: "boom" }, project: { value: {} } });
	assert.deepEqual(readLayers(scope({}, undefined), "eventHooks"), { global: { value: {} }, project: { error: "the layer is not a mapping" } });
	assert.equal(readLayers(() => ({ getProjectSettings: () => ({}) }), "eventHooks"), undefined, "no global layer");
	// omp's view of the user's own layers, --config included, when it has one of the expected shape
	const withView = (view: unknown) => () => ({ getGlobalSettings: () => ({}), getProjectSettings: () => ({}), grantAuthority: () => view });
	assert.deepEqual(readLayers(withView({ getGlobalSettings: () => ({ eventHooks: { g: { command: "y" } } }) }), "eventHooks")?.operator, { value: { g: { command: "y" } } });
	for (const view of [undefined, {}, { getGlobalSettings: 1 }]) assert.equal(readLayers(withView(view), "eventHooks")?.operator, undefined, JSON.stringify(view));
	const throwing = () => ({ getGlobalSettings: () => ({}), getProjectSettings: () => ({}), grantAuthority: () => { throw new Error("gone"); } });
	assert.equal(readLayers(throwing, "eventHooks")?.operator, undefined);
	assert.equal(readLayers(() => ({}), "eventHooks"), undefined);
	assert.equal(readLayers(() => { throw new Error("no settings"); }, "eventHooks"), undefined);
});

test("takes the launch directory and the scoped settings lookup from omp when it has them", async () => {
	const session = { getGlobalSettings: () => ({}) };
	const host = await loadHost(fakeOmp({ settings: { isSettingsInitialized: () => true, findScopedSettings: () => session }, dotenvPin: { getDotenvProjectDir: () => "/launch" } }).imports, "eventHooks");
	assert.equal(host.launchDir, "/launch");
	assert.equal(host.scopedSettings?.(), session);
	const older = await loadHost(fakeOmp({ dotenvPin: { launchProjectDir: "/started" } }).imports, "eventHooks");
	assert.equal(older.launchDir, "/started");
	assert.equal(older.scopedSettings, undefined);
	assert.deepEqual(older.missing, []);
	// a lookup that finds nothing, gives something else or throws counts as no scoped instance
	for (const findScopedSettings of [() => undefined, () => "settings", () => { throw new Error("gone"); }]) {
		const other = await loadHost(fakeOmp({ settings: { isSettingsInitialized: () => true, findScopedSettings } }).imports, "eventHooks");
		assert.equal(other.scopedSettings?.(), undefined);
	}
});

test("lets the first copy of the extension run and stops a second one", () => {
	const registry: Record<symbol, unknown> = {};
	const key = Symbol("copy");
	assert.equal(otherCopy(registry, key, "file:///a/src/index.ts"), undefined);
	assert.equal(otherCopy(registry, key, "file:///a/src/index.ts?reload=2"), undefined, "the same module bound again");
	assert.equal(otherCopy(registry, key, "file:///b/src/index.ts"), "file:///a/src/index.ts");
});

test("names what changed and what stops working", () => {
	assert.equal(
		warningText(["registry"]),
		`omp-event-hooks: this omp version changed the settings registry, which the extension relies on. Hooks are off. Please report it at ${ISSUES}.`,
	);
	assert.equal(
		warningText(["layers", "agentDir"]),
		`omp-event-hooks: this omp version changed the raw settings layers and the agent directory, which the extension relies on. Every entry counts as the project's, so a command or a file outside the project runs only after /event-hooks trust. Project commands cannot be trusted, so they do not run. Please report it at ${ISSUES}.`,
	);
	assert.match(warningText(["agentDir", "settingsRead"]), /Hooks are off\. Please/);
});
