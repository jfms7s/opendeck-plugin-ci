// Tests for scripts/compare-callers.mjs (`node --test tests/*.test.mjs`): the
// YAML reader, the release-vs-CI comparison, and the example callers.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { CI_ONLY, RENAMED, callerWith, compareCallers, compareFiles, parseYaml, sharedInputs } from "../scripts/compare-callers.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repo, "scripts", "compare-callers.mjs");
const sharedCi = join(repo, ".github", "workflows", "ci.yml");
const sharedRelease = join(repo, ".github", "workflows", "release.yml");
const roots = [];
after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// A caller workflow whose job `job` uses the shared <workflow> with these `with:` lines.
function caller(workflow, withLines) {
	return [
		"name: Caller",
		"on:",
		"  push:",
		'    tags: ["v*"]',
		"permissions: {}",
		"jobs:",
		"  job:",
		"    permissions:",
		"      contents: read",
		`    uses: jfms7s/opendeck-plugin-ci/.github/workflows/${workflow}@0123456789abcdef # v1.2.3`,
		...(withLines === null ? [] : ["    with:", ...withLines.map((l) => (l === "" ? "" : `      ${l}`))]),
		"",
	].join("\n");
}

function shared(inputLines) {
	return ["on:", "  workflow_call:", "    inputs:", ...inputLines.map((l) => `      ${l}`), "jobs:", "  a:", "    runs-on: x", "    steps:", "      - run: true", ""].join("\n");
}

describe("the YAML reader", () => {
	test("reads a | block scalar, keeping comment lines inside it as text", () => {
		const text = caller("ci.yml", ["test-extra: |", "  # a bash comment, not YAML's", "  cargo tree -i secret-service | grep -q '^secret-service '", "", "  shellcheck scripts/x.sh", "macos: true"]);
		assert.deepEqual(callerWith(text, "ci.yml"), {
			"test-extra": "# a bash comment, not YAML's\ncargo tree -i secret-service | grep -q '^secret-service '\n\nshellcheck scripts/x.sh\n",
			macos: "true",
		});
	});

	test("reads |- and |+ chomping", () => {
		const text = caller("ci.yml", ["a: |-", "  one", "  two", "", "b: |+", "  three", "", "c: x"]);
		assert.deepEqual(callerWith(text, "ci.yml"), { a: "one\ntwo", b: "three\n\n", c: "x" });
	});

	test('reads a quoted value holding {bin} and \\"', () => {
		const text = caller("release.yml", [String.raw`check-aarch64: "scripts/check-binary.sh {bin} --runner \"qemu-aarch64 -L /usr/aarch64-linux-gnu\""`, "single: 'it''s {bin}' # trailing comment"]);
		assert.deepEqual(callerWith(text, "release.yml"), {
			"check-aarch64": 'scripts/check-binary.sh {bin} --runner "qemu-aarch64 -L /usr/aarch64-linux-gnu"',
			single: "it's {bin}",
		});
	});

	test("skips comment lines and trailing comments in a with: block", () => {
		const text = caller("ci.yml", ["# The jobs the ruleset requires.", "required-jobs: test macos # inline", "  # an indented comment", "audit: cargo-deny"]);
		assert.deepEqual(callerWith(text, "ci.yml"), { "required-jobs": "test macos", audit: "cargo-deny" });
	});

	test("a caller without with: passes nothing", () => {
		assert.deepEqual(callerWith(caller("release.yml", null), "release.yml"), {});
	});

	test("finds the job that calls the named workflow, and only that one", () => {
		const text = caller("ci.yml", ["a: b"]);
		assert.throws(() => callerWith(text, "release.yml"), /expected one job that uses release\.yml, found 0/);
	});

	test("rejects what it cannot read rather than misreading it", () => {
		for (const lines of [["a: &anchor x"], ["a: >", "  folded"], ['a: "open', '  quote"'], ["a: plain", "  continued"], ["a:", "  - item"], ["a: 1", "a: 2"]]) {
			assert.throws(() => callerWith(caller("ci.yml", lines), "ci.yml"), Error, JSON.stringify(lines));
		}
	});

	test("reads ~, null and an empty value alike, as null; a quoted 'null' stays text", () => {
		assert.deepEqual({ ...parseYaml("a: ~\nb: null\nc: NULL\nd:\ne: 'null'\nf: ~x\n") }, { a: null, b: null, c: null, d: null, e: "null", f: "~x" });
	});

	test("a null with: value is an error, not a default", () => {
		for (const value of ["~", "null", ""]) {
			assert.throws(() => callerWith(caller("ci.yml", [`macos: ${value}`.trimEnd()]), "ci.yml"), /input macos is null/, value);
		}
	});

	test("reads the shared workflows of this repo", () => {
		for (const file of ["ci.yml", "release.yml", "mutation.yml", "check.yml"]) {
			assert.ok(parseYaml(readFileSync(join(repo, ".github", "workflows", file), "utf8")).jobs, file);
		}
	});
});

