/**
 * companion/src/amazon-items-host.ts
 *
 * What the Amazon items filer and its Telegram menu need of the companion's client and database (#96): the writer
 * that files a charge, and the live read of how a charge is filed right now.
 */
import { SPENDING_TAXONOMY_ID } from '../../shared/cash-flow-bucket.js';
import type { ItemFilingSide } from '../../shared/change-entries.js';
import type { SplitLine } from '../../shared/receipt-flow.js';
import type { ItemFilingWriter } from './amazon-items-filing.js';
import type { WealthfolioClient } from './wealthfolio.js';

export function amazonItemsWriter(client: Pick<WealthfolioClient, 'assignActivityCategory' | 'replaceActivitySplits' | 'clearActivitySplits'>): ItemFilingWriter {
  return {
    assign: (activityId, categoryId) => client.assignActivityCategory(activityId, SPENDING_TAXONOMY_ID, categoryId),
    replaceSplits: (activityId, lines: SplitLine[]) => client.replaceActivitySplits(activityId, lines),
    clearSplits: (activityId) => client.clearActivitySplits(activityId),
  };
}

export interface CurrentFilingIo {
  /** Live split lines of every taxonomy (never the snapshot); null = the database could not be read. */
  splits(activityId: string): Array<{ taxonomyId: string; categoryId: string; cents: number }> | null;
  /** Live assignments, as the change-undo host reads them. */
  assignments(activityId: string): Promise<Array<{ taxonomyId: string; categoryId: string }>>;
  categoryNames(): Array<{ id: string; name: string }>;
}

/**
 * How a charge is filed right now, in the shape `applyItemFiling` writes: spending split lines (whole positive cents)
 * win over a single category; null when it has neither; undefined when the database cannot be read. The menu compares
 * this with the filing it wrote, so a second Change on the same charge must find them equal.
 */
export async function readCurrentItemFiling(io: CurrentFilingIo, activityId: string): Promise<ItemFilingSide | undefined> {
  const splits = io.splits(activityId);
  if (splits === null) return undefined;
  const names = new Map(io.categoryNames().map((c) => [c.id, c.name]));
  const nameOf = (id: string) => names.get(id) ?? '';
  const lines = splits.filter((l) => l.taxonomyId === SPENDING_TAXONOMY_ID);
  if (lines.length > 0) {
    return { lines: lines.map((l) => ({ categoryId: l.categoryId, categoryName: nameOf(l.categoryId), cents: Math.round(Math.abs(l.cents)) })) };
  }
  const own = (await io.assignments(activityId)).find((a) => a.taxonomyId === SPENDING_TAXONOMY_ID);
  return own ? { categoryId: own.categoryId, categoryName: nameOf(own.categoryId) } : null;
}
