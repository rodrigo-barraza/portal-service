// ─── A whole machine failing at once ────────────────────────

import { beforeEach, describe, expect, it } from "vitest";
import WatchdogService from "../WatchdogService.ts";
import {
  memoryStore,
  MINUTE,
  NAS,
  restart,
  setup,
  T0,
  target,
  type PullTarget,
} from "./watchdogHarness.ts";

beforeEach(() => {
  WatchdogService._resetForTests();
});

describe("a device failing at once", () => {
  function fleet(size: number, healthy: boolean): PullTarget[] {
    return Array.from({ length: size }, (_, index) =>
      target(`service-${index}`, healthy, { device: NAS }),
    );
  }

  it("says it in one message naming the device, and once more when it is back", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet(20, true) });
    await WatchdogService.evaluate(T0);
    for (const entry of pullTargets) entry.healthy = false;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("**Synology NAS**");
    expect(alerts[0]).toContain("20 of the 20");
    expect(alerts[0].split("\n")).toHaveLength(1);

    for (const entry of pullTargets) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 13 * MINUTE);
    await WatchdogService.evaluate(T0 + 14 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toBe("🟢 **Synology NAS** is back after 12m");
  });

  it("covers what fails a round later, waits for stragglers, and names those that stay down", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet(10, true) });
    await WatchdogService.evaluate(T0);
    for (const entry of pullTargets.slice(0, 8)) entry.healthy = false;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    pullTargets[9].healthy = false;
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    await WatchdogService.evaluate(T0 + 8 * MINUTE);
    expect(alerts).toHaveLength(1);

    for (const entry of pullTargets.slice(0, 9)) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 9 * MINUTE);
    expect(alerts).toHaveLength(1);
    await WatchdogService.evaluate(T0 + 15 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("Still down: service-9");

    pullTargets[9].healthy = true;
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts[2]).toContain("**service-9** recovered");
  });

  it("stays quiet across a restart in the middle of it", async () => {
    const { store } = memoryStore();
    const pullTargets = fleet(6, false);
    setup({ pullTargets, store });
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);

    const { alerts } = restart({ pullTargets, store });
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts).toEqual([]);
    expect(WatchdogService.getOpenOutages()).toHaveLength(1);
    for (const entry of pullTargets) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 21 * MINUTE);
    expect(alerts).toEqual(["🟢 **Synology NAS** is back after 21m"]);
  });

  it("tries the device's message again when the webhook refused it", async () => {
    const { alerts, webhook } = setup({ pullTargets: fleet(6, false) });
    webhook.refuses = true;
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    webhook.refuses = false;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("Synology NAS");
  });

  it("is still one message when the webhook refuses for longer than the window", async () => {
    const { alerts, webhook, pullTargets } = setup({
      pullTargets: fleet(6, true),
    });
    await WatchdogService.evaluate(T0);
    for (const entry of pullTargets) entry.healthy = false;
    webhook.refuses = true;
    for (let minute = 1; minute <= 14; minute++)
      await WatchdogService.evaluate(T0 + minute * MINUTE);
    webhook.refuses = false;
    await WatchdogService.evaluate(T0 + 15 * MINUTE);
    await WatchdogService.evaluate(T0 + 16 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("6 of the 6");
    expect(alerts[0].split("\n")).toHaveLength(1);
  });

  it("keeps a message that is still due across a restart", async () => {
    const { store } = memoryStore();
    const pullTargets = fleet(6, false);
    const before = setup({ pullTargets, store });
    before.webhook.refuses = true;
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);

    const { alerts } = restart({ pullTargets, store });
    // The first round after the start is through half of them
    for (const entry of pullTargets.slice(2)) entry.healthy = null;
    await WatchdogService.evaluate(T0 + 20 * MINUTE);
    expect(alerts).toEqual([]);
    for (const entry of pullTargets) entry.healthy = false;
    await WatchdogService.evaluate(T0 + 20.5 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("6 of the 6");
  });

  it("drops the message when the device recovered before anyone took it", async () => {
    const { alerts, webhook, pullTargets } = setup({
      pullTargets: fleet(6, false),
    });
    webhook.refuses = true;
    await WatchdogService.evaluate(T0);
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    webhook.refuses = false;
    for (const entry of pullTargets.slice(1)) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toEqual([
      "🔴 **service-0** is DOWN — It refuses connections",
    ]);
  });

  it("waits with a database's alert for the services that need one round more", async () => {
    const database = target("infra:mongodb", true, {
      kind: "infrastructure",
      device: NAS,
    });
    const services = fleet(2, true);
    const { alerts } = setup({ pullTargets: [database, ...services] });
    const HALF = MINUTE / 2;
    await WatchdogService.evaluate(T0);
    // First failed round: the database is down, the services get a second try
    database.healthy = false;
    for (const entry of services) entry.missedCheck = true;
    await WatchdogService.evaluate(T0 + HALF);
    await WatchdogService.evaluate(T0 + 2 * HALF);
    // Second failed round, slow because everything times out
    await WatchdogService.evaluate(T0 + 3 * HALF);
    for (const entry of services) {
      entry.healthy = false;
      entry.missedCheck = false;
    }
    for (let pass = 4; pass <= 10; pass++)
      await WatchdogService.evaluate(T0 + pass * HALF);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("3 of the 3");
  });

  it("holds an alert no longer than that when the others don't follow", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet(4, true) });
    await WatchdogService.evaluate(T0);
    pullTargets[0].healthy = false;
    // One that flickers forever, never down for good
    pullTargets[1].missedCheck = true;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    expect(alerts).toEqual([]);
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    expect(alerts).toEqual(["🔴 **service-0** is DOWN — health check failing"]);
  });

  it("stays quiet about all of a device that fails again right after it was told", async () => {
    const { alerts, pullTargets } = setup({ pullTargets: fleet(6, true) });
    await WatchdogService.evaluate(T0);
    for (const entry of pullTargets.slice(0, 4)) entry.healthy = false;
    await WatchdogService.evaluate(T0 + MINUTE);
    await WatchdogService.evaluate(T0 + 3 * MINUTE);
    for (const entry of pullTargets) entry.healthy = true;
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    expect(alerts).toHaveLength(2);

    // All six this time, two of them never told of on their own
    for (const entry of pullTargets) entry.healthy = false;
    await WatchdogService.evaluate(T0 + 5 * MINUTE);
    await WatchdogService.evaluate(T0 + 8 * MINUTE);
    expect(alerts).toHaveLength(2);
    await WatchdogService.evaluate(T0 + 14 * MINUTE);
    expect(alerts).toHaveLength(3);
    expect(alerts[2]).toContain("6 of the 6");
  });

  it("counts a device that fails while a pusher on it has yet to beat", async () => {
    const { store } = memoryStore();
    const pushTargets = [{ id: "lupos-bot", name: "Lupos Bot", device: NAS }];
    const pullTargets = fleet(4, true);
    setup({ pushTargets, pullTargets, store });
    WatchdogService.recordHeartbeat("lupos-bot", { nowMs: T0 });
    await WatchdogService.evaluate(T0);

    // The machine started over, and its services don't come up
    const { alerts } = restart({ pushTargets, pullTargets, store });
    for (const entry of pullTargets) entry.healthy = false;
    await WatchdogService.evaluate(T0 + 2 * MINUTE);
    await WatchdogService.evaluate(T0 + 4 * MINUTE);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("4 of the 5");
  });
});

