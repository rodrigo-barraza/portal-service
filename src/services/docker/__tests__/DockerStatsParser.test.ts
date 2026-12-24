import { describe, it, expect } from "vitest";
import { DockerStatsParser } from "../DockerStatsParser.ts";

describe("DockerStatsParser", () => {
  const mockContainerDetails = {
    Id: "abcdefabcdef1234567890",
    Names: ["/my-awesome-container"],
    Image: "node:18-alpine",
    State: "running",
    Status: "Up 2 hours",
    Created: 1680000000,
    Command: "node src/index.ts",
    Ports: [
      { IP: "0.0.0.0", PrivatePort: 3000, PublicPort: 3000, Type: "tcp" },
    ],
    Mounts: [
      {
        Type: "bind",
        Name: "",
        Source: "/host/path",
        Destination: "/container/path",
        Mode: "rw",
        RW: true,
      },
    ],
    Labels: {
      "com.docker.compose.project": "my-project",
      "com.docker.compose.config-hash": "19b9527376ca9c11",
      "org.opencontainers.image.description": "A long text nobody reads here",
    },
  };

  describe("buildStoppedSkeleton", () => {
    it("should build a valid stopped skeleton from container details", () => {
      const result = DockerStatsParser.buildStoppedSkeleton(
        mockContainerDetails,
        "my-device-id",
      );

      expect(result.id).toBe("abcdefabcdef");
      expect(result.name).toBe("my-awesome-container");
      expect(result.image).toBe("node:18-alpine");
      expect(result.state).toBe("running");
      expect(result.status).toBe("Up 2 hours");
      expect(result.created).toBe(1680000000);
      expect(result.command).toBe("node src/index.ts");
      expect(result.device).toBe("my-device-id");
      expect(result.ports).toEqual([
        { ip: "0.0.0.0", privatePort: 3000, publicPort: 3000, type: "tcp" },
      ]);
      expect(result.mounts).toEqual([
        {
          type: "bind",
          name: "",
          source: "/host/path",
          destination: "/container/path",
          mode: "rw",
          rw: true,
        },
      ]);
      expect(result.labels).toEqual({
        "com.docker.compose.project": "my-project",
      });

      // Verification of zeroed metrics
      expect(result.cpu.percent).toBe(0);
      expect(result.memory.used).toBe(0);
      expect(result.network.rx).toBe(0);
      expect(result.blockIO.read).toBe(0);
      expect(result.statsAvailable).toBe(false);
      expect(result.statsError).toBeNull();
      expect(result.network.rxRate).toBeNull();
      expect(result.memoryDetail.swap).toBeNull();
    });
  });

  describe("parseFigures", () => {
    // Docker 24 on cgroup v1, as the NAS answers (trimmed).
    const rawStats = {
      read: "2026-12-23T21:33:10.000Z",
      cpu_stats: {
        cpu_usage: {
          total_usage: 500000000,
          percpu_usage: [250000000, 250000000],
        },
        system_cpu_usage: 10000000000,
        online_cpus: 2,
        throttling_data: {
          periods: 10,
          throttled_periods: 2,
          throttled_time: 2000,
        },
      },
      memory_stats: {
        usage: 150000000,
        limit: 1000000000,
        max_usage: 200000000,
        stats: {
          cache: 50000000,
          rss: 100000000,
          inactive_file: 1,
          total_inactive_file: 30000000,
        },
      },
      networks: {
        eth0: {
          rx_bytes: 1000,
          tx_bytes: 2000,
          rx_packets: 10,
          tx_packets: 20,
        },
        eth1: { rx_bytes: 500, tx_bytes: 500, rx_packets: 5, tx_packets: 5 },
      },
      blkio_stats: {
        io_service_bytes_recursive: [
          { op: "Read", value: 10000 },
          { op: "Write", value: 20000 },
          { op: "Total", value: 30000 },
        ],
      },
      pids_stats: { current: 12 },
    };
    const previous = {
      cpuTotal: 400000000,
      systemTotal: 9000000000,
      received: 500,
      sent: 2500,
      at: Date.parse("2026-12-23T21:33:05.000Z"),
    };
    const parse = (
      raw: Record<string, unknown>,
      context: Partial<
        Parameters<typeof DockerStatsParser.parseFigures>[2]
      > = {},
    ) =>
      DockerStatsParser.parseFigures(raw, DockerStatsParser.counters(raw), {
        previous,
        ...context,
      });

    it("reads processor, network, disk and process figures", () => {
      const result = parse(rawStats);
      // (100 ms of processor / 1000 ms of machine) * 2 cores
      expect(result.cpu).toEqual({ percent: 20, cores: 2 });
      expect(result.cpuThrottling).toEqual({
        periods: 10,
        throttledPeriods: 2,
        throttledTimeNs: 2000,
      });
      expect(result.network).toMatchObject({ rx: 1500, tx: 2500 });
      expect(result.network.interfaces.eth0).toEqual({
        rxBytes: 1000,
        txBytes: 2000,
        rxPackets: 10,
        txPackets: 20,
        rxDropped: 0,
        txDropped: 0,
        rxErrors: 0,
        txErrors: 0,
      });
      expect(result.blockIO).toEqual({ read: 10000, write: 20000 });
      expect(result.pids).toBe(12);
    });

    it("takes off the inactive file cache alone, as docker stats does", () => {
      expect(parse(rawStats).memory.used).toBe(120000000);
      expect(parse(rawStats).memory.percent).toBe(12);
      expect(parse(rawStats).memoryDetail.cache).toBe(50000000);
    });

    it("reads cgroup v2's names", () => {
      const { memory, memoryDetail } = parse({
        ...rawStats,
        memory_stats: {
          usage: 150000000,
          limit: 1000000000,
          stats: { anon: 90000000, file: 45000000, inactive_file: 40000000 },
        },
      });
      expect(memory.used).toBe(110000000);
      expect(memoryDetail).toMatchObject({ rss: 90000000, cache: 45000000 });
    });

    it("never goes below zero when the cache is larger than the usage", () => {
      const { memory } = parse({
        ...rawStats,
        memory_stats: {
          usage: 1000,
          limit: 5000,
          stats: { total_inactive_file: 2000 },
        },
      });
      expect(memory.used).toBe(1000);
    });

    it("tells a limit of its own from the host's RAM", () => {
      const limited = (hostMemory: number | null) =>
        parse(rawStats, { hostMemory }).memory.limited;
      expect(limited(8000000000)).toBe(true);
      expect(limited(1000000000)).toBe(false);
      expect(limited(null)).toBe(false);
    });

    it("says null for swap unless Docker reports it", () => {
      expect(parse(rawStats).memoryDetail.swap).toBeNull();
      const reported = {
        ...rawStats,
        memory_stats: { ...rawStats.memory_stats, stats: { swap: 0 } },
      };
      expect(parse(reported).memoryDetail.swap).toBe(0);
    });

    it("gives rates between two samples, and none without", () => {
      expect(parse(rawStats).network).toMatchObject({ rxRate: 200, txRate: 0 });
      const uncounted = { ...previous, received: null, sent: null };
      expect(parse(rawStats, { previous: uncounted }).network).toMatchObject({
        rxRate: null,
        txRate: null,
      });
    });

    it("takes Docker's own first sample from its answer", () => {
      const both = {
        ...rawStats,
        preread: "2026-12-23T21:33:09.000Z",
        precpu_stats: {
          cpu_usage: { total_usage: 450000000 },
          system_cpu_usage: 9800000000,
        },
      };
      const first = DockerStatsParser.precedingCounters(both);
      expect(first).toEqual({
        cpuTotal: 450000000,
        systemTotal: 9800000000,
        received: null,
        sent: null,
        at: Date.parse("2026-12-23T21:33:09.000Z"),
      });
      expect(parse(both, { previous: first }).cpu.percent).toBe(50);
    });

    it("measures only from a sample that came before", () => {
      const sample = DockerStatsParser.counters(rawStats);
      const { follows, precedingCounters } = DockerStatsParser;
      expect(follows(sample, previous)).toBe(true);
      expect(follows(sample, { ...previous, cpuTotal: 500000000 })).toBe(true);
      expect(follows(sample, { ...previous, cpuTotal: 500000001 })).toBe(false);
      expect(follows(sample, sample)).toBe(false);
      // What Docker sends for the sample it was asked to skip
      const skipped = {
        preread: "0001-01-01T00:00:00Z",
        precpu_stats: { cpu_usage: { total_usage: 0 } },
      };
      expect(follows(sample, precedingCounters(skipped))).toBe(false);
      expect(follows(sample, precedingCounters({}))).toBe(false);
    });

    it("gives no rate after a counter reset", () => {
      const reset = { ...previous, received: 9999 };
      expect(parse(rawStats, { previous: reset }).network.rxRate).toBeNull();
    });

    it("gives no rate for a container on the host's network", () => {
      const { networks: _networks, ...onHost } = rawStats;
      const sample = DockerStatsParser.counters(onHost);
      expect(sample.received).toBeNull();
      expect(
        parse(onHost, { previous: { ...sample, at: sample.at - 5000 } }).network
          .rxRate,
      ).toBeNull();
    });

    it("knows Docker's empty answer from a measurement", () => {
      expect(DockerStatsParser.hasFigures(rawStats)).toBe(true);
      expect(
        DockerStatsParser.hasFigures({
          read: "0001-01-01T00:00:00Z",
          name: "/notes-service",
          cpu_stats: { cpu_usage: { total_usage: 0 } },
          memory_stats: {},
        }),
      ).toBe(false);
    });
  });
});
