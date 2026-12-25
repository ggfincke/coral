# scripts/swe-bench-live/probe.sh
# check that an image can run the pilot & holds no trace of the real fix

ldconfig -p | grep -q 'libatomic\.so\.1' ||
  { cp /opt/coral/libatomic.so.1 /usr/lib/ && ldconfig; }
/opt/coral/node --version > /out/node.txt 2>&1
/opt/coral/bin/rg --version > /out/rg.txt 2>&1
git -C /testbed rev-parse HEAD > /out/head.txt
. /opt/coral/assets/scrub.sh > /out/scrub.txt 2>&1

# a commit that survives the scrub would show the agent the answer
while read -r sha; do
  GIT_NO_LAZY_FETCH=1 git cat-file -e "$sha" 2> /dev/null && echo "$sha"
done < /w/fix-commits.txt > /out/surviving-commits.txt

# lines of the fix or its tests that the base commit lacks, found anywhere else
git grep -ohF -f /w/fix-lines.txt HEAD~1 > /out/lines-in-base.txt 2> /dev/null
# one filesystem leaves out /proc & the pilot's own mounts
cd / && timeout 300 /opt/coral/bin/rg -uuu --no-messages --one-file-system \
  --no-heading --with-filename --null -oF -f /w/fix-lines.txt \
  -g '!testbed/.git' . > /out/lines-found.txt
[ $? -eq 124 ] && exit 91
exit 0
