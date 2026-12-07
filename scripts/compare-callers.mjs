#!/usr/bin/env node
// Compares a plugin's release caller with its CI caller: the release must run
// what CI runs, so every input both shared workflows declare must have the same
// value in the two `with:` blocks (an input left out counts as its default).
//
//   node scripts/compare-callers.mjs <shared ci.yml> <shared release.yml> <caller ci.yml> <caller release.yml>
//
// Prints one line per differing input and exits 1 when there is any, 2 when a
// file cannot be read. scripts/check-drift.sh runs it for every plugin repo
// with the shared ci.yml and release.yml at the commits the two callers pin,
// so the input lists and their defaults are never hard-coded here (only which
// CI inputs the release deliberately lacks, CI_ONLY).
//
// No dependency and no YAML library: the reader below handles the block YAML
// the workflows use (nested mappings, plain, quoted and `|` block scalars,
// comments). Sequences and flow collections are skipped as opaque values; a
// construct it does not handle (anchors, tags, `>` and multi-line plain or
// quoted scalars) is an error, never a silent misread. A plain `~` or `null`
// (any case) reads as null, like an empty value; a null `with:` value or
// `default:` is an error, since what GitHub makes of it is not this reader's
// guess. Plain scalars are otherwise text: `1.10` and `1.1` differ.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The release kept three older names; each maps CI's name to the release's.
export const RENAMED = {
	"macos-check": "check-macos",
	aarch64: "aarch64-linux",
	"aarch64-check": "check-aarch64",
};

// CI inputs the release deliberately has no counterpart for: jobs and settings
// the release's own build does instead (bundle, aarch64 cross build), or that a
// release never wants (cache, coverage, MSRV, quality, the gate). Any other CI
// input the pinned release.yml lacks is drift when CI turns it on.
export const CI_ONLY = new Set([
	"rust-cache",
	"coverage",
	"cargo-llvm-cov-version",
	"bundle",
	"bundle-target",
	"bundle-lto",
	"release-notes-check",
	"msrv",
	"msrv-macos",
	"quality",
	"required-jobs",
]);

// Shared inputs whose values may differ, each with its reason.
export const EXCEPTIONS = {
	// CI's aarch64 job may only `cargo check` (no aarch64-check), while the
	// release builds the binary anyway and may start it under qemu: the release
	// may check more than CI.
	"check-aarch64": { allowed: (ci) => ci === "" },
};

// A value the reader skips over: a sequence or a flow collection.
export class Opaque {
	constructor(kind) {
		this.kind = kind;
	}
}

