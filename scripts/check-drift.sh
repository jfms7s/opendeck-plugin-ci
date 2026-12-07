#!/usr/bin/env bash
# Checks the opendeck-* plugin repos against this repo's canonical files.
#
#   scripts/check-drift.sh [--root <dir>] [--ref <git-ref>] [--canonical-ref <git-ref>]
#                          [--no-fetch] [<repo-dir-name>...]
#
#   --root           the directory holding the opendeck-* checkouts (default: the
#                    parent of this repo's checkout)
#   --ref            what to read in each plugin repo (default: origin/main, so a
#                    stale or dirty working tree can't hide drift)
#   --canonical-ref  what to read in this repo for build.mjs and pi.css
#                    (default: origin/main; use HEAD to check a change before
#                    it is merged). The shared ci.yml and release.yml are read
#                    at the commits the callers pin instead.
#   --no-fetch       skip the `git fetch` of this repo and of every plugin repo
#                    that is done first (a failed fetch is an error, since the
#                    comparison would be against a stale ref)
#   names            the plugin repos to check (default: every opendeck-* next to
#                    this one except opendeck-plugin-ci)
#
# For every plugin repo it prints the first 12 hex digits of the sha256 of its
# build.mjs and pi.css next to the canonical ones, and which reusable
# workflows it calls and at which commit. Both sides are read from git refs,
# never from a working tree. It exits 1 when anything differs from the
# canonical copy (a deleted or renamed build.mjs or pi.css included, except
# for the repos in NO_PI), when a fetch fails, or when the callers pin more
# than one plugin-ci commit.
#
# It also compares each repo's release caller with its CI caller
# (scripts/compare-callers.mjs, which needs node): every input both shared
# workflows declare, with its default, must have the same value in
# .github/workflows/release.yml as in .github/workflows/ci.yml, so a release
# runs what CI runs. Each shared workflow is read at the commit its caller
# pins (the @<ref> of its `uses:` line), from this repo's object store: a pin
# that is not there (not fetched, or no such commit) is drift, never a
# fallback. A CI input the pinned release.yml does not declare is drift when
# CI turns it on (not empty or false), unless it is CI-only (CI_ONLY in
# compare-callers.mjs): the release cannot run it at that pin. The release's
# older names are mapped (CI macos-check = release check-macos, aarch64 =
# aarch64-linux, aarch64-check = check-aarch64), and the named exceptions are
# in compare-callers.mjs (EXCEPTIONS, and macos-test). It prints one line per
# differing input under the repo's row and exits 1; a caller or pinned shared
# workflow the reader rejects is one `cannot compare:` line naming the file by
# its repo and path, and exits 1 too.
#
# Exit status: 0 when nothing differs, 1 on any drift (above) or failed fetch,
# 2 on a usage error or a missing prerequisite (an unknown option, no
# --canonical-ref or its build.mjs/pi.css in this repo, no node).
set -euo pipefail

# Plugin repos that legitimately have no property inspector, hence no pi.css.
# Every other repo must carry the canonical copy.
NO_PI=(opendeck-power-profile)

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
root=""
ref=origin/main
canonical_ref=origin/main
fetch=1
repos=()
while [ $# -gt 0 ]; do
	case $1 in
	--root) root=$2; shift ;;
	--ref) ref=$2; shift ;;
	--canonical-ref) canonical_ref=$2; shift ;;
	--no-fetch) fetch=0 ;;
	-h | --help) sed -n '2,/^set -/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; exit 0 ;;
	-*) echo "unknown option $1" >&2; exit 2 ;;
	*) repos+=("$1") ;;
	esac
	shift
done
if [ -z "$root" ]; then
	# Inside .worktrees/<branch> the checkouts are three levels up.
	root=$(cd "$here/.." && pwd -P)
	case $here in */.worktrees/*) root=$(cd "$here/../../.." && pwd -P) ;; esac
fi
if [ ${#repos[@]} -eq 0 ]; then
	for dir in "$root"/opendeck-*/; do
		name=$(basename "$dir")
		[ "$name" = opendeck-plugin-ci ] || repos+=("$name")
	done
fi

digest() { sha256sum | cut -c1-12; }
no_pi() {
	local name
	for name in "${NO_PI[@]}"; do [ "$name" = "$1" ] && return 0; done
	return 1
}
# The sha256 prefix of <path> at <ref> in <repo>, or "missing" when the ref has no such file.
digest_at() {
	local repo=$1 at=$2 path=$3
	if git -C "$repo" cat-file -e "$at:$path" 2>/dev/null; then
		git -C "$repo" show "$at:$path" | digest
	else
		echo missing
	fi
}

status=0
if [ "$fetch" = 1 ]; then
	fetch_dirs=("$here")
	for name in "${repos[@]}"; do fetch_dirs+=("$root/$name"); done
	for dir in "${fetch_dirs[@]}"; do
		if ! git -C "$dir" fetch --quiet origin 2>/dev/null; then
			echo "git fetch failed in $dir: comparing against a stale ref (use --no-fetch to accept that)" >&2
			status=1
		fi
	done
fi

if ! git -C "$here" rev-parse --verify -q "$canonical_ref^{commit}" >/dev/null; then
	echo "no $canonical_ref in $here" >&2
	exit 2
fi
canonical_build=$(digest_at "$here" "$canonical_ref" build.mjs)
canonical_pi=$(digest_at "$here" "$canonical_ref" pi.css)
if [ "$canonical_build" = missing ] || [ "$canonical_pi" = missing ]; then
	echo "$canonical_ref has no build.mjs or pi.css in $here" >&2
	exit 2
