// ─── One Container's Figures ────────────────────────────────
// A processor share needs two samples. Docker takes both itself unless it
// is asked for one (`one-shot`), which costs it half the work, so the
// sample kept from the last look is the first of the two. A container
// without one to compare with is read with both of Docker's, once: its
// first figure is a measurement too, not a zero.
//
// A Docker older than API 1.41 does not know `one-shot` and always takes
// two; the figures come out right from its answer as well.

import { seconds } from "@rodrigo-barraza/utilities-library";
import type { DockerCallOptions } from "../../wrappers/DockerClient.ts";
import { describeDockerError } from "../../wrappers/DockerErrors.ts";
import {
  DockerStatsParser,
  type ContainerFigures,
  type CounterSample,
  type RawRecord,
} from "./DockerStatsParser.ts";

/** A share since an older sample tells of the past, not of now. */
const SAMPLE_KEPT_MS = seconds(120);
// Docker takes them in its passes over all that is being asked for, a
// second apart and one container after the other: two can be long in coming.
const TWO_SAMPLES_TIMEOUT_MS = seconds(15);

export type DockerGet = <T>(
  requestPath: string,
  options?: DockerCallOptions,
) => Promise<T>;

/** The last answer to a container's stats call: figures, or why there are none. */
export type Reading =
  | (ContainerFigures & { statsAvailable: true; statsError: null })
  | { statsError: string };

export const NOT_READ_YET: Reading = {
  statsError: "Its figures have not been read yet.",
};

function askDocker(
  get: DockerGet,
  id: string,
  samples: "one" | "two",
): Promise<RawRecord> {
  const path = `/containers/${id}/stats?stream=false`;
  return samples === "one"
    ? get(`${path}&one-shot=true`)
    : get(path, { timeout: TWO_SAMPLES_TIMEOUT_MS });
}

export class FiguresReader {
  private readonly samples = new Map<
    string,
    { sample: CounterSample; keptAt: number }
  >();

  /** Forget the others: one that starts again counts from zero. */
  public keepOnly(ids: Set<string>): void {
    for (const id of this.samples.keys()) {
      if (!ids.has(id)) this.samples.delete(id);
    }
  }

  /** Never rejects: a failed call is a reading that says why. */
  public async read(
    get: DockerGet,
    id: string,
    hostMemory: number | null,
  ): Promise<Reading> {
    try {
      return await this.measure(get, id, hostMemory);
    } catch (error: unknown) {
      return { statsError: describeDockerError(error) };
    }
  }

  private async measure(
    get: DockerGet,
    id: string,
    hostMemory: number | null,
  ): Promise<Reading> {
    const kept = this.recentSample(id);
    const raw = await askDocker(get, id, kept ? "one" : "two");
    if (!DockerStatsParser.hasFigures(raw)) {
      this.samples.delete(id);
      return { statsError: "Docker gave no figures for it." };
    }

    const sample = DockerStatsParser.counters(raw);
    if (kept && !DockerStatsParser.follows(sample, kept)) {
      // Restarted since: its counters began again.
      this.samples.delete(id);
      return this.measure(get, id, hostMemory);
    }
    this.samples.set(id, { sample, keptAt: Date.now() });

    const previous = kept ?? DockerStatsParser.precedingCounters(raw);
    if (!DockerStatsParser.follows(sample, previous)) return NOT_READ_YET;
    return {
      ...DockerStatsParser.parseFigures(raw, sample, { previous, hostMemory }),
      statsAvailable: true,
      statsError: null,
    };
  }

  private recentSample(id: string): CounterSample | undefined {
    const kept = this.samples.get(id);
    return kept && Date.now() - kept.keptAt <= SAMPLE_KEPT_MS
      ? kept.sample
      : undefined;
  }
}
