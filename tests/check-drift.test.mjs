// End-to-end tests of scripts/check-drift.sh (`node --test tests/*.test.mjs`):
// a throwaway plugin-ci clone (with copies of the scripts) and a plugin repo
// whose callers pin it, both real git repos in a temp dir.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const roots = [];
after(() => roots.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { env, encoding: "utf8" }).trim();

// Writes the files (path -> text) into dir, commits them and returns the commit.
function commit(dir, files) {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "fixture");
	return git(dir, "rev-parse", "HEAD");
}

const shared = (inputs) => `on:\n  workflow_call:\n    inputs:\n${inputs.map((l) => `      ${l}\n`).join("")}jobs:\n  a:\n    runs-on: x\n    steps:\n      - run: true\n`;
const caller = (workflow, pin, withLines) => `on: push\njobs:\n  job:\n    uses: jfms7s/opendeck-plugin-ci/.github/workflows/${workflow}@${pin}\n    with:\n${withLines.map((l) => `      ${l}\n`).join("")}`;

// The plugin-ci clone: an old commit whose release.yml has no test-extra, then the current one.
const ci = mkdtempSync(join(tmpdir(), "check-drift-test-"));
roots.push(ci);
const pluginCi = join(ci, "opendeck-plugin-ci");
mkdirSync(join(pluginCi, "scripts"), { recursive: true });
git(ci, "init", "-q", pluginCi);
for (const script of ["check-drift.sh", "compare-callers.mjs"]) copyFileSync(join(repo, "scripts", script), join(pluginCi, "scripts", script));
const ciInputs = ["macos:", "  type: boolean", "  default: false", "test-extra:", "  type: string"];
const oldPin = commit(pluginCi, { "build.mjs": "build\n", "pi.css": "css\n", ".github/workflows/ci.yml": shared(ciInputs), ".github/workflows/release.yml": shared(["macos:", "  type: boolean", "  default: false"]) });
const newPin = commit(pluginCi, { ".github/workflows/release.yml": shared(["macos:", "  type: boolean", "  default: false", "test-extra:", "  type: string"]) });

// Runs check-drift.sh over one plugin repo whose release caller pins releasePin with these `with:` lines.
function checkDrift(releasePin, releaseWith) {
	const root = mkdtempSync(join(tmpdir(), "check-drift-test-"));
	roots.push(root);
	const plugin = join(root, "opendeck-demo");
	git(root, "init", "-q", plugin);
	commit(plugin, { "build.mjs": "build\n", "assets/propertyInspector/pi.css": "css\n", ".github/workflows/ci.yml": caller("ci.yml", newPin, ["test-extra: cargo xtask"]), ".github/workflows/release.yml": caller("release.yml", releasePin, releaseWith) });
	return spawnSync(join(pluginCi, "scripts", "check-drift.sh"), ["--root", root, "--ref", "HEAD", "--canonical-ref", "HEAD", "--no-fetch", "opendeck-demo"], { env, encoding: "utf8" });
}

describe("check-drift.sh", () => {
	test("exits 0 when the release, at the same pin, passes what CI passes", () => {
		const result = checkDrift(newPin, ["test-extra: cargo xtask"]);
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /opendeck-demo .*\[ok\]/);
	});

	test("reads the shared release.yml at the commit the release caller pins", () => {
		const result = checkDrift(oldPin, []);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stdout, /release vs ci: test-extra: ci\.yml "cargo xtask", but the shared release\.yml it pins has no test-extra input/);
	});

	test("a pin that is not a commit here is drift, not a fallback", () => {
		const result = checkDrift("0123456789abcdef0123456789abcdef01234567", ["test-extra: cargo xtask"]);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stdout, /release vs ci: release\.yml pins plugin-ci 0123456789abcdef0123456789abcdef01234567, which is not a commit in /);
	});

	test("a caller the reader rejects is named by its path in the plugin repo", () => {
		const result = checkDrift(newPin, ["test-extra: ~"]);
		assert.equal(result.status, 1, result.stderr);
		assert.match(result.stdout, /release vs ci: cannot compare: opendeck-demo:\.github\/workflows\/release\.yml: job job: input test-extra is null/);
		assert.doesNotMatch(result.stdout, /caller-release\.yml/);
	});
});
