#!/usr/bin/env bash
# Live acceptance matrix: runs every scenario against one model with the proxy extension.
# Usage: tools/live-matrix.sh <model-id> <out-dir> [parallel] [scenario-id...]
set -u
model="$1"
out="$2"
par="${3:-3}"
shift 3
cd "$(dirname "$0")/.." || exit 2
ext="$(pwd)/extension/index.ts"
ids=("$@")
if [ "${#ids[@]}" -eq 0 ]; then
	ids=(tools/live/scenarios/*.prompt)
	ids=("${ids[@]##*/}")
	ids=("${ids[@]%.prompt}")
fi
run_one() {
	id="$1"
	dir="$OUT/$id"
	mkdir -p "$dir"
	if [ "$id" = "s05-build" ]; then
		printf 'all:\n\t@echo built\n' > "$dir/Makefile"
	fi
	start=$(date +%s)
	# A prompt names the repository as __ROOT__ and any local skill script as __SKILL_SCRIPT__.
	prompt="$(sed -e "s#__ROOT__#$ROOT#g" -e "s#__SKILL_SCRIPT__#$SKILL_SCRIPT#g" "$ROOT/tools/live/scenarios/$id.prompt")"
	# Discovery stays off: the proxy and the probe come by path, so the run does not depend on a global install.
	cd "$dir" && POVODOK_LOG="$dir/proxy.log" PROBE_LOG="$dir/requests.log" timeout 300 omp --no-extensions -e "$EXT" \
		-e "$ROOT/tools/live/probe-inventory.ts" --model "$MODEL" --approval-mode yolo \
		-p "$prompt" > "$dir/out.txt" 2> "$dir/err.txt"
	echo "$id $(( $(date +%s) - start )) $?" >> "$OUT/times.txt"
}
export -f run_one
export OUT EXT MODEL ROOT
export OUT="$(readlink -m "$out")" EXT="$ext" MODEL="$model" ROOT="$(pwd)"
SKILL_SCRIPT="$(find "${HOME}/.omp/agent/managed-skills" -maxdepth 4 -path '*/scripts/*' -type f \( -name '*.py' -o -name '*.sh' \) 2>/dev/null | head -1)"
export SKILL_SCRIPT
mkdir -p "$OUT"
: > "$OUT/times.txt"
printf '%s\n' "${ids[@]}" | xargs -P "$par" -I{} bash -c 'run_one {}'
sort "$OUT/times.txt"
