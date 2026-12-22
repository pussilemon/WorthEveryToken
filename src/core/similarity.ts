/**
 * Tells whether two audit findings describe the same problem. The same defect comes back in
 * different words ("Validate CIDR prefix ranges in GEO_ALLOW_IPS" / "Validate CIDR prefix bounds in
 * GEO_ALLOW_IPS"), so titles alone are not enough. Runs locally: no tokens are spent.
 */
export interface Finding {
  title: string;
  /** Everything else that was said about it (description, rationale, proposal) */
  text?: string;
  files: string[];
}

export interface FindingMatch<T> {
  item: T;
  /** 0 (unrelated) to 1 (same title) */
  score: number;
}

const STOP_WORDS = new Set(
  "a an and or the to of in on for with from by as at is are be so that this it its into not no when via before after against across add fix make use can cannot bug issue".split(" ")
);

/** Without a file in common, or without files at all, only a very close wording may count */
const NO_FILES_FACTOR = 0.6;

function stem(word: string): string {
  return word.replace(/(?:ing|ed|es|s)$/, (suffix) => (word.length - suffix.length >= 4 ? "" : suffix));
}

function wordsOf(text: string): Set<string> {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu);
  return new Set((words ?? []).filter((w) => w.length > 1 && !STOP_WORDS.has(w)).map(stem));
}

export function normalizeTitle(title: string): string {
  return (title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ") || title.trim().toLowerCase();
}

interface IndexedFinding {
  title: string;
  titleWords: Set<string>;
  allWords: Set<string>;
  files: Set<string>;
}

function indexFinding(finding: Finding): IndexedFinding {
  return {
    title: normalizeTitle(finding.title),
    titleWords: wordsOf(finding.title),
    allWords: wordsOf(`${finding.title} ${finding.text ?? ""}`),
    files: new Set(finding.files)
  };
}

/**
 * A set of findings to compare new ones with. Words are weighted by rarity (IDF): two findings that
 * share `GEO_ALLOW_IPS` are closer than two that share "validate".
 */
export class FindingIndex<T extends Finding> {
  private readonly entries: Array<{ item: T; doc: IndexedFinding }>;
  private readonly titleCounts = new Map<string, number>();
  private readonly wordCounts = new Map<string, number>();

  constructor(items: T[]) {
    this.entries = items.map((item) => ({ item, doc: indexFinding(item) }));
    for (const { doc } of this.entries) {
      for (const w of doc.titleWords) this.titleCounts.set(w, (this.titleCounts.get(w) ?? 0) + 1);
      for (const w of doc.allWords) this.wordCounts.set(w, (this.wordCounts.get(w) ?? 0) + 1);
    }
  }

  /** Every related finding, the closest first. */
  public matches(finding: Finding): Array<FindingMatch<T>> {
    const query = indexFinding(finding);
    return this.entries
      .map(({ item, doc }) => ({ item, score: this.score(query, doc) }))
      .filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score);
  }

  private score(a: IndexedFinding, b: IndexedFinding): number {
    if (a.title === b.title) return 1;
    const wording = (this.overlap(a.titleWords, b.titleWords, this.titleCounts) + this.overlap(a.allWords, b.allWords, this.wordCounts)) / 2;
    if (a.files.size === 0 || b.files.size === 0) return wording * NO_FILES_FACTOR;
    // Both name their files and none is shared: similar words about different places
    return [...a.files].some((f) => b.files.has(f)) ? wording : 0;
  }

  /** Weighted Dice coefficient of two word sets. */
  private overlap(a: Set<string>, b: Set<string>, counts: Map<string, number>): number {
    const weight = (word: string): number => Math.log(1 + (this.entries.length + 1) / ((counts.get(word) ?? 0) + 1));
    let total = 0;
    let shared = 0;
    for (const w of a) {
      const value = weight(w);
      total += value;
      if (b.has(w)) shared += value * 2;
    }
    for (const w of b) total += weight(w);
    return total === 0 ? 0 : shared / total;
  }
}
