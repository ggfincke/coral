# scripts/swe-bench-live/grade.sh
# apply the hidden tests & a change, then run the issue's own test commands

cd /testbed || exit 90
# the commands hold literal ! marks, which an interactive shell can expand
set +H
git apply --reject --whitespace=nowarn /w/test.patch
echo $? > /out/test-patch.code
if [ -s /w/model.patch ]; then
  git apply --reject --whitespace=nowarn /w/model.patch
  echo $? > /out/model-patch.code
fi
# sourced in one shell, because later commands rely on earlier cd & export
. /w/rebuild.sh
. /w/test.sh
. /w/print.sh > /out/log.txt 2>&1
