# Daemon memory surface

The three Vestigio agents, moved behind the daemon's job queue. The daemon owns
the store, the model calls and every write; the client owns the session identity,
the evidence it gathered and the ledger it carries.

`contract.ts` is the public wire schema — operation names, per-operation inputs
and validators — with **no runtime imports**, so a client can import it without
loading `@vestigio/core`, `@vestigio/model-client` or `@vestigio/source-obelisk`.
`index.ts` re-exports it together with `createMemoryHandler(storePath)`, the
factory `entry.ts` calls.

## Operation table

| operation | job kind | legacy pi equivalent | writes |
| --- | --- | --- | --- |
| `memory.search` | search | `memory_search` tool | no |
| `memory.read` | search | `memory_read` tool | no |
| `memory.resolve` | search | `memory_resolve` tool | no |
| `request.status` | search | `memory_request_status` tool | no |
| `hotspot.plan` | search | `input` hook, plan half | no |
| `detector.run` | detector | `agent_end` stale detector | no |
| `stale.publish` | maintenance (short lane) | `memory_mark_stale` submission and detector publication | yes |
| `resolve.persist` | maintenance | `memory_resolve` persistence half | yes |
| `nav.run` | maintenance | inline `publishRevision` | yes |
| `repair.memory` | maintenance | read-time repair (`read-repair.ts`) | yes |
| `repair.memories` | maintenance | `agent_end` background repair | yes |
| `request.write` | maintenance | `memory_request_write` tool | yes |
| `request.process` | maintenance | `agent_end` request processing | yes |
| `request.retract` | maintenance | `memory_request_retract` tool | yes |
| `hotspot.commit` | maintenance | `input` hook, commit half | yes |
| `session.input` | maintenance | `input` hook, plan + commit in one job | yes |
| `usage.search_hits` | maintenance | `recordSearchHits` after a search | yes |
| `usage.search_call` | maintenance | `recordSearchCall` after a search or resolve | yes |
| `usage.memory_read` | maintenance | `recordMemoryRead` and `recordSearchRead` after a read | yes |

`OP_KINDS` is the source of truth; `kindOfOp(op)` returns it and the handler
rejects a job whose `kind` cannot carry its operation.

## Reads, writes and deferred dependencies

A read or a detector never writes. Every write it would otherwise perform comes
back as a deferred dependency in the result:

```json
{ "op": "memory.search", "kind": "search",
  "result": { "...": "the search outcome" },
  "text": "memory_search(...) -> ...",
  "deferred": [{ "op": "usage.search_hits", "kind": "maintenance",
                 "status": "enqueued", "jobId": "…", "input": { "...": "..." } }],
  "notes": [] }
```

The handler receives `(job, signal, control?)`.

- With a control plane, `control.defer(kind, input)` submits a **durable child
  job** under the parent; the parent records its own result, yields its slot, and
  finishes after the children settle. A slow write therefore never widens the
  read or detector slot's concurrency, and never blocks the parent's answer.
- Without a control plane the dependency is still reported: a dependency raised
  from inside an already-serialized maintenance job runs **inline** (`status:
  "inline"`); one raised from a read or a detector stays **unscheduled**
  (`status: "pending"`, `jobId: null`) so a caller can enqueue it itself.

`inline` is a classification, not a convenience: only the maintenance slot is a
legal place to write, so a read and a detector never execute one in place.

The two follow-ups that must land in the same boundary are declared that way:
`memory.resolve` returns `pending_persistence` and a `resolve.persist`
dependency; `resolve.persist` returns a `nav.run` dependency for the revision it
saved. Both are maintenance jobs, so a maintenance parent yields to its own
children.

## Result envelope

`MemoryJobResult` is what the daemon stores as the job result:

```ts
{ op, kind, result, text, deferred, notes }
```

`result` is the operation's JSON payload (the same fields the pi tool put in
`details`), `text` is the legacy tool text where the operation maps to a tool,
and `deferred`/`notes` record what was scheduled and what degraded (missing
model, missing history adapter, rejected stale event).

## Runtime

`openMemoryRuntime(storePath, options)` opens the store and resolves the model
and history adapter from the environment:

| env | meaning |
| --- | --- |
| `VESTIGIO_STORE` | store path (else the daemon passes it) |
| `VESTIGIO_PROJECT_ID` | default project for operations that omit one |
| `VESTIGIO_MODEL_BASE_URL` / `VESTIGIO_MODEL_ID` / `VESTIGIO_MODEL_API_KEY` / `VESTIGIO_MODEL_THINKING` | model client |
| `VESTIGIO_OBELISK_HOME` / `VESTIGIO_OBELISK_CLI` | read-only history adapter (absent → no history) |

An unconfigured model degrades exactly like the extension: reads still answer,
writes that need a model report `missing`/`model_not_configured` instead of
writing a partial model result. Maintenance runs in two lanes with one slot each. The short lane runs bounded store operations, including stale publication. The other lane runs repair, request processing and other maintenance jobs. A job in that lane gets a 120-second wall-clock deadline from claim, including all its model calls. On expiry the daemon aborts the operation and records `timed_out` after it unwinds. A later repair pass can pick up pending evidence. It can also resume navigation for a repaired revision still waiting for publication.

## Compatibility notes

- `memory_mark_stale` resolves evidence against the active pi branch before submission. It sends one `stale.publish` event with `producer: "agent"` and returns the durable job ID. The daemon validates the target and source references and runs the same reason/excerpt guard for agent and detector events.
- `memory_mark_stale_status` reads `GET /v1/jobs/:id` directly and scopes the result to the current pi session. If a submission receipt was lost, it can use `GET /v1/jobs?source=…&sessionId=…&requestId=…` to recover the accepted job by its idempotency key. A job can succeed at evaluating an event and return a guard rejection in its result. Detailed stale publication results remain available until the result TTL (24 hours by default), even after the terminal notification is delivered.
- The legacy renderers (`renderSearch`, `renderResolve`, `renderRead`,
  `renderFreshness`, `unanchoredValues`) are ported into `render.ts` rather than
  imported from `pi-extension`, because the daemon must not depend on the
  extension package. A later change can lift them into `@vestigio/core` and have
  both call one copy.
- `session.input` is the whole `input` hook in one maintenance job, for clients
  that cannot hold an `InjectionLedger` between plan and commit. It returns
  `{ action, text, plan, commit }`.
