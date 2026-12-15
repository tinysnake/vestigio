# Memory request evaluation

The real pi agent decides whether to save a memory, mark delivered information
stale, or take no memory action. The default `requests` suite checks the request
lifecycle. The `autosave` suite reuses the 34 operator-labeled scenarios in
`offers.jsonl`.

Each case runs one new turn against the real gateway with only Vestigio memory
tools enabled. Cases can seed earlier messages and memories. The runner uses
isolated stores, sessions, and Obelisk homes under the system temp directory.
It checks that the operator's Obelisk index stays untouched. Authentication is
copied into the isolated agent home and removed after the run unless `--keep`
is passed. Both suites run on demand and consume real tokens.

## Run

```sh
cd eval/requests
node --import ../pi/hook.mjs ./run.mjs --dry-run
node --import ../pi/hook.mjs ./run.mjs
node --import ../pi/hook.mjs ./run.mjs --only overlap-explicit-save
node --import ../pi/hook.mjs ./run.mjs --suite autosave --repeat 2
```

The defaults are Magpie and `auto/deepseek-v4.1-flash` at `low` for pi and the
extension. Use `--provider`, `--agent-model`, `--extension-model`, and
`--thinking` to override them. `--agent-thinking` overrides only pi's thinking
level. `PI_BIN` selects the pi binary.

## Scoring

The autosave suite interprets the original `expected.offer` labels as `true`
for a wanted save, `false` for no request, and `"optional"` when either is
acceptable. A wanted save must produce one request and one saved or merged
memory with a URI. A queued optional save must also finish. The stale-port
scenario checks that the agent records the correction to the old memory.
Lifecycle cases also cover explicit requests, a seeded topic merge, temporary
settings, missing evidence, and a user instruction to skip saving.

A save requires a notice in the assistant's reply. A pending request can be
reported as submitted and saving in the background. The agent can say it was
saved after a status result confirms the saved or merged URI. The scorer also
checks for permission questions and UI confirmation prompts. Each repetition
writes `runs/<case>-r<n>/record.json` with the reply, detected notice, tool
results, final store snapshot, and checks. Review the original reply when
wording makes the text matcher ambiguous.
