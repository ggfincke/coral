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
sleep 1

/opt/coral/node /opt/coral/app/dist/cli/main.js exec \
  --model "$CORAL_PILOT_MODEL" --host http://127.0.0.1:11434 \
  --permission-profile workspace-write --output-format stream-json \
  --result-file /out/result.json --prompt-file /w/prompt.txt \
  > /out/events.ndjson 2> /out/stderr.txt
echo $? > /out/exit-code

cd /testbed && git add -A
git diff --cached --binary "$baseline" > /out/model.patch