describe("sharedInputs", () => {
	test("reads each input's type and default, a missing default as the type's empty value", () => {
		const inputs = sharedInputs(shared(["flag:", "  type: boolean", "  default: true", "plain:", "  description: \"no default: {bin}\"", "  type: string", "off:", "  type: boolean", "version:", '  type: string', '  default: "1.98.1"']));
		assert.deepEqual(Object.fromEntries(inputs), {
			flag: { type: "boolean", default: "true" },
			plain: { type: "string", default: "" },
			off: { type: "boolean", default: "false" },
			version: { type: "string", default: "1.98.1" },
		});
	});

	test("a null default is an error; a missing one is not", () => {
		for (const value of ["~", "null", ""]) {
			assert.throws(() => sharedInputs(shared(["flag:", "  type: boolean", `  default: ${value}`.trimEnd()])), /input flag: default is null/, value);
		}
	});

	test("macos-test defaults to true in the shared release.yml", () => {
		assert.equal(sharedInputs(readFileSync(sharedRelease, "utf8")).get("macos-test").default, "true");
	});
});

describe("compareCallers", () => {
	const ciInputs = sharedInputs(readFileSync(sharedCi, "utf8"));
	const releaseInputs = sharedInputs(readFileSync(sharedRelease, "utf8"));
	const compare = (ciWith, releaseWith) => compareCallers({ ciInputs, releaseInputs, ciWith, releaseWith });

	test("agrees when the shared inputs match, written or by default", () => {
		assert.deepEqual(compare({ audit: "cargo-deny", "deny-checks": "advisories", macos: "true", "rust-cache": "false", coverage: "false" }, { audit: "cargo-deny", macos: "True" }), []);
	});

	test("names each differing input, an omitted one by its default", () => {
		assert.deepEqual(compare({ audit: "cargo-deny", "deny-checks": "advisories sources", "clippy-darwin": "true" }, {}), [
			'clippy-darwin: ci.yml true, release.yml false (default)',
			'audit: ci.yml "cargo-deny", release.yml "" (default)',
			'deny-checks: ci.yml "advisories sources", release.yml "advisories" (default)',
		]);
	});

	test("maps CI's macos-check, aarch64 and aarch64-check to the release's names", () => {
		assert.deepEqual(compare({ "macos-check": "x {bin}", aarch64: "true", "aarch64-check": "y {bin}" }, { "check-macos": "x {bin}", "aarch64-linux": "true", "check-aarch64": "y {bin}" }), []);
		assert.deepEqual(compare({ "macos-check": "x {bin}", aarch64: "true", "aarch64-check": "y {bin}" }, { "check-aarch64": "z {bin}" }), [
			'aarch64/aarch64-linux: ci.yml true, release.yml false (default)',
			'aarch64-check/check-aarch64: ci.yml "y {bin}", release.yml "z {bin}"',
			'macos-check/check-macos: ci.yml "x {bin}", release.yml "" (default)',
		]);
	});

	test("allows check-aarch64 when CI has no aarch64-check", () => {
		assert.deepEqual(compare({ aarch64: "true" }, { "aarch64-linux": "true", "check-aarch64": "y {bin}" }), []);
	});

	test("block scalars compare by their text", () => {
		const ci = callerWith(caller("ci.yml", ["test-extra: |", "  one", "  two"]), "ci.yml");
		const release = callerWith(caller("release.yml", ["test-extra: |", "  one", "  two"]), "release.yml");
		assert.deepEqual(compare(ci, release), []);
		assert.deepEqual(compare(ci, { "test-extra": "one\n" }), ['test-extra: ci.yml "one\\ntwo\\n", release.yml "one\\n"']);
	});

	test("a release must not skip the macOS tests while CI runs the macos job", () => {
		assert.deepEqual(compare({}, { "macos-test": "false" }), ["macos-test: release.yml false while ci.yml runs the macos job: the release must test on macOS what CI tests"]);
		assert.deepEqual(compare({ macos: "false" }, { macos: "false", "macos-test": "false" }), []);
	});

	test("an input the shared workflow does not declare is reported", () => {
		assert.deepEqual(compare({}, { "macos-tests": "true" }), ["macos-tests: release.yml passes an input the shared release.yml does not declare"]);
	});

	test("every CI input is either CI-only or one the release declares", () => {
		for (const name of ciInputs.keys()) {
			assert.ok(CI_ONLY.has(name) !== releaseInputs.has(RENAMED[name] ?? name), name);
		}
	});

	// The shared release.yml at an older pin: without the CI checks it gained later, macos-test off by default.
	const without = (...names) => new Map([...releaseInputs].filter(([name]) => !names.includes(name)));
	const oldRelease = without("clippy-darwin", "test-extra", "macos-extra", "macos-test-args", "check-aarch64").set("macos-test", { type: "boolean", default: "false" });
	const compareOld = (ciWith, releaseWith) => compareCallers({ ciInputs, releaseInputs: oldRelease, ciWith, releaseWith });

	test("a check CI runs that the pinned release.yml cannot run is reported", () => {
		assert.deepEqual(compareOld({ "test-extra": "true", "clippy-darwin": "true", aarch64: "true", "aarch64-check": "y {bin}", msrv: "1.88.0", coverage: "false" }, { "aarch64-linux": "true", "macos-test": "true" }), [
			'clippy-darwin: ci.yml true, but the shared release.yml it pins has no clippy-darwin input: the release cannot run it',
			'test-extra: ci.yml "true", but the shared release.yml it pins has no test-extra input: the release cannot run it',
			'aarch64-check/check-aarch64: ci.yml "y {bin}", but the shared release.yml it pins has no check-aarch64 input: the release cannot run it',
		]);
	});

	test("an input the pinned release.yml lacks is fine while CI leaves it off", () => {
		assert.deepEqual(compareOld({ "test-extra": "", "clippy-darwin": "false" }, { "macos-test": "true" }), []);
	});

	test("an older pin's macos-test default counts", () => {
		assert.deepEqual(compareOld({}, {}), ["macos-test: release.yml false (default) while ci.yml runs the macos job: the release must test on macOS what CI tests"]);
	});

	test("a pinned release.yml with no macos-test cannot test on macOS", () => {
		assert.deepEqual(compareCallers({ ciInputs, releaseInputs: without("macos-test"), ciWith: {}, releaseWith: {} }), ["macos-test: the shared release.yml it pins has no macos-test input while ci.yml runs the macos job: the release must test on macOS what CI tests"]);
	});
});

