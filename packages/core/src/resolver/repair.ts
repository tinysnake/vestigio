/**
 * Same-memory stale repair (retrieval side of the stale lifecycle).
 *
 * When a resolver walk lands on a memory whose summary has not absorbed later
 * evidence, the honest action is not to write a *second* memory about the same
 * topic — that would leave the stale head stale forever and duplicate the
 * topic. This module rewrites the *same* memory: one bounded model call folds
 * the pending stale events into a new head revision, and only the events the
 * body actually cites are acknowledged, in the same transaction that saves the
 * revision.
 *
 * The failure contract is deliberate: any failure (model error, malformed or
 * undersized body, race on the head, unknown event id) returns a status and
 * writes nothing. The old body and every pending event survive unchanged, so
 * the delivered memory stays readable.
 */

import {
  MEDIUM_BODY_MAX,
  MEDIUM_BODY_TARGET_MAX,
  MEDIUM_BODY_TARGET_MIN,
  nonWhitespaceCodePointCount,
  parseMemory,
  parseTimestamp,
  serializeSourceRef,
  type Memory,
  type MemoryId,
  type MemoryUri,
  type Revision,
  type SourceRef,
  type StaleEventSummary,
} from "../contracts/index.js";
import { MAX_FRESHNESS_PENDING, type MemoryStore } from "../storage/store.js";
import { extractMediumSummary } from "../extraction/medium.js";
import type { MediumCall, MediumEvidence, MediumExtraction } from "../extraction/types.js";
import type { ModelPort } from "./types.js";

/**
 * Output ceiling for the repair call; the body is at most 1000 code points.
 * The prompt and the JSON envelope with real citations need room beyond the
 * body itself: 2048 truncated real replies mid-JSON, which read as `invalid`.
 */
export const REPAIR_MAX_OUTPUT_TOKENS = 4096;
/** Correction retries after the first attempt, each naming the measured miss. */
export const REPAIR_MAX_CORRECTIONS = 2;

export const REPAIR_MAX_SOURCES = 32;

export type RepairStatus =
  | "repaired"
  | "not_applicable"
  /** The model answered without citing any pending event; nothing is written. */
  | "not_incorporated"
  /** The evidence could not honestly fill a medium body; nothing is written. */
  | "insufficient_evidence"
  /** The model body failed validation (foreign/absent citation, action claim). */
  | "invalid"
  /** The model call itself failed or was cancelled. */
  | "failed"
  | "cancelled"
  /** The head moved or an event was acknowledged while we worked; nothing is written. */
  | "conflict";

export type RepairOutcome = {
  status: RepairStatus;
  reason: string | null;
  /** Pending snapshot ids the new body actually cited (subset of the snapshot). */
  incorporated_event_ids: MemoryId[];
  /** The new head revision, present only for `repaired`. */
  memory: Memory | null;
  /** The last model call, kept for the delivery ledger. */
  call: MediumCall | null;
  /** Every model call this repair made, in order; two when a retry ran. */
  calls: MediumCall[];
};

export type RepairTarget = {
  uri: MemoryUri;
  revision: Revision;
};

export type RepairInput = {
  store: Pick<
    MemoryStore,
    "readMemory" | "readFreshness" | "listPendingStaleEvents" | "updateSummary"
  >;
  /**
   * The delivered memory this repair rewrites. Only the URI and the delivered
   * revision are read, so a resolver card and a bare read target both fit.
   */
  card: RepairTarget;
  pending: readonly StaleEventSummary[];
  answer: string;
  /** Bounded history excerpt text, keyed by its anchor message id. */
  excerpts: readonly { id: string; provider: string; source_instance: string; session_id: string; timestamp: string; text: string; source: SourceRef }[];
  /** Head revision the snapshot belongs to; a moved head aborts the write. */
  expected_revision: number;
  model: ModelPort;
  model_id: string | undefined;
  signal: AbortSignal;
  at: string;
  project: string | null;
};

function sourceDefault(source: SourceRef | undefined): Pick<SourceRef, "provider" | "source_instance" | "session_id" | "timestamp"> {
  return {
    provider: source?.provider ?? "unknown",
    source_instance: source?.source_instance ?? "unknown",
    session_id: source?.session_id ?? "",
    timestamp: source?.timestamp ?? "",
  };
}

/**
 * One bounded attempt to fold `input.pending` into the same memory.
 *
 * Deterministic target: the caller passes the memory it judged stale, so there
 * is no second candidate search here. Bounded model calls: one, plus one
 * correction retry when the first answer was malformed or unreadable.
 */
