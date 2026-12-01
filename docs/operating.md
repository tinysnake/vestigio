# Operating vestigio

## The daemon

The daemon owns job scheduling, model calls and delivery. The extension, the CLI and the MCP adapter are clients of it. The first memory tool call starts it, and no client needs to start it by hand. There is no idle timeout, so closing pi does not stop the daemon.

The daemon keeps its runtime state next to the store, in `<store>.daemon/`:

| File | Content |
| --- | --- |
| `endpoint.json` | Port, bearer token, protocol version and instance id. Written with mode 0600. |
| `lock.sqlite` | Single-instance lock. |
| `jobs.sqlite` | Job queue and delivery state. |
| `daemon.log` | Daemon stdout and stderr. |

A client call reads `endpoint.json` and asks `http://127.0.0.1:<port>/v1/health` with the bearer token and a 500 ms deadline. If no live daemon answers, the client spawns a detached `node --import @vestigio/daemon/hook @vestigio/daemon/entry <store>` and waits for `endpoint.json` to appear. The daemon serves loopback only, and it answers 403 to any request whose `Host` header is not its own address or that carries an `Origin` header.

Stop it with:

```sh
vestigio stop
```

The command reads `endpoint.json`, asks that daemon to stop, and prints `stopped=true` or `stopped=false`. Use it rather than removing `endpoint.json`: the file is the only handle to the running process. If a start never became ready, the error names the log: `Vestigio daemon did not become ready. See <store>.daemon/daemon.log`.

The daemon reads the config file when it starts, and the model settings it uses are fixed for its lifetime. Stop it before you change a setting it reads. A client that finds a daemon speaking another protocol version fails with `Incompatible vestigio daemon version. Stop the running daemon before upgrading.` Stop the daemon before an upgrade, then start it again.

## Jobs

The daemon owns the work. The CLI exposes compatibility commands for callers that need to drive that work directly:

| Command | Purpose |
| --- | --- |
| `vestigio submit --source <s> --session-id <id> --kind maintenance\|detector\|search` | Queue one job. `--input` or `--input-file` carries the payload. |
| `vestigio get --job <jobId>` | Read one job. |
| `vestigio list --session-ref <n>` | List a session's jobs. |
| `vestigio cancel --job <jobId>` | Cancel a job. |
| `vestigio receive --session-ref <n>` | Claim terminal results for this process. |
| `vestigio watch --session-ref <n>` | Follow a session until its jobs end. |
| `vestigio jobs run --limit <1..20>` | Run a batch of pending jobs in this process. |

`submit` returns once the daemon has accepted the job, and the job continues without that process. `receive` and `watch` bind to the calling process: a result counts as delivered only after stdout has accepted the whole payload, so a write that fails leaves the result pending for a retry.

`--once` stops the daemon that this invocation started, after its work is done. It never stops a daemon another invocation started.

## Configuration

`~/.vestigio/config.json` holds the store path, the model endpoint and the retrieval budget. See [configuration.md](configuration.md) for every key.

## Activity panel

`/vestigio-log on` shows a panel above the editor with what memory did in the session. `/vestigio-log off` hides it. `/vestigio-log clear` empties it.

The on/off state is written to `logging.activity` in the config file, so it outlives the session. Two cases stay session-only, and the notification says which one applied: an explicit `VESTIGIO_ACTIVITY` outranks the file, and a missing config file cannot be written.

The panel is not drawn in print mode or JSON mode, where there is no editor to sit above.

## Observability audit

`eval/observability/audit.mjs` answers what happened at runtime from two places, the store tables and the JSONL streams in `<store>.observability/`. It only reads, opens the store read-only, and degrades to zeros when a table, a file or a column is missing, so it is safe to run against a live store.

```sh
node eval/observability/audit.mjs [--store <path>] [--obs-dir <dir>] [--json]
  [--since <iso>] [--project <id>] [--limit <n>] [--agent <name>] [--capacity <n>]
```

| # | Item | Question | Source |
| --- | --- | --- | --- |
| 1 | Agent runs（agent 运行记录） | How many runs, how long, how many turns, which models | `agent-runs.jsonl` |
| 2 | Interface calls（接口调用） | Which routes the daemon served, what share succeeded, why it refused | `iface.jsonl` |
| 3 | Token spend（token 消耗，主 agent 与内部 agent 分开） | What the main agent and each internal agent spent | `agent-runs.jsonl`, `context/model/*.jsonl` |
| 4 | Duration（运行耗时） | Wall time per run and per internal invocation | `agent-runs.jsonl`, `context/model/*.jsonl` |
| 5 | Memory injection（memory 注入） | How often a memory reached a turn, and over which denominator | `turn_events`, `injection_receipts`, `project_activity`, `usage_events` |
| 6 | Memory and pool（记忆与临时池） | Head revisions by state, the temporary ones, per-project occupancy | `memory_heads`, `memories`, `hotspot_memberships` |