describe("pushers on one device", () => {
  const SECOND = 1000;
  const pushTargets = [
    { id: "lupos-bot", name: "Lupos Bot", device: NAS },
    { id: "messages", name: "Messages", device: NAS },
  ];

  function beat(id: string, nowMs: number, failed = false) {
    WatchdogService.recordHeartbeat(id, { failed, nowMs });
    return WatchdogService.settled();
  }

  // A pass comes long after both reports, or right between the two
  it.each([20, 0.5])(
    "tells two failures a second apart in one message, with a pass %d s after the first",
    async (passAfterSeconds) => {
      const { alerts } = setup({ pushTargets });
      for (const { id } of pushTargets) await beat(id, T0);
      const failedAtMs = T0 + MINUTE;
      const reports: Array<[number, () => Promise<void>]> = [
        [0, () => beat("lupos-bot", failedAtMs, true)],
        [1, () => beat("messages", failedAtMs + SECOND, true)],
        [
          passAfterSeconds,
          () =>
            WatchdogService.evaluate(failedAtMs + passAfterSeconds * SECOND),
        ],
      ];
      for (const [, run] of reports.toSorted(([a], [b]) => a - b)) await run();
      await WatchdogService.evaluate(failedAtMs + 40 * SECOND);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("2 of the 2");
      expect(WatchdogService.getState("lupos-bot")?.alertedDown).toBe(true);
    },
  );

  it("tells a failure of one alone at the next pass, and its recovery at once", async () => {
    const { alerts } = setup({ pushTargets });
    for (const { id } of pushTargets) await beat(id, T0);
    await beat("lupos-bot", T0 + MINUTE, true);
    expect(WatchdogService.getState("lupos-bot")?.status).toBe("down");
    // The other one's beat is no pass
    await beat("messages", T0 + MINUTE + 20 * SECOND);
    expect(alerts).toEqual([]);
    await WatchdogService.evaluate(T0 + MINUTE + 30 * SECOND);
    expect(alerts).toEqual([
      "🔴 **Lupos Bot** is DOWN — explicit failure report",
    ]);
    await beat("lupos-bot", T0 + 2 * MINUTE);
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("recovered");
  });

  it("tells it in one message when both fall silent, a beat apart", async () => {
    const { alerts } = setup({ pushTargets });
    // The first runs out of its grace two passes before the second
    await beat("lupos-bot", T0 - SECOND);
    await beat("messages", T0 + 55 * SECOND);
    for (let pass = 1; pass <= 14; pass++)
      await WatchdogService.evaluate(T0 + (pass * MINUTE) / 2);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("2 of the 2");
  });

  describe("beside what is only asked", () => {
    const [bot] = pushTargets;
    const FAILED_AT = T0 + MINUTE;
    const notes = (healthy: boolean, missedCheck = false) =>
      target("notes-service", healthy, { device: NAS, missedCheck });

    /** Passes every 30 s from the bot's /fail on, each with what the round before it saw. */
    async function passesAfterFail(
      options: Parameters<typeof setup>[0],
      seenAtPass: (seconds: number) => PullTarget[],
      untilSeconds: number,
    ) {
      const { alerts, pullTargets } = setup(options);
      const toldAt: number[] = [];
      for (let at = -60; at <= untilSeconds; at += 30) {
        if (at === -60) await beat(bot.id, FAILED_AT + at * SECOND);
        if (at === 0) await beat(bot.id, FAILED_AT, true);
        pullTargets.splice(0, Infinity, ...seenAtPass(at));
        await WatchdogService.evaluate(FAILED_AT + at * SECOND);
        while (toldAt.length < alerts.length) toldAt.push(at);
      }
      return { alerts, toldAt };
    }

    it.each([
      // Infrastructure is down with the first failed check
      ["down", (at: number) => notes(at < 30), 120],
      // A service is asked once more, a minute later
      ["shaky", (at: number) => notes(at < 90, at >= 30 && at < 90), 180],
    ])(
      "tells a /fail in one message with what is first seen %s 30 s later",
      async (_name, seen, confirmedAt) => {
        const { alerts, toldAt } = await passesAfterFail(
          { pushTargets: [bot] },
          (at) => [seen(at)],
          300,
        );
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain("2 of the 2");
        expect(toldAt).toEqual([confirmedAt]);
      },
    );

    it("tells a /fail in one message with one that is falling silent", async () => {
      const silent = { id: "messages", name: "Messages", device: NAS };
      const options = { pushTargets: [bot, silent] };
      const { store } = memoryStore();
      setup({ ...options, store });
      await beat(silent.id, FAILED_AT - 130 * SECOND);
      const { alerts, toldAt } = await passesAfterFail(
        { ...options, store },
        () => [],
        300,
      );
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toContain("2 of the 2");
      expect(toldAt).toEqual([120]);
    });

    it("tells a /fail alone as soon as the other recovers", async () => {
      const { alerts, toldAt } = await passesAfterFail(
        { pushTargets: [bot] },
        (at) => [notes(at < 30 || at >= 60)],
        300,
      );
      expect(alerts).toEqual([
        "🔴 **Lupos Bot** is DOWN — explicit failure report",
      ]);
      expect(toldAt).toEqual([60]);
    });

    // Both failed right after a health round, and the next is a minute later
    it.each([
      ["down", { healthy: false }, 150],
      ["shaky", { healthy: true, missedCheck: true }, 210],
    ])(
      "tells a /fail in one message with what the next round finds %s",
      async (_name, found, confirmedAt) => {
        const { alerts, toldAt } = await passesAfterFail(
          { pushTargets: [bot] },
          (at) => [
            {
              ...notes(at < 120),
              ...(at >= 60 && at < 120 ? found : {}),
              checkedAtMs: FAILED_AT + (Math.floor(at / 60) * 60 - 5) * SECOND,
            },
          ],
          300,
        );
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain("2 of the 2");
        expect(toldAt).toEqual([confirmedAt]);
      },
    );

    it.each([
      ["at the pass that knows all others up since", 55, 60],
      ["after the hold when they aren't asked again", null, 90],
    ])("tells a /fail alone %s", async (_name, askedAgainAt, expectedAt) => {
      const { alerts, toldAt } = await passesAfterFail(
        { pushTargets: [bot] },
        (at) =>
          ["notes-service", "prism"].map((id, index) => {
            // The second one was asked in time for the pass before already
            const nextAt = askedAgainAt && askedAgainAt - index * 40;
            const isAsked = nextAt !== null && at >= nextAt;
            return target(id, true, {
              device: NAS,
              checkedAtMs: FAILED_AT + (isAsked ? nextAt : -5) * SECOND,
            });
          }),
        300,
      );
      expect(alerts).toEqual([
        "🔴 **Lupos Bot** is DOWN — explicit failure report",
      ]);
      expect(toldAt).toEqual([expectedAt]);
    });

    it("tells of a silence at the next pass, for it began before the last round", async () => {
      const { alerts, pullTargets } = setup({ pushTargets: [bot] });
      await beat(bot.id, T0);
      const silentAt = T0 + 4.5 * MINUTE;
      pullTargets.push({
        ...notes(true),
        checkedAtMs: silentAt - 50 * SECOND,
      });
      await WatchdogService.evaluate(silentAt);
      await WatchdogService.evaluate(silentAt + 30 * SECOND);
      expect(alerts).toHaveLength(1);
      expect(WatchdogService.getState(bot.id)?.lastDownAlertAtMs).toBe(
        silentAt + 30 * SECOND,
      );
    });

    it("does not wait for one failure after another", async () => {
      // Each fails for 75 s, and the next begins before it is over
      const { alerts, toldAt } = await passesAfterFail(
        { pushTargets: [bot] },
        (at) =>
          Array.from({ length: 9 }, (_, index) => {
            const beganAt = 30 + index * 60;
            const isFailing = at >= beganAt && at < beganAt + 75;
            return target(`service-${index}`, !isFailing, { device: NAS });
          }),
        400,
      );
      expect(alerts).toHaveLength(1);
      expect(toldAt).toEqual([120]);
    });
  });
});