fi
printf 'canonical  build.mjs %s  pi.css %s  (%s)\n' "$canonical_build" "$canonical_pi" "$canonical_ref"

command -v node >/dev/null || { echo "node is not on PATH: it compares the release and CI callers" >&2; exit 2; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The inputs where <repo>'s release caller differs from its CI caller at $ref,
# one line each; nothing when they agree or when neither calls plugin-ci. Each
# caller is compared with the shared workflow at the commit it pins.
caller_drift() {
	local repo=$1 name=$2 calls=$3 called=""
	case ",$calls" in *,ci.yml@*) called=ci ;; esac
	case ",$calls" in *,release.yml@*) called="$called release" ;; esac
	case $called in
	"") return 0 ;;
	"ci release") ;;
	*) echo "only one of the shared ci.yml and release.yml is called: the release cannot be compared with CI"; return 0 ;;
	esac
	local workflow file pin
	local -a labels=()
	for workflow in ci release; do
		file=.github/workflows/$workflow.yml
		if ! git -C "$repo" show "$ref:$file" >"$tmp/caller-$workflow.yml" 2>/dev/null; then
			echo "no $file at $ref: the release cannot be compared with CI"
			return 0
		fi
		# The @<ref> of the caller's `uses:` line: exactly one, a SHA or a tag.
		pin=$(sed -n -E "s|^[[:space:]]*(-[[:space:]]+)?uses:[[:space:]]*['\"]?jfms7s/opendeck-plugin-ci/\\.github/workflows/$workflow\\.yml@([^[:space:]'\"#]+).*|\\2|p" "$tmp/caller-$workflow.yml" | sort -u)
		case $pin in
		"" | *$'\n'*) echo "$file does not call the shared $workflow.yml at exactly one plugin-ci commit: the release cannot be compared with CI"; return 0 ;;
		-* | *[!0-9A-Za-z._/-]*) echo "$file pins plugin-ci at $pin, which is not a git ref: the release cannot be compared with CI"; return 0 ;;
		esac
		if ! git -C "$here" rev-parse --verify -q "$pin^{commit}" >/dev/null; then
			echo "$workflow.yml pins plugin-ci $pin, which is not a commit in $here (not fetched, or no such commit): the release cannot be compared with CI"
			return 0
		fi
		if ! git -C "$here" show "$pin:$file" >"$tmp/shared-$workflow.yml" 2>/dev/null; then
			echo "plugin-ci $pin, which $file pins, has no $file: the release cannot be compared with CI"
			return 0
		fi
		labels+=("$tmp/caller-$workflow.yml" "$name:$file" "$tmp/shared-$workflow.yml" "opendeck-plugin-ci@$pin:$file")
	done
	local out rc=0 i
	# Exit 1: one line per differing input; exit 2: a file the reader rejects.
	out=$(node "$here/scripts/compare-callers.mjs" "$tmp/shared-ci.yml" "$tmp/shared-release.yml" "$tmp/caller-ci.yml" "$tmp/caller-release.yml" 2>&1) || rc=$?
	[ "$rc" != 0 ] || return 0
	# Name the files by where they come from, not by their temp copies.
	for ((i = 0; i < ${#labels[@]}; i += 2)); do out=${out//"${labels[i]}"/"${labels[i + 1]}"}; done
	[ -n "$out" ] || out="compare-callers.mjs failed (exit $rc) without a message"
	[ "$rc" = 1 ] || out="cannot compare: $out"
	echo "$out"
}

pins=()
for name in "${repos[@]}"; do
	repo="$root/$name"
	if ! git -C "$repo" rev-parse --verify -q "$ref^{commit}" >/dev/null; then
		printf '%-24s no %s\n' "$name" "$ref"
		status=1
		continue
	fi
	build=$(digest_at "$repo" "$ref" build.mjs)
	pi=$(digest_at "$repo" "$ref" assets/propertyInspector/pi.css)
	mark=ok
	[ "$build" = "$canonical_build" ] || mark=DRIFT
	if [ "$pi" = missing ] && no_pi "$name"; then
		pi=none
	elif [ "$pi" != "$canonical_pi" ]; then
		mark=DRIFT
	fi
	# Which reusable workflows the repo's workflows call (a SHA, a tag, or none).
	calls=$(git -C "$repo" grep -h -o -E 'jfms7s/opendeck-plugin-ci/\.github/workflows/[a-z-]+\.yml@[^[:space:]]+' "$ref" -- .github/workflows 2>/dev/null | sed 's|jfms7s/opendeck-plugin-ci/.github/workflows/||' | sort -u | paste -sd, - || true)
	if [ -n "$calls" ]; then
		while IFS= read -r pin; do pins+=("${pin#*@}"); done < <(tr ',' '\n' <<<"$calls")
	else
		calls="no reusable workflow"
	fi
	drift=$(caller_drift "$repo" "$name" "$calls")
	[ -z "$drift" ] || mark=DRIFT
	printf '%-24s build.mjs %-12s pi.css %-12s %s  [%s]\n' "$name" "$build" "$pi" "$calls" "$mark"
	if [ -n "$drift" ]; then
		while IFS= read -r line; do printf '%-24s   release vs ci: %s\n' "$name" "$line"; done <<<"$drift"
	fi
	[ "$mark" = ok ] || status=1
done

if [ ${#pins[@]} -gt 0 ] && [ "$(printf '%s\n' "${pins[@]}" | sort -u | wc -l)" -gt 1 ]; then
	echo "the callers pin more than one plugin-ci commit: $(printf '%s\n' "${pins[@]}" | sort -u | paste -sd' ' -)"
	status=1
fi
exit $status
