#!/usr/bin/env bash
# Runs Gradle for CI and, when the build fails, repeats the cause as error annotations:
# the full log of a run can only be read when signed in, annotations can be read by anyone.
#   bash scripts/ci-gradle.sh assembleRelease
set -u +e
cd "$(dirname "$0")/../android"
chmod +x gradlew
tmp="${RUNNER_TEMP:-/tmp}"
mkdir -p "$tmp"
log="$tmp/gradle-output.log"
./gradlew "$@" --no-daemon --stacktrace --console=plain 2>&1 | tee "$log"
status=${PIPESTATUS[0]}

# Prints a file as one annotation: lines joined, long lines and the whole cut to what the runner accepts.
annotate() {
  tr -d '\r' < "$1" | cut -c1-"$2" | head -c 3500 | sed -e 's/%/%25/g' \
    | awk 'BEGIN{ORS=""} NR>1{print "%0A"} {print}' | sed -e 's/^/::error::/'
  echo
}

if [ "$status" -ne 0 ]; then
  # What Gradle says, then what lint wrote to its report, then how the log ends.
  {
    grep -E '^(Execution failed for task|\* What went wrong:|> Task .* FAILED|FAILURE:|ERROR:|error:)' "$log" | head -n 10
    awk '/What went wrong:/{on=1; next} /^\* (Try|Get help|Exception is)|^BUILD FAILED|^FAILURE:/{on=0} on' "$log" | head -n 30
    python3 ../scripts/ci-lint-errors.py app/build/reports
  } > "${log%.log}-cause.txt"
  tail -n 30 "$log" > "${log%.log}-tail.txt"
  if [ ! -s "${log%.log}-cause.txt" ]; then
    echo "Gradle exited with status $status and printed nothing the cause patterns know." > "${log%.log}-cause.txt"
  fi
  annotate "${log%.log}-cause.txt" 300
  annotate "${log%.log}-tail.txt" 160
fi
exit "$status"