export async function repairStaleMemory(input: RepairInput): Promise<RepairOutcome> {
  const pending = input.pending.slice(0, MAX_FRESHNESS_PENDING);
  const calls: MediumCall[] = [];
  const finish = (
    status: RepairStatus,
    reason: string | null,
    incorporated_event_ids: MemoryId[],
    memory: Memory | null,
  ): RepairOutcome => ({
    status,
    reason,
    incorporated_event_ids,
    memory,
    call: calls.at(-1) ?? null,
    calls: [...calls],
  });
  if (pending.length === 0) {
    return finish("not_applicable", null, [], null);
  }

  const uri = input.card.uri;
  const delivered = input.store.readMemory(uri, input.card.revision);
  if (delivered === null) {
    return finish("conflict", "delivered_revision_missing", [], null);
  }
  if (delivered.revision !== input.card.revision) {
    return finish("conflict", "delivered_revision_moved", [], null);
  }

  const pendingIds = new Set(pending.map((event) => event.event_id));
  const evidence: MediumEvidence[] = [
    {
      id: delivered.memory_id,
      kind: "memory",
      ...sourceDefault(delivered.medium.sources[0]),
      text: delivered.medium.body,
    },
    ...pending.map((event): MediumEvidence => {
      const anchor = sourceDefault(event.sources[0]);
      const label = event.reason.length > 0 ? event.reason : "later activity not absorbed";
      return {
        id: event.event_id,
        kind: "history",
        provider: anchor.provider,
        source_instance: anchor.source_instance,
        session_id: anchor.session_id,
        timestamp: anchor.timestamp,
        text: `[pending stale evidence -> must be folded into the summary] ${label} :: ${event.excerpt}`,
      };
    }),
    ...input.excerpts.map(
      (excerpt): MediumEvidence => ({
        id: excerpt.id,
        kind: "history",
        provider: excerpt.provider,
        source_instance: excerpt.source_instance,
        session_id: excerpt.session_id,
        timestamp: excerpt.timestamp,
        text: excerpt.text,
      }),
    ),
  ];
  const allowedIds = [delivered.memory_id, ...pendingIds, ...input.excerpts.map((excerpt) => excerpt.id)];

  const ask = async (correction: string | null): Promise<MediumExtraction> => {
    const extraction = await extractMediumSummary({
      model: input.model,
      model_id: input.model_id,
      evidence: { question: input.answer, project: input.project, evidence },
      allowed_ids: allowedIds,
      max_output_tokens: REPAIR_MAX_OUTPUT_TOKENS,
      signal: input.signal,
      ...(correction === null ? { guidance: repairGuidance(pending.length) } : { correction }),
    });
    calls.push(extraction.call);
    return extraction;
  };

  let extraction = await ask(null);
  // A body one line over the ceiling is a formatting miss, not a verdict: two
  // corrections with the measured count fix it. The caller's deadline bounds
  // the total, so a slow endpoint still cannot stall the read forever.
  for (let attempt = 0; attempt < REPAIR_MAX_CORRECTIONS; attempt += 1) {
    if (input.signal.aborted) break;
    const over = overrun(extraction);
    if (!retryableExtraction(extraction) && over === null) break;
    extraction = await ask(correctionMessage(pending, extraction, over));
  }

  if (input.signal.aborted || extraction.status === "cancelled") {
    return finish("cancelled", extraction.reason, [], null);
  }
  if (extraction.status === "failed") {
    return finish("failed", extraction.reason, [], null);
  }
  if (extraction.status === "insufficient_evidence") {
    return finish("insufficient_evidence", extraction.reason, [], null);
  }
  if (extraction.status !== "ok" || extraction.body === null || extraction.body_char_count === null) {
    return finish("invalid", extraction.reason, [], null);
  }

  const incorporated = [...new Set(extraction.cited_ids.filter((id) => pendingIds.has(id)))];
  if (incorporated.length === 0) {
    return finish("not_incorporated", extraction.reason, [], null);
  }

  const at = parseTimestamp(input.at, "$.at");
  const acknowledged = new Set(incorporated);
  const sources = dedupeSources([
    ...delivered.medium.sources,
    ...pending.flatMap((event) => (acknowledged.has(event.event_id) ? event.sources : [])),
    ...input.excerpts.map((excerpt) => excerpt.source),
  ]).slice(0, REPAIR_MAX_SOURCES);

  const next: Memory = parseMemory({
    memory_id: delivered.memory_id,
    uri: delivered.uri,
    scope: delivered.scope,
    title: delivered.title,
    keywords: delivered.keywords,
    revision: input.expected_revision + 1,
    state: "medium_ready",
    medium: {
      body: extraction.body,
      body_char_count: nonWhitespaceCodePointCount(extraction.body),
      sources,
    },
    nav: null,
    hit_count: delivered.hit_count,
    access_count: delivered.access_count,
    last_access_at: delivered.last_access_at,
    created_at: delivered.created_at,
    updated_at: at,
  });

  try {
    const outcome = input.store.updateSummary({
      memory: next,
      expected_revision: input.expected_revision,
      acknowledge_event_ids: incorporated,
      at,
    });
    if (!outcome.saved || outcome.memory === undefined) {
      return finish("conflict", "head_moved_during_repair", [], null);
    }
    return finish("repaired", null, incorporated, outcome.memory);
  } catch (error) {
    // A raced head or an event acknowledged by someone else aborts the whole
    // transaction; the old revision and pending events are untouched.
    return finish("conflict", error instanceof Error ? error.message : String(error), [], null);
  }
}