Item 5 prints two probabilities. The turn-scoped one is `delivered / (turns - host_command)` for the rows the filters selected. The legacy one is `receipt_inputs / activity_seq` over the whole store, and it reads lower because the activity counter counts every input, including the ones deduped or unmatched. `--project` narrows the seq to the project.

Item 6 counts the latest head revision of every memory by state, how many of them are temporary (`medium_ready`), and each project's occupancy as `members / capacity`, where the capacity is the one the store recorded or, when it recorded none, the value from `--capacity` (default 32).

`--since` reaches `agent-runs.jsonl`, `iface.jsonl`, `context/model/*.jsonl`, `turn_events` and `usage_events`. `injection_receipts` has no project column and `project_activity` has no time column, and item 6 is a snapshot. The report names every place a filter cannot reach in its notes block, so read those before comparing two filtered runs.

Item 3's internal-agent rows need the model log on, which is `VESTIGIO_MODEL_LOG=1` or `"model_log": true` under `logging` in the config file; without it that half reports no data, and the header lists every debug switch it checked. Item 2's per-request lines need `"iface_log": true` the same way; the per-lifetime snapshot is written either way. Both switches are read when a process starts, so restart pi and the daemon after changing them. The main-agent total counts a run whose assistant message carried no `usage` under `incomplete_runs` instead of as zeros, so treat it as a lower bound.

Each stream rotates at 32 MiB per segment and 128 MiB per kind. The audit reads every `<kind>.jsonl` and `<kind>.N.jsonl` in the directory, so a segment already rotated away is simply absent from the totals.

### Search traffic: did recall pay off?

```sh
vestigio stats [--db <path>] [--project <abs path> | --global] [--days <n>] [--json]
```

Every `memory_search` and `memory_resolve` writes one `search_events` row, including the calls that found nothing; a `memory_read` credits a card back to a recent call that showed it (same session, within 15 minutes, one credit per card). The report divides those rows: `non-empty` is calls with at least one card over all calls, `read_rate` is credited reads over cards, and `model_calls` is the LLM spend the searches caused. Item 5 above answers "how often a memory was injected"; this answers "how often a search was worth running", which needs the zero-card calls in the denominator. A window with no calls prints `n/a` rather than 0% so "nothing ran" cannot read as "everything missed".

Only the pi extension's tools write rows: a `vestigio search` run from a shell, and searches made before migration 0008, are absent. Defaults are the current directory's project and the last 30 days, and the first line of the report always names both.

A usage error exits 1. Missing data is a zero report, not a failure.

## Upgrade

```sh
pnpm install
vestigio stop
node scripts/deploy.mjs
```

Stop the daemon first, or the next client call fails on the protocol version.

## Running from a checkout

This machine runs the CLI and the daemon straight from the checkout:
`~/.local/bin/vestigio` links to `packages/cli/bin/vestigio`, and the daemon is
`packages/daemon/src/entry.ts` loading TypeScript from the same tree. A running
daemon keeps the code it started with, so a merge never reaches it on its own.

`.git/hooks/post-merge` and `.git/hooks/post-checkout` (local, untracked) call
`scripts/restart-local-vestigio.mjs` whenever `main` moves in this checkout. It
stops the daemon, starts it again from HEAD, and records the outcome in
`<store>.daemon/checkout.json` and `<store>.daemon/restart.log`. A second run on
the same commit does nothing, and a failed restart never fails the git operation.

```sh
node --import ./packages/cli/hook.mjs scripts/restart-local-vestigio.mjs            # restart now
node --import ./packages/cli/hook.mjs scripts/restart-local-vestigio.mjs --dry-run  # say what it would do
```

## Uninstall

1. Remove the extension from pi. `deploy.mjs` installs it with `pi install packages/pi-extension` and records it in `~/.pi/agent/settings.json`. Remove it there, or with pi's own uninstall command.
2. Remove the `vestigio` command from the bin directory `deploy.mjs` linked it into, `/usr/local/bin` or `~/.local/bin`.
3. Remove the data. The store is at the `store` path in the config file, default `~/.vestigio/store.sqlite`, and its runtime state is in `<store>.daemon/`. The config file itself is `~/.vestigio/config.json`.

Step 3 deletes memory you have accumulated. There is no export command, so copy the SQLite file if you want to keep it.