describe("the example callers", () => {
	const examples = readdirSync(join(repo, "examples"), { withFileTypes: true }).filter((e) => e.isDirectory());

	test("there are six", () => assert.equal(examples.length, 6));

	for (const { name } of examples) {
		test(`${name}: release.yml passes what ci.yml passes`, () => {
			const dir = join(repo, "examples", name);
			assert.deepEqual(compareFiles(sharedCi, sharedRelease, join(dir, "ci.yml"), join(dir, "release.yml")), []);
		});
	}
});

describe("the command line", () => {
	const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

	test("exits 1 with one line per differing input", () => {
		const dir = mkdtempSync(join(tmpdir(), "compare-callers-test-"));
		roots.push(dir);
		writeFileSync(join(dir, "ci.yml"), caller("ci.yml", ['pi-tests: "tests/*.test.mjs"', "audit: cargo-deny"]));
		writeFileSync(join(dir, "release.yml"), caller("release.yml", ["audit: cargo-deny"]));
		const result = run(sharedCi, sharedRelease, join(dir, "ci.yml"), join(dir, "release.yml"));
		assert.equal(result.status, 1, result.stderr);
		assert.equal(result.stdout, 'pi-tests: ci.yml "tests/*.test.mjs", release.yml "" (default)\n');
	});

	test("exits 0 and prints nothing when they agree", () => {
		const dir = join(repo, "examples", "synology");
		const result = run(sharedCi, sharedRelease, join(dir, "ci.yml"), join(dir, "release.yml"));
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout, "");
	});

	test("exits 2 on a file it cannot read", () => {
		const result = run(sharedCi, sharedRelease, join(repo, "no-such.yml"), join(repo, "no-such.yml"));
		assert.equal(result.status, 2);
		assert.match(result.stderr, /no-such\.yml/);
	});
});