/**
 * One more ask is worth it for a body the reader rejected, an answer the backend
 * could not parse, or a gateway 5xx; a cancellation is not, and neither is an
 * evidence verdict (`not_incorporated`, `insufficient_evidence`). The decision
 * reads the structured `failure`, never the diagnostic text in `reason`.
 */
function retryableExtraction(extraction: MediumExtraction): boolean {
  // `invalid` is the reader's verdict: a malformed reply or a body it rejected.
  if (extraction.status === "invalid") return true;
  const failure = extraction.failure;
  if (failure === null || failure.kind !== "model") return false;
  if (failure.status === "invalid_response") return true;
  // A gateway 5xx is worth one more ask: nothing was written, and the live
  // runs showed the same call failing on 502 and succeeding on the next turn.
  return failure.http_status !== null && failure.http_status >= 500 && failure.http_status < 600;
}

/**
 * How far a usable body sits over the ceiling, or null when it is inside it.
 * An overrun buys a rewrite, not a rejection: a body up to
 * `MEDIUM_BODY_ACCEPT_MAX` is stored once the corrections run out.
 */
function overrun(extraction: MediumExtraction): number | null {
  if (extraction.status !== "ok" || extraction.body === null) return null;
  const measured = nonWhitespaceCodePointCount(extraction.body);
  return measured > MEDIUM_BODY_MAX ? measured : null;
}

/** The measured body length the validator reported, when it reported one. */
function measuredBodyCount(extraction: MediumExtraction): number | null {
  const failure = extraction.failure;
  if (failure === null || failure.kind !== "body") return null;
  const body = failure.failure;
  return body.kind === "too_short" || body.kind === "too_long" ? body.measured : null;
}

function correctionMessage(
  pending: readonly StaleEventSummary[],
  extraction: MediumExtraction,
  over: number | null,
): string {
  const ids = pending.map((event) => event.event_id).join(", ");
  const measured = over ?? measuredBodyCount(extraction);
  const band = `${MEDIUM_BODY_TARGET_MIN}-${MEDIUM_BODY_TARGET_MAX} non-whitespace Unicode code points of plain prose`;
  const size = measured === null
    ? `The body must be ${band}.`
    : `Your body was ${measured} non-whitespace Unicode code points${measured > MEDIUM_BODY_MAX ? `, over the ${MEDIUM_BODY_MAX} ceiling` : ""}. Rewrite it to ${band}: keep every fact and citation, drop padding and repeated phrasing.`;
  return [
    `Your previous reply was not usable: ${extraction.reason ?? "unreadable"}.`,
    `Reply with exactly one JSON object {"body": "..."} and nothing else.`,
    size,
    `It must cite at least one of these pending event ids with [source:<id>]: ${ids}. No other id may appear.`,
  ].join("\n");
}

// Four pending events pushed the first attempt to 1389 code points, far over the
// band, and two corrections only walked it part of the way down. The guidance
// below is what makes the first attempt land near the band, and the judges then
// failed bodies that narrated the repair ("结合此前摘要", "旧摘要的缺口") and
// bodies that dropped a path the changes never touched.
function repairGuidance(pendingCount: number): string {
  return [
    `This rewrite folds ${pendingCount} pending change(s) into an existing summary.`,
    "Write the resulting state only, as if nothing had ever been pending: never mention a previous summary, a gap, a correction, a confirmation or a pending event.",
    "This replaces the general instruction to describe the discussion: do not say what was discussed or what was tried, and do not call a settled value uncertain.",
    "Cite [source:<id>] for each pending event you fold in, and state the resulting values once, in the conclusion, without enumerating the changes.",
    "A superseded value may appear only where it is explicitly marked as replaced; never open with the old one.",
    "When the pending changes move the same fact more than once and the evidence orders them, only the last effective change is current: state that value and mark the earlier moves as replaced.",
    "When two pending events claim different current values for the same setting and the evidence does not order them, state both with their sources and say the value is unresolved; never choose one and never invent a resolution.",
    "Keep every fact, path and procedure the summary already states and the changes do not replace.",
    "Never extend a rule further than the summary states it: a drill required after window or ratio changes does not become a drill after every change.",
    "Never name a revision, an id, or the evidence set.",
    "Do not hedge or raise an open question about a value the evidence settles.",
    `Aim for ${MEDIUM_BODY_TARGET_MIN}-${MEDIUM_BODY_TARGET_MAX} non-whitespace code points.`,
  ].join(" ");
}

function dedupeSources(sources: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const source of sources) {
    const key = serializeSourceRef(source);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(source);
  }
  return out;
}
