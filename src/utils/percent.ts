import { roundTo } from "@rodrigo-barraza/utilities-library";

/** `part` as a percentage of `whole`, to two decimals; 0 of nothing is 0. */
export function percentOf(part: number, whole: number): number {
  return whole > 0 ? roundTo((part / whole) * 100) : 0;
}
