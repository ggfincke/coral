# scripts/swe-bench-live/scrub.sh
# drop every commit after the issue's base & commit the image's state as a baseline

cd /testbed || exit 90
# keep set -e inside a subshell so sourcing scrub.sh does not abort callers
(
  set -eo pipefail
  git checkout -q --detach
  git remote | xargs -r -n1 git remote remove
  git for-each-ref --format='delete %(refname)' | git update-ref --stdin
  rm -f .git/FETCH_HEAD .git/ORIG_HEAD .git/packed-refs.lock \
    .git/objects/pack/*.keep
  git reflog expire --expire=now --expire-unreachable=now --all
  git gc -q --prune=now
  git checkout -q -b main
  git add -A
  git -c user.name=pilot -c user.email=pilot@localhost \
    commit -q --no-verify --allow-empty -m 'baseline'
)
rc=$?
[ "$rc" -eq 0 ] || exit "$rc"
baseline=$(git rev-parse HEAD) || exit $?
