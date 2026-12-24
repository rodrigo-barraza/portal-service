import { describe, it, expect, vi, beforeEach } from "vitest";

const aggregate = vi.hoisted(() => vi.fn());
const getDb = vi.hoisted(() => vi.fn());
vi.mock("../../wrappers/MongoWrapper.ts", () => ({ default: { getDb } }));

import ContainerMetricsService, {
  metricsSeriesKey,
} from "../ContainerMetricsService.ts";

const HOUR_MS = 60 * 60 * 1000;

const bucket = (
  container: string,
  device: string,
  index: number,
  cpu: number,
) => ({
  _id: { container, device, bucket: index },
  cpu,
  cpuMax: cpu * 3,
  mem: 1000.4,
  memMax: 2000,
  last: {
    t: new Date(Date.UTC(2026, 8, 22, 10, index)),
    memLimit: 5000,
    netRx: 70,
    netTx: 80,
    pids: 4,
  },
});
const answer = (documents: unknown[]) =>
  aggregate.mockReturnValue({ toArray: async () => documents });

/** The stages of the last query. */
const query = () => {
  const [{ $match }, { $group }] = aggregate.mock.lastCall![0];
  return { $match, $group, bucketMs: divisorOf($group) };
};
const divisorOf = ($group: {
  _id: { bucket: { $floor: { $divide: [unknown, number] } } };
}) => $group._id.bucket.$floor.$divide[1];

beforeEach(() => {
  aggregate.mockReset();
  getDb.mockReturnValue({ collection: () => ({ aggregate }) });
});

describe("ContainerMetricsService.getHistory", () => {
  it("keeps same-named containers on different devices apart", async () => {
    answer([
      bucket("watchtower", "synology", 0, 1),
      bucket("watchtower", "workstation2", 0, 9),
      bucket("watchtower", "synology", 1, 2),
    ]);

    const history = await ContainerMetricsService.getHistory({ range: "1h" });

    expect(Object.keys(history.containers).sort()).toEqual([
      "synology/watchtower",
      "workstation2/watchtower",
    ]);
    expect(
      history.containers[metricsSeriesKey("workstation2", "watchtower")],
    ).toMatchObject({ container: "watchtower", device: "workstation2" });
    expect(
      history.containers["synology/watchtower"].points.map(({ cpu }) => cpu),
    ).toEqual([1, 2]);
    expect(history.samples).toBe(3);
  });

  it("gives a point its averages, its peaks and its last counters", async () => {
    answer([bucket("notes", "synology", 0, 1.2345)]);
    const { containers } = await ContainerMetricsService.getHistory();
    expect(containers["synology/notes"].points).toEqual([
      {
        t: new Date(Date.UTC(2026, 8, 22, 10, 0)),
        cpu: 1.23,
        cpuMax: 3.7,
        mem: 1000,
        memMax: 2000,
        memLimit: 5000,
        netRx: 70,
        netTx: 80,
        pids: 4,
      },
    ]);
  });

  it.each([
    ["1h", 60, HOUR_MS / 60],
    ["24h", 120, (24 * HOUR_MS) / 120],
    ["7d", 100, (7 * 24 * HOUR_MS) / 100],
  ])("spreads the points over all of %s", async (range, limit, bucketMs) => {
    answer([]);
    const history = await ContainerMetricsService.getHistory({ range, limit });
    expect(history.bucketMs).toBe(bucketMs);
    expect(query().bucketMs).toBe(bucketMs);
    // Buckets are counted from the start of the range, which they fill.
    const { $gte, $lt } = query().$match.timestamp;
    expect(($lt - $gte) / bucketMs).toBe(limit);
  });

  it("caps the points and the lookback at what there is", async () => {
    answer([]);
    const history = await ContainerMetricsService.getHistory({
      range: "99999999d",
      limit: 100_000,
    });
    expect(history.bucketMs).toBe((7 * 24 * HOUR_MS) / 120);
    const since = Date.parse(history.since ?? "");
    expect(Date.now() - since).toBeLessThanOrEqual(7 * 24 * HOUR_MS + 1_000);
  });

  it("filters by container and device when asked", async () => {
    answer([]);
    await ContainerMetricsService.getHistory({
      container: "prism-service",
      device: "synology",
    });
    expect(query().$match).toMatchObject({
      "metadata.container": "prism-service",
      "metadata.device": "synology",
    });
  });

  it("says that it failed instead of answering with no containers", async () => {
    aggregate.mockReturnValue({
      toArray: () => Promise.reject(new Error("operation exceeded time limit")),
    });
    await expect(ContainerMetricsService.getHistory()).rejects.toMatchObject({
      statusCode: 502,
    });
    getDb.mockReturnValue(null);
    await expect(ContainerMetricsService.getHistory()).rejects.toMatchObject({
      statusCode: 503,
    });
  });
});
