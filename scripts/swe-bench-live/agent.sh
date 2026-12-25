# scripts/swe-bench-live/agent.sh
# run Coral on one issue inside its image & save the change as a patch

. /opt/coral/assets/scrub.sh

# recent Node needs libatomic, which slim images leave out
if ! ldconfig -p | grep -q 'libatomic\.so\.1'; then
  cp /opt/coral/libatomic.so.1 /usr/lib/ && ldconfig
fi
cp /w/coral.json "$HOME/.coral.json"
export CORAL_HOME=/tmp/coral-home
# last, so a repo's own ripgrep still wins
export PATH="$PATH:/opt/coral/bin"

/opt/coral/node /opt/coral/assets/relay.mjs 127.0.0.1:11434 \
  /run/ollama/ollama.sock > /out/relay.txt 2>&1 &
relay=$!
answers="fetch('http://127.0.0.1:11434/api/tags',
  { signal: AbortSignal.timeout(5000) })
  .then((reply) => process.exit(reply.ok ? 0 : 1), () => process.exit(1))"
ready=
for _ in {1..60}; do
  kill -0 "$relay" 2> /dev/null || break
  /opt/coral/node -e "$answers" && ready=1 && break
  sleep 0.5
done
# w/o a result file the run counts as broken, not as a miss by the model
[ -n "$ready" ] || { echo 'Ollama does not answer' >> /out/relay.txt; exit 1; }

/opt/coral/node /opt/coral/app/dist/cli/main.js exec \
  --model "$CORAL_PILOT_MODEL" --host http://127.0.0.1:11434 \
  --permission-profile workspace-write --output-format stream-json \
  --result-file /out/result.json --prompt-file /w/prompt.txt \
  > /out/events.ndjson 2> /out/stderr.txt
echo $? > /out/exit-code

cd /testbed && git add -A
# pin diff format so repo config cannot hide test-file edits from grading
git -c diff.noprefix=false -c diff.mnemonicPrefix=false \
  -c core.quotepath=false -c color.diff=never \
  diff --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ \
  --cached --binary "$baseline" > /out/model.patch
