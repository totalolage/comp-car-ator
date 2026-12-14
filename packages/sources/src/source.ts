import type { Http } from "@cca/http";
import type { ListPrice, Observation } from "@cca/vocabulary";

/** Stable kebab-case id of a Source adapter ("cnb", "sauto", "autoscout24-de"). */
export type SourceId = string;

/**
 * `incremental`: only what is new since the last run (newest-first, stop at known refs). A
 * known listing met in list data that carries its price may come out as a ListingPriceSeen,
 * so its price changes land daily; otherwise full runs refresh known listings' prices.
 * `full`: a census of everything the adapter covers under its `scope`. After a full run
 * completes cleanly, the Ledger treats this Source's listings in that scope that no run of
 * the census saw as missing; after any full run, those of the slices it finished
 * (`ListingSeen.slice`). A census can span runs: see `Checkpoint.sliceDoneAt`.
 */
export type HarvestMode = "incremental" | "full";

/**
 * The Source seam (docs/adr/0003-source-seam-and-observation-vocabulary.md). One adapter per site, API or
 * dataset. An adapter hides pagination, parsing, query splitting and source quirks, and
 * emits Observations in the shared vocabulary.
 *
 * Interface contract:
 * - `harvest` is lazy: no request happens before the first `next()`.
 * - It may yield an Observation more than once; the Ledger is idempotent.
 * - In `full` mode it must report every listing currently in scope or throw. A live listing
 *   may use ListingPresent or ListingPriceSeen. Others require ListingSeen.
 *   A harvest that throws is never treated as a census. An adapter that splits its
 *   scope into slices yields SliceDone after each finished slice, and may skip slices whose
 *   `ctx.checkpoint.sliceDoneAt` is set: earlier full runs of this census covered them. If its
 *   slices hold a listing by what it seldom changes, it names the slice on each ListingSeen
 *   (`slice`), so the slices that finish retire listings while others never do; it then yields
 *   the listings it meets in a slice as it meets them, finished or not (a ListingPriceSeen
 *   will do), so a listing that moved there is not missed in the slice it left, even when the
 *   run fails or is stopped later.
 * - It stops promptly when `ctx.signal` aborts: pass it to every `ctx.http.get` (throwing the
 *   abort reason is fine).
 * - All network access goes through `ctx.http`; it never reads the clock except via `ctx.now`.
 * - Http errors it cannot work around propagate; the run fails, recorded data stays.
 */
export interface Source {
  readonly id: SourceId;
  /**
   * Stable name of what this adapter instance covers (e.g. AutoScout24 slice "makes:skoda,vw").
   * Census inference only touches listings last seen under the same scope, so narrowing or
   * slicing a Source never retires listings outside the slice. Default "all".
   */
  readonly scope?: string;
  harvest(ctx: HarvestContext): AsyncIterable<Observation>;
}

export interface HarvestContext {
  readonly http: Http;
  readonly mode: HarvestMode;
  readonly checkpoint: Checkpoint;
  /** Start of this run. Use instead of `new Date()`. */
  readonly now: Date;
  readonly log: Logger;
  readonly signal: AbortSignal;
}

/**
 * What the Ledger already knows about this Source in this run's scope, so incremental runs can
 * stop early and a failed full census can resume.
 */
export interface Checkpoint {
  /** Start of the last complete run of this Source in this scope, or null on the first run. */
  readonly lastRunAt: Date | null;
  /** Whether a listing with this ref is already in the Ledger and not gone. */
  isKnown(ref: string): boolean;
  /**
   * When a full run of the current census (full runs in this scope since the last complete
   * one) reported this slice done, or null. A full harvest skips slices with a date; it may
   * redo old ones if it judges them stale. A complete full run ends the census, and so does a
   * stalled one (`Ledger.record`), so the next one starts with every slice null.
   */
  sliceDoneAt(slice: string): Date | null;
  /**
   * The edition in force of each of this Source's Offers: per `ref`, the edition with the latest
   * `validFrom`, left out when that edition has a `validTo`. A price-list Source compares a new
   * list with it and withdraws the Offers the list dropped by re-emitting these editions with
   * `validTo` (docs/adr/0003-source-seam-and-observation-vocabulary.md).
   */
  offersInForce(): readonly ListPrice[];
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
}

export const silentLogger: Logger = { info() {}, warn() {} };

export const emptyCheckpoint: Checkpoint = {
  lastRunAt: null,
  isKnown: () => false,
  sliceDoneAt: () => null,
  offersInForce: () => [],
};