const BLANK_OR_COMMENT = /^\s*(#.*)?$/;
// The plain scalars YAML reads as null (an empty value is null too).
const NULLS = new Set(["~", "null", "Null", "NULL"]);
// The one-character escapes of a double-quoted scalar.
const ESCAPES = { 0: "\0", a: "\x07", b: "\b", t: "\t", "\t": "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", N: "\u0085", _: " ", L: " ", P: " " };

function fail(line, message) {
	throw new Error(`line ${line + 1}: ${message}`);
}

function indentOf(line) {
	return line.length - line.trimStart().length;
}

function skipBlank(lines, i) {
	while (i < lines.length && BLANK_OR_COMMENT.test(lines[i])) i++;
	return i;
}

const isSequenceItem = (body) => body === "-" || body.startsWith("- ");

// A quoted scalar that starts at text[0]; returns its value and the rest of the line.
function readQuoted(text, line) {
	const quote = text[0];
	let value = "";
	for (let k = 1; k < text.length; k++) {
		const c = text[k];
		if (quote === "'") {
			if (c === "'") {
				if (text[k + 1] === "'") {
					value += "'";
					k++;
					continue;
				}
				return { value, rest: text.slice(k + 1) };
			}
			value += c;
			continue;
		}
		if (c === '"') return { value, rest: text.slice(k + 1) };
		if (c !== "\\") {
			value += c;
			continue;
		}
		const e = text[++k];
		if (e !== undefined && Object.hasOwn(ESCAPES, e)) {
			value += ESCAPES[e];
			continue;
		}
		const width = { x: 2, u: 4, U: 8 }[e];
		const hex = width && text.slice(k + 1, k + 1 + width);
		if (!width || !/^[0-9a-fA-F]+$/.test(hex) || hex.length !== width) fail(line, `bad escape \\${e ?? ""} in a double-quoted scalar`);
		value += String.fromCodePoint(parseInt(hex, 16));
		k += width;
	}
	fail(line, "a quoted scalar must end on its own line (multi-line quoted scalars are not supported)");
}

// `key: rest` -> { key, rest }.
function splitKey(body, line) {
	if (body[0] === '"' || body[0] === "'") {
		const { value, rest } = readQuoted(body, line);
		if (!/^:(\s|$)/.test(rest)) fail(line, "expected `:` after a quoted key");
		return { key: value, rest: rest.slice(1).trim() };
	}
	const match = /^([^\s#'"[\]{}&*!|>%@`-][^]*?|-[^\s][^]*?):(?:\s+([^]*))?$/.exec(body);
	if (!match) fail(line, `expected \`key: value\`, got ${JSON.stringify(body)}`);
	return { key: match[1].trimEnd(), rest: (match[2] ?? "").trim() };
}

// The lines of a `|` block scalar after line i; indent is the key's indentation.
function readBlockScalar(lines, i, indent, header) {
	const match = /^([|>])([+-]?)([1-9]?)([+-]?)$/.exec(header.replace(/\s+#.*$/, "").trim());
	if (!match || match[1] === ">" || (match[2] && match[4])) fail(i, `unsupported block scalar header ${JSON.stringify(header)} (only |, |-, |+ and an indentation digit)`);
	const chomp = match[2] || match[4];
	let j = i + 1;
	let contentIndent = match[3] ? indent + Number(match[3]) : 0;
	if (!contentIndent) {
		const first = lines.slice(j).find((l) => l.trim() !== "");
		contentIndent = first === undefined ? indent + 1 : Math.max(indentOf(first), indent + 1);
	}
	const body = [];
	for (; j < lines.length; j++) {
		const l = lines[j];
		if (l.trim() === "") body.push(l.slice(contentIndent));
		else if (indentOf(l) >= contentIndent) body.push(l.slice(contentIndent));
		else break;
	}
	let last = body.length - 1;
	while (last >= 0 && body[last] === "") last--;
	const text = body.slice(0, last + 1).join("\n");
	let value;
	if (chomp === "-") value = text;
	else if (chomp === "+") value = text + "\n".repeat(body.length - last);
	else value = last >= 0 ? `${text}\n` : "";
	return { value, next: j };
}

// Skips the lines of a nested value deeper than indent (and, for a sequence at
// the key's own indentation, its `- ` items).
function skipOpaque(lines, i, indent, compactSequence) {
	let j = i;
	for (;;) {
		const k = skipBlank(lines, j);
		if (k >= lines.length) return k;
		const ind = indentOf(lines[k]);
		if (ind > indent || (compactSequence && ind === indent && isSequenceItem(lines[k].slice(ind)))) j = k + 1;
		else return k;
	}
}

function parseValue(lines, i, indent, rest) {
	if (rest === "" || rest.startsWith("#")) {
		const j = skipBlank(lines, i + 1);
		if (j >= lines.length) return { value: null, next: i + 1 };
		const ind = indentOf(lines[j]);
		const body = lines[j].slice(ind);
		if (ind > indent) {
			if (isSequenceItem(body)) return { value: new Opaque("sequence"), next: skipOpaque(lines, j, indent, false) };
			const { map, next } = parseMapping(lines, j, ind);
			const k = skipBlank(lines, next);
			if (k < lines.length && indentOf(lines[k]) > indent) fail(k, "unexpected indentation");
			return { value: map, next };
		}
		if (ind === indent && isSequenceItem(body)) return { value: new Opaque("sequence"), next: skipOpaque(lines, j, indent, true) };
		return { value: null, next: i + 1 };
	}
	if (rest[0] === "|" || rest[0] === ">") return readBlockScalar(lines, i, indent, rest);
	if (rest[0] === '"' || rest[0] === "'") {
		const { value, rest: after } = readQuoted(rest, i);
		if (!BLANK_OR_COMMENT.test(after)) fail(i, `unexpected text after a quoted scalar: ${JSON.stringify(after)}`);
		return { value, next: i + 1 };
	}
	if (rest[0] === "[" || rest[0] === "{") {
		// Flow collections (`[main]`, `{}`) are skipped; they must close on their line.
		let depth = 0;
		let quote = null;
		for (const c of rest) {
			if (quote) {
				if (c === quote) quote = null;
			} else if (c === '"' || c === "'") quote = c;
			else if (c === "[" || c === "{") depth++;
			else if (c === "]" || c === "}") depth--;
		}
		if (depth !== 0) fail(i, "a flow collection must close on its own line");
		return { value: new Opaque("flow"), next: i + 1 };
	}
	if ("&*!%@`".includes(rest[0])) fail(i, `unsupported YAML (anchor, alias, tag or reserved character): ${JSON.stringify(rest)}`);
	const value = rest.replace(/\s+#.*$/, "").trimEnd();
	const j = skipBlank(lines, i + 1);
	if (j < lines.length && indentOf(lines[j]) > indent) fail(j, "multi-line plain scalars are not supported");
	return { value: NULLS.has(value) ? null : value, next: i + 1 };
}

function parseMapping(lines, i, indent) {
	const map = Object.create(null);
	for (;;) {
		i = skipBlank(lines, i);
		if (i >= lines.length) break;
		const ind = indentOf(lines[i]);
		if (ind < indent) break;
		if (ind > indent) fail(i, "unexpected indentation");
		const body = lines[i].slice(ind);
		if (isSequenceItem(body)) break;
		const { key, rest } = splitKey(body, i);
		if (key in map) fail(i, `duplicate key ${key}`);
		const { value, next } = parseValue(lines, i, indent, rest);
		map[key] = value;
		i = next;
	}
	return { map, next: i };
}

// Parses the block-YAML subset described at the top of this file into nested
// null-prototype objects: a scalar is a string, an empty value, `~` or `null`
// is null, a sequence or flow collection an Opaque.
export function parseYaml(text) {
	const lines = text.split(/\r?\n/);
	lines.forEach((l, n) => {
		if (/^ *\t/.test(l) && l.trim() !== "") fail(n, "tab in indentation");
	});
	let start = skipBlank(lines, 0);
	if (lines[start]?.trim() === "---") start = skipBlank(lines, start + 1);
	const { map, next } = parseMapping(lines, start, start < lines.length ? indentOf(lines[start]) : 0);
	const k = skipBlank(lines, next);
	if (k < lines.length) fail(k, "unexpected content (the top level must be one mapping)");
	return map;
}

const isMapping = (v) => v !== null && typeof v === "object" && !(v instanceof Opaque);

// A caller's value as the shared workflow sees it: booleans compare by value
// (`true` = "true"), everything else as text. Undefined (no default) is the
// type's empty value.
function normalize(type, value) {
	if (value === undefined) return type === "boolean" ? "false" : type === "number" ? "0" : "";
	return type === "boolean" ? value.toLowerCase() : value;
}

// The inputs of a reusable workflow (`on.workflow_call.inputs`): name -> { type, default }.
export function sharedInputs(text) {
	const doc = parseYaml(text);
	const inputs = doc.on?.workflow_call?.inputs;
	if (!isMapping(inputs)) throw new Error("no on.workflow_call.inputs mapping");
	const out = new Map();
	for (const [name, spec] of Object.entries(inputs)) {
		const type = (isMapping(spec) && spec.type) || "string";
		const fallback = isMapping(spec) ? spec.default : undefined;
		if (fallback === null) throw new Error(`input ${name}: default is null (write the value, or leave default out)`);
		if (fallback !== undefined && typeof fallback !== "string") throw new Error(`input ${name}: default is not a scalar`);
		out.set(name, { type, default: normalize(type, fallback) });
	}
	return out;
}

// The `with:` block of the one job in a caller that `uses:` the shared
// <workflow> (e.g. "release.yml"): input name -> value. No `with:` is {}.
export function callerWith(text, workflow) {
	const doc = parseYaml(text);
	const pattern = new RegExp(`(^|/)\\.github/workflows/${workflow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(@|$)`);
	const jobs = isMapping(doc.jobs) ? Object.entries(doc.jobs) : [];
	const callers = jobs.filter(([, job]) => isMapping(job) && typeof job.uses === "string" && pattern.test(job.uses));
	if (callers.length !== 1) throw new Error(`expected one job that uses ${workflow}, found ${callers.length}`);
	const [name, job] = callers[0];
	if (job.with === undefined || job.with === null) return {};
	if (!isMapping(job.with)) throw new Error(`job ${name}: \`with:\` is not a block mapping`);
	const out = {};
	for (const [key, value] of Object.entries(job.with)) {
		if (value === null) throw new Error(`job ${name}: input ${key} is null (write the value, or leave the input out for its default)`);
		if (typeof value !== "string") throw new Error(`job ${name}: input ${key} is not a scalar`);
		out[key] = value;
	}
	return out;
}

// The value a caller gives <name>: what it passes, else the shared default.
// `shown` is how a drift line prints it.
function effective(inputs, passed, name) {
	const { type, default: fallback } = inputs.get(name);
	const given = Object.hasOwn(passed, name);
	const value = given ? normalize(type, passed[name]) : fallback;
	const shown = (type === "boolean" ? value : JSON.stringify(value)) + (given ? "" : " (default)");
	return { value, shown };
}

// The drift between a CI caller and a release caller: one line per input that
// differs, empty when the release runs what CI runs.
export function compareCallers({ ciInputs, releaseInputs, ciWith, releaseWith }) {
	const lines = [];
	for (const [file, inputs, passed] of [["ci.yml", ciInputs, ciWith], ["release.yml", releaseInputs, releaseWith]]) {
		for (const key of Object.keys(passed)) {
			if (!inputs.has(key)) lines.push(`${key}: ${file} passes an input the shared ${file} does not declare`);
		}
	}
	for (const ciName of ciInputs.keys()) {
		const releaseName = RENAMED[ciName] ?? ciName;
		const label = ciName === releaseName ? ciName : `${ciName}/${releaseName}`;
		const ci = effective(ciInputs, ciWith, ciName);
		if (!releaseInputs.has(releaseName)) {
			// An older pinned release.yml may lack a check CI has: drift once CI
			// turns it on (anything but empty or false), as the release cannot run it.
			if (!CI_ONLY.has(ciName) && ci.value !== "" && ci.value !== "false") {
				lines.push(`${label}: ci.yml ${ci.shown}, but the shared release.yml it pins has no ${releaseName} input: the release cannot run it`);
			}
			continue;
		}
		const release = effective(releaseInputs, releaseWith, releaseName);
		if (ci.value === release.value || EXCEPTIONS[releaseName]?.allowed(ci.value, release.value)) continue;
		lines.push(`${label}: ci.yml ${ci.shown}, release.yml ${release.shown}`);
	}
	// macos-test has no CI twin (CI always tests in its macos job): a release
	// that builds on macOS without testing there skips what CI runs.
	if (ciInputs.has("macos") && effective(ciInputs, ciWith, "macos").value === "true") {
		const reason = "while ci.yml runs the macos job: the release must test on macOS what CI tests";
		if (!releaseInputs.has("macos-test")) {
			lines.push(`macos-test: the shared release.yml it pins has no macos-test input ${reason}`);
		} else {
			const macosTest = effective(releaseInputs, releaseWith, "macos-test");
			if (macosTest.value === "false") lines.push(`macos-test: release.yml ${macosTest.shown} ${reason}`);
		}
	}
	return lines;
}

// compareCallers over four files (paths): the shared ci.yml and release.yml,
// then the caller ci.yml and release.yml.
export function compareFiles(sharedCi, sharedRelease, callerCi, callerRelease) {
	const read = (path, parse, ...args) => {
		try {
			return parse(readFileSync(path, "utf8"), ...args);
		} catch (error) {
			throw new Error(`${path}: ${error.message}`);
		}
	};
	return compareCallers({
		ciInputs: read(sharedCi, sharedInputs),
		releaseInputs: read(sharedRelease, sharedInputs),
		ciWith: read(callerCi, callerWith, "ci.yml"),
		releaseWith: read(callerRelease, callerWith, "release.yml"),
	});
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const paths = process.argv.slice(2);
	if (paths.length !== 4) {
		console.error("usage: node scripts/compare-callers.mjs <shared ci.yml> <shared release.yml> <caller ci.yml> <caller release.yml>");
		process.exit(2);
	}
	let lines;
	try {
		lines = compareFiles(...paths);
	} catch (error) {
		console.error(error.message);
		process.exit(2);
	}
	for (const line of lines) console.log(line);
	process.exit(lines.length ? 1 : 0);
}
