/**
 * Transcripts record the memory tools they called, so a search over history
 * finds earlier searches: `memory_search("…") -> not_found`. Those lines are
 * the tool's own bookkeeping, never an answer to a later question, and every
 * recorded search adds one more of them. They are dropped from results.
 */
const SEARCH_TRANSCRIPT =
  /memory_(?:search|recall|resolve|read|request_write)\s*\(\s*"[^"]*"\s*\)\s*->/u;

/** True when `text` is (or quotes) a memory tool's own call and result line. */
export function isToolTranscript(text: string): boolean {
  return SEARCH_TRANSCRIPT.test(text);
}
