// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Flowering months of a catalogue entry (`care.floweringMonths`, packages/catalogue/README.md,
 * "Flowering months and pollination"). The months are stored as northern-hemisphere calendar months
 * (1 = January); in the southern hemisphere the same window falls six months later.
 */

export type Hemisphere = "north" | "south";

/** True when `month` (1 to 12, the user's calendar month) is inside the flowering months. Unknown months: false. */
export function isFloweringMonth(
  months: readonly number[] | null | undefined,
  month: number,
  hemisphere: Hemisphere,
): boolean {
  if (months == null || !Number.isInteger(month) || month < 1 || month > 12) return false;
  const north = hemisphere === "south" ? ((month + 5) % 12) + 1 : month;
  return months.includes(north);
}

/** A valid stored month list: non-empty, integers 1 to 12, strictly ascending (so no repeats). */
export function isMonthList(x: unknown): x is readonly number[] {
  return (
    Array.isArray(x) &&
    x.length > 0 &&
    x.every(
      (m, i) =>
        typeof m === "number" &&
        Number.isInteger(m) &&
        m >= 1 &&
        m <= 12 &&
        (i === 0 || m > (x[i - 1] as number)),
    )
  );
}
