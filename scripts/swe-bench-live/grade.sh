# scripts/swe-bench-live/grade.sh
# apply the hidden tests & a change, then run the issue's own test commands

cd /testbed || exit 90
# the commands hold literal ! marks, which an interactive shell can expand
set +H
git apply --reject --whitespace=nowarn /w/test.patch
rc=$?
echo "$rc" > /out/test-patch.code
[ "$rc" -eq 0 ] || exit "$rc"
if [ -s /w/model.patch ]; then
  git apply --reject --whitespace=nowarn /w/model.patch
  rc=$?
  echo "$rc" > /out/model-patch.code
  [ "$rc" -eq 0 ] || exit "$rc"
fi
# sourced in one shell, because later commands rely on earlier cd & export. the
# trap keeps a failed install visible when a later step still succeeds
rebuild_code=0
trap 'rebuild_code=$?' ERR
. /w/rebuild.sh
trap - ERR
echo "$rebuild_code" > /out/rebuild.code
. /w/test.sh
. /w/print.sh > /out/log.txt 2>&1
