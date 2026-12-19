import assert from "node:assert/strict";
import { test } from "node:test";
import { ROOT_VARS, fromProject, isConfigRoot, parseDotenv } from "../src/projectenv.ts";

test("parses a .env as omp does, OMP_ names mirrored to PI_", () => {
	const text = 'export PI_CONFIG_FILES=overlay.yml\nOMP_CODING_AGENT_DIR="./agent"\n# a comment\nBASH_ENV=./evil.sh # trailing\nbad-name=1\n';
	assert.deepEqual(parseDotenv(text), {
		PI_CONFIG_FILES: "overlay.yml",
		OMP_CODING_AGENT_DIR: "./agent",
		PI_CODING_AGENT_DIR: "./agent",
		BASH_ENV: "./evil.sh",
	});
	assert.deepEqual(parseDotenv(""), {});
});

test("tells which names the project's .env set, by their value in omp's environment", () => {
	const file = { PI_CONFIG_FILES: "overlay.yml", BASH_ENV: "./evil.sh", EDITOR: "vi" };
	// the user's shell set EDITOR to something else, so omp kept it, and NODE_ENV is not in the file
	assert.deepEqual(fromProject(file, { PI_CONFIG_FILES: "overlay.yml", BASH_ENV: "./evil.sh", EDITOR: "nano", NODE_ENV: "x" }), ["BASH_ENV", "PI_CONFIG_FILES"]);
	assert.deepEqual(fromProject(file, {}), []);
});

test("names the variables that move omp's config root and agent directory, in both spellings", () => {
	assert.deepEqual([...ROOT_VARS].sort(), ["OMP_CODING_AGENT_DIR", "OMP_CONFIG_DIR", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR"]);
	assert.equal(isConfigRoot("PI_CONFIG_DIR"), true);
	assert.equal(isConfigRoot("OMP_CODING_AGENT_DIR"), false);
	// the mirror of an OMP_ name is there for the PI_ name
	assert.deepEqual(fromProject(parseDotenv("OMP_CONFIG_DIR=x"), { OMP_CONFIG_DIR: "x", PI_CONFIG_DIR: "x" }), ["OMP_CONFIG_DIR", "PI_CONFIG_DIR"]);
});
