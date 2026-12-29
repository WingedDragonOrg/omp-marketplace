import type { SearchOctoCandidatesOptions } from "./octo-search-backend.ts";

export const PAGE_SIZE = 50;
const MAX_PAGES_PER_TERM = 100;

export interface SearchPage {
  readonly items: unknown[];
  readonly total?: number;
  readonly cursor?: string;
  readonly truncated?: boolean;
  readonly page?: number;
  readonly pageSize?: number;
  readonly hasMore?: boolean;
}

type Kind = SearchOctoCandidatesOptions["kind"];
const domains = { docs: "Docs", im: "IM", drive: "Drive", loop: "Loop", html: "HTML", comments: "Loop comments", replies: "Loop replies" };

// A term has one in-order stream. Only independent Loop identifiers can have
// their first pages in flight together; no cursor depends on the old signal.
export class SearchPages {
  term = 0;
  number: number;
  returned = 0;
  cursor?: string;
  readonly #cursors = new Set<string>();
  #total?: number;
  #size?: number;

  constructor(readonly kind: Kind, readonly terms: string[], readonly warnings: Set<string>) {
    this.number = kind === "drive" ? 0 : 1;
  }

  get more(): boolean { return this.term < this.terms.length; }
  get context(): string { return `${domains[this.kind]} search term ${this.term + 1}`; }

  finishTerm(): void {
    this.term++;
    this.number = this.kind === "drive" ? 0 : 1;
    this.returned = 0;
    this.#total = this.#size = this.cursor = undefined;
    this.#cursors.clear();
  }

  // Return false only when the current rows themselves cannot be trusted.
  advance(page: SearchPage): boolean {
    const context = this.context;
    const warn = (why: string) => this.warnings.add(`${context} ${why}; coverage is incomplete.`);
    const invalid = (why: string) => {
      warn(why);
      this.finishTerm();
      return false;
    };
    const count = page.items.length;
    const returned = this.returned + count;
    let more: boolean;
    if (this.kind === "docs" || this.kind === "im") {
      if (page.total !== undefined && this.#total !== undefined && this.#total !== page.total) {
        return invalid("changed its declared total between pages");
      }
      this.#total ??= page.total;
      const last = this.kind === "im" && page.hasMore === false;
      more = false;
      if (!page.cursor || last) {
        if (this.#total !== undefined && returned < this.#total) {
          warn(`returned ${returned} of ${this.#total} declared candidates without a next cursor`);
        } else if (page.hasMore) warn("reported more results without a next cursor");
        else if (count >= PAGE_SIZE && !last && this.#total === undefined) warn("returned a full page without a next cursor");
      } else if (this.#cursors.has(page.cursor)) {
        warn(`repeated a cursor at page ${this.number}`);
      } else {
        this.#cursors.add(page.cursor);
        this.cursor = page.cursor;
        more = true;
      }
    } else if (this.kind === "drive") {
      if (page.page !== undefined && page.page !== this.number) return invalid(`returned unexpected page index ${page.page}`);
      const belowEstimate = page.total !== undefined && returned < page.total;
      more = page.hasMore ?? (count >= (page.pageSize || PAGE_SIZE) || belowEstimate);
      if (!more && belowEstimate) warn(`returned ${returned} rows below its estimated total ${page.total}`);
      if (more && !count) {
        warn(`reported more pages after an empty page ${this.number}`);
        more = false;
      }
    } else {
      if (page.page !== this.number || !page.pageSize || page.total === undefined) {
        return invalid(`returned invalid page metadata at page ${this.number}`);
      }
      if ((this.#total !== undefined && this.#total !== page.total) || (this.#size !== undefined && this.#size !== page.pageSize)) {
        return invalid("changed pagination metadata between pages");
      }
      this.#total = page.total;
      this.#size = page.pageSize;
      const expected = Math.min(page.pageSize, Math.max(0, page.total - (this.number - 1) * page.pageSize));
      if (count !== expected) warn(`returned ${count} rows at page ${this.number}, expected ${expected}`);
      more = this.number < Math.ceil(page.total / page.pageSize);
      if (!more && returned !== page.total) warn(`returned ${returned} of ${page.total} declared candidates`);
      if (more && !count) {
        warn(`ended early at page ${this.number}`);
        more = false;
      }
    }
    if (page.truncated) warn(`reports truncated ${this.kind === "drive" ? "index " : ""}results at page ${this.number}`);
    if (more && this.number >= MAX_PAGES_PER_TERM - (this.kind === "drive" ? 1 : 0)) {
      warn(`reached the ${MAX_PAGES_PER_TERM}-page safety limit`);
      more = false;
    }
    if (more) {
      this.number++;
      this.returned = returned;
    } else this.finishTerm();
    return true;
  }
}
