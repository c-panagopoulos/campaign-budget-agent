#!/usr/bin/env bash
# Stage and build code.zip (SUBMISSION.md). Run from the repository root:
#   bash code/scripts/stage-code-zip.sh <run_id>
# Contents: the committed code/ tree (git archive, so nothing untracked such as .env or node_modules slips in),
# plus the generated, untracked artefacts: the scored traces of <run_id>, the sample-eval runs, and the reports.
set -euo pipefail
run_id="${1:?usage: stage-code-zip.sh <run_id>}"
root="$(git rev-parse --show-toplevel)"
cd "$root"

test -d "code/traces/$run_id/cases" || { echo "no traces for $run_id"; exit 1; }
test -f code/evaluation/evaluation.md || { echo "missing code/evaluation/evaluation.md"; exit 1; }
test -f code/evaluation/usage_report.md || { echo "missing code/evaluation/usage_report.md"; exit 1; }
git diff --quiet HEAD -- code || { echo "code/ has uncommitted changes; commit first"; exit 1; }

rm -rf submission-stage
mkdir submission-stage
git archive HEAD:code | tar -x -C submission-stage
mkdir -p submission-stage/traces submission-stage/evaluation
cp -r "code/traces/$run_id" submission-stage/traces/
cp -r code/evaluation/runs submission-stage/evaluation/
[ -d code/evaluation/redteam ] && cp -r code/evaluation/redteam submission-stage/evaluation/
cp code/evaluation/evaluation.md code/evaluation/evaluation.json code/evaluation/usage_report.md submission-stage/evaluation/ 2>/dev/null || true

# Safety: nothing secret or bulky.
if find submission-stage \( -name '.env' -o -name 'node_modules' -o -name '*.pem' -o -name '*.key' \) | grep -q .; then
  echo "refusing: secret or dependency folder in stage"; exit 1
fi
if grep -rIlE 'sk-an[t]-[A-Za-z0-9]' submission-stage >/dev/null; then echo "refusing: something looks like an API key"; exit 1; fi

[ -f code.zip ] && mv code.zip "code.zip.bak-$(date +%s)"
(cd submission-stage && zip -qr ../code.zip .)
echo "code.zip: $(du -h code.zip | cut -f1), $(python3 -m zipfile -l code.zip | wc -l) entries"
