/**
 * Query-side term analysis for the history index.
 *
 * The index tokenises with SQLite's `unicode61`, which turns every run of Han
 * characters into one token, and FTS5 joins bare terms with an implicit AND. A
 * question therefore matches nothing unless one message contains every one of
 * its words, including the interrogatives and fillers that carry no subject:
 * measured over the operator's own missed searches, `vestigio 统计 收益` had 16
 * hits while `vestigio 使用 统计 收益` had none.
 *
 * So the terms are chosen here instead of being handed over verbatim. What is
 * kept is the subject matter; what is dropped is the grammar around it, and the
 * remaining terms are OR-ed so that a message matching two of them still
 * competes. Ranking stays with FTS5's bm25, which already weights a rare term
 * above a common one.
 *
 * This is query analysis, not tokenisation: nothing here changes how the index
 * splits text, and a term the index never stored as a token is still out of
 * reach.
 */

/** Words that carry the shape of a question and never its subject. */
const STOPWORDS = new Set([
  // Chinese interrogatives and connectives.
  "为何",
  "为什么",
  "不是",
  "如何",
  "怎么",
  "怎样",
  "什么",
  "哪些",
  "哪个",
  "多少",
  "是否",
  "能否",
  "可以",
  "需要",
  "目前",
  "现在",
  "一下",
  "我们",
  "你们",
  "他们",
  "这个",
  "那个",
  "这些",
  "那些",
  "的话",
  "所以",
  "但是",
  "因为",
  "如果",
  "然后",
  "已经",
  "还是",
  "就是",
  "一起",
  "进行",
  "使用",
  "剩余",
  "待解决",
  "相关",
  "东西",
  "问题",
  "时候",
  "最近",
  "一段时间",
  // English function words, so an English question is treated the same way.
  "the",
  "a",
  "an",
  "and",
  "or",
  "of",
  "to",
  "in",
  "is",
  "are",
  "was",
  "were",
  "what",
  "which",
  "how",
  "why",
  "when",
  "where",
  "who",
  "do",
  "does",
  "did",
  "should",
  "could",
  "would",
  "can",
  "we",
  "you",
  "they",
  "it",
  "this",
  "that",
]);

/** Longest words first, so a compound of stopwords is stripped in one pass. */
const STOPWORDS_LONGEST_FIRST = [...STOPWORDS].sort((a, b) => b.length - a.length);

/**
 * True when a term carries no subject of its own.
 *
 * The index does not segment Chinese, so two grammar words routinely arrive as
 * one token — `为何不是` is `为何` plus `不是`. A term is grammar when nothing
 * but stopwords remain after they are stripped out.
 */
function isGrammar(term: string): boolean {
  const lowered = term.toLowerCase();
  if (STOPWORDS.has(lowered)) return true;
  let rest = lowered;
  for (const word of STOPWORDS_LONGEST_FIRST) {
    if (word.length < 2) continue;
    rest = rest.split(word).join("");
  }
  return rest.length === 0;
}

/** A term at least this long becomes a prefix match; shorter ones stay exact. */
const PREFIX_MIN_CODEPOINTS = 2;

/** Splits on anything that is not a letter, digit or underscore. */
const TERM_SEPARATOR = /[^\p{L}\p{N}_]+/u;

export type QueryTerms = {
  /** The text to send instead of the caller's, or `null` when it is kept as-is. */
  readonly text: string | null;
  /** The terms that were kept, lower-cased, in the order they appeared. */
  readonly terms: readonly string[];
  /** The terms that were dropped as grammar, for the caller to log if it wants. */
  readonly dropped: readonly string[];
};

/**
 * The content terms of `text`, longest first so a caller that wants one word
 * gets the most specific one.
 */
export function contentTerms(text: string): string[] {
  const kept: string[] = [];
  for (const raw of text.split(TERM_SEPARATOR)) {
    if (raw.length === 0) continue;
    if (isGrammar(raw)) continue;
    if (/^[0-9]+$/.test(raw) && raw.length < 2) continue;
    if (kept.some((seen) => seen.toLowerCase() === raw.toLowerCase())) continue;
    kept.push(raw);
  }
  return kept;
}

function withPrefix(term: string): string {
  return [...term].length >= PREFIX_MIN_CODEPOINTS ? `${term}*` : term;
}

/**
 * Rewrites a question into an OR of its content terms.
 *
 * Returns `text: null` when rewriting would not help — no content term survived
 * (the whole text was grammar), or only one did, in which case the caller's own
 * text is already that term and a rewrite would only change its quoting.
 */
export function orQuery(text: string): QueryTerms {
  const all = text.split(TERM_SEPARATOR).filter((term) => term.length > 0);
  const terms = contentTerms(text);
  const dropped = all.filter((term) => !terms.includes(term));
  if (terms.length < 2) return { text: null, terms, dropped };
  return { text: terms.map(withPrefix).join(" OR "), terms, dropped };
}

/**
 * The one content term that best stands in for `text`, or `null` when there is
 * nothing to fall back to. The longest term is picked because it is the most
 * specific one the question offered.
 */
export function subjectTerm(text: string): string | null {
  const terms = contentTerms(text);
  if (terms.length === 0) return null;
  return terms.reduce((longest, term) => (term.length > longest.length ? term : longest));
}
