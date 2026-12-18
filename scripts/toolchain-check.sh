#!/usr/bin/env bash
# Says when Rust stable has moved past the shared `rust-toolchain` default.
#
#   scripts/toolchain-check.sh            prints the two versions; exits 0 when
#                                         the default is current, 1 when behind
#   scripts/toolchain-check.sh --issue    when behind, opens one GitHub issue in
#                                         this repo (or retitles and comments on
#                                         the open one) with `gh`, then exits 0;
#                                         needs GH_TOKEN and GH_REPO
#
# The default is read from `.github/workflows/ci.yml` (the `rust-toolchain`
# input); release.yml and mutation.yml must match it. STABLE_VERSION overrides
# the lookup of the latest stable (for tests).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
cd "$here"

issue=false
case "${1:-}" in
	"") ;;
	--issue) issue=true ;;
	*) echo "usage: $0 [--issue]" >&2; exit 2 ;;
esac

# The `default:` of an input in a workflow_call workflow.
input_default() {
	awk -v name="$2" '
		$1 == name ":" { found = 1; next }
		found && $1 == "default:" { gsub(/"/, "", $2); print $2; exit }
		found && /^      [a-z]/ { exit }
	' "$1"
}

default=$(input_default .github/workflows/ci.yml rust-toolchain)
[[ $default =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "toolchain-check: no X.Y.Z rust-toolchain default in ci.yml (got '$default')" >&2; exit 2; }
for wf in release mutation; do
	other=$(input_default ".github/workflows/$wf.yml" rust-toolchain)
	[[ $other == "$default" ]] || { echo "toolchain-check: $wf.yml defaults to '$other', ci.yml to '$default'" >&2; exit 2; }
done

if [[ -n ${STABLE_VERSION:-} ]]; then
	stable=$STABLE_VERSION
else
	# Read the whole manifest first: an early-exiting reader would break curl's pipe.
	manifest=$(curl -fsSL --retry 3 https://static.rust-lang.org/dist/channel-rust-stable.toml)
	stable=$(awk '/^\[pkg\.rust\]$/ { f = 1; next } f && $1 == "version" { gsub(/"/, "", $3); print $3; exit }' <<<"$manifest")
fi
[[ $stable =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "toolchain-check: could not read the latest stable (got '$stable')" >&2; exit 2; }

echo "default $default, stable $stable"
newest=$(printf '%s\n%s\n' "$default" "$stable" | sort -V | tail -n1)
if [[ $default == "$stable" || $newest == "$default" ]]; then
	echo "toolchain-check: the default is current"
	exit 0
fi

title="Rust stable $stable is out (default is $default)"
echo "toolchain-check: $title"
$issue || exit 1

body="Rust stable **$stable** is out; the shared \`rust-toolchain\` default in \`ci.yml\`, \`release.yml\` and \`mutation.yml\` is **$default**.

To move it: set the three defaults and the README's input tables to $stable, run \`cargo clippy --all-targets --locked -- -D warnings\` and the tests of every plugin on $stable, then move each plugin's plugin-ci pin.

Opened by \`toolchain-check.yml\` (${GITHUB_SERVER_URL:-https://github.com}/${GH_REPO}/actions/runs/${GITHUB_RUN_ID:-local})."

# One open issue at a time: any open "Rust stable ... is out" issue is it.
open=$(gh issue list --state open --limit 100 --json number,title \
	--jq '[.[] | select(.title | test("^Rust stable [0-9.]+ is out \\(default is "))] | first | .number // empty')
if [[ -z $open ]]; then
	gh issue create --title "$title" --body "$body"
elif [[ $(gh issue view "$open" --json title --jq .title) == "$title" ]]; then
	echo "toolchain-check: issue #$open already says so"
else
	gh issue edit "$open" --title "$title"
	gh issue comment "$open" --body "$body"
fi
