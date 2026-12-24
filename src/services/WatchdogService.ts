// ============================================================
// WatchdogService — dead-man's-switch + down alerting
// ============================================================
// Turns the portal's existing 60s health polling into Discord ALERTS,
// and adds push heartbeats for services where a pull probe can't see
// the failure (lupos-bot's wedged reply queue still answers HTTP 200).
//
// Two monitoring modes, chosen per service via the vault registry's
// `watchdog` field:
// - "push": the service POSTs /watchdog/heartbeat/<token>/<id> every
//   minute. Endpoint semantics are Healthchecks.io-compatible
//   (https://healthchecks.io/docs/), including the /fail variant that
//   reports an explicit failure — so lupos-bot's HeartbeatService works
//   against it unchanged. Silence past the grace window = down.
// - pull (default): consumes the statuses ServiceRegistryService /
//   InfrastructureRegistryService already maintain; sustained "down"
//   = down. "off" excludes an entry entirely, and so does a status of
//   "unmonitored": what nothing can check can't be reported down.
//
// A pass first folds what it observes into the state, then sends what the
// state says is due (watchdog/WatchdogPlan), and marks a message as given
// only once the webhook took it — a refused one is due again next pass.
// Everything due goes out in as few posts as fit: one post per target ran
// into Discord's rate limit (5 per 2s) in a host-wide outage. When most of
// a device fails together, one message speaks for the device.
//
// The state is kept in Mongo, so a restart neither repeats alerts nor
// restarts the clock of an outage. Losing Mongo costs only that memory:
// alerting goes on from what this process sees.
//
// The watchdog itself has the usual blind spot: it can't report its own
// host going down — that needs a watcher outside the NAS.
// ============================================================

import { getErrorMessage } from "@rodrigo-barraza/utilities-library";
import ServiceRegistryService from "./ServiceRegistryService.ts";
import InfrastructureRegistryService from "./InfrastructureRegistryService.ts";
import {
  DEVICES,
  INFRASTRUCTURE,
  PROJECTS,
  WATCHDOG_DISCORD_WEBHOOK_URL,
  WATCHDOG_PUSH_GRACE_MS,
  WATCHDOG_CONFIRM_DOWN_MS,
  WATCHDOG_ALERT_COOLDOWN_MS,
  WATCHDOG_DEVICE_CALM_MS,
  WATCHDOG_DEVICE_OUTAGE_WINDOW_MS,
} from "../config.ts";
import type { HealthVerdict } from "../types.ts";
import logger from "../utils/logger.ts";
import {
  dailyMessageDue,
  formatDuration,
  packLines,
  stillDownLines,
} from "./watchdog/WatchdogMessages.ts";
import {
  absorbIntoOutages,
  planAlerts,
  type AlertTimings,
} from "./watchdog/WatchdogPlan.ts";
import {
  adoptState,
  newState,
  observeDown,
  observeUp,
  type DeviceOutage,
  type WatchdogDevice,
  type WatchdogState,
} from "./watchdog/WatchdogState.ts";
import {
  mongoWatchdogStore,
  toRecords,
  type WatchdogStore,
} from "./watchdog/WatchdogStore.ts";

/** One target's observed health for an evaluation pass. */
export interface ObservedTarget {
  id: string;
  name: string;
  kind: "service" | "infrastructure";
  device: WatchdogDevice | null;
  /** null = not yet checked (stays pending). */
  healthy: boolean | null;
  reason: string | null;
  /** When it really went down, where its container says so. */
  downSinceMs?: number | null;
}

export interface PushTarget {
  id: string;
  name: string;
  device: WatchdogDevice | null;
}

/**
 * Injectable dependencies so the state machine is unit-testable without
 * Express, the registries, Mongo or real webhooks.
 */
export interface WatchdogDeps extends AlertTimings {
  /** False until a registry was loaded: with none, every target looks removed. */
  isRegistryLoaded: () => boolean;
  getPullTargets: () => ObservedTarget[];
  getPushTargetIds: () => PushTarget[];
  sendAlert: (message: string) => Promise<void>;
  store: WatchdogStore;
  pushGraceMs: number;
}

const states = new Map<string, WatchdogState>();
const outages = new Map<string, DeviceOutage>();
let lastDailyDay: string | null = null;

let isRestored = false;
/** Record id → its last saved JSON, so a pass writes only what changed. */
const savedRecords = new Map<string, string>();

let evaluation: Promise<void> | null = null;
let deliveries: Promise<void> = Promise.resolve();

function deviceOf(deviceId: string | undefined): WatchdogDevice | null {
  if (!deviceId) return null;
  return { id: deviceId, name: DEVICES[deviceId]?.name ?? deviceId };
}

function toHealthy(status: HealthVerdict["status"]): boolean | null {
  return status === "unknown" ? null : status === "healthy";
}

function stoppedSinceMs({ container }: HealthVerdict): number | null {
  if (container?.state !== "exited" || !container.finishedAt) return null;
  const finishedAtMs = Date.parse(container.finishedAt);
  // Docker's "never" is the year 1
  return finishedAtMs > 0 ? finishedAtMs : null;
}

function defaultGetPullTargets(): ObservedTarget[] {
  const services = ServiceRegistryService.list()
    .filter((status) => {
      const project = PROJECTS[status.id];
      // Push targets alert via heartbeat staleness; "off" opts out.
      return (
        status.status !== "unmonitored" &&
        project?.watchdog !== "push" &&
        project?.watchdog !== "off"
      );
    })
    .map((status) => ({
      id: status.id,
      name: status.name,
      kind: "service" as const,
      device: deviceOf(PROJECTS[status.id]?.device),
      healthy: toHealthy(status.status),
      reason: status.statusReason,
      downSinceMs: stoppedSinceMs(status),
    }));

  const infrastructure = InfrastructureRegistryService.list()
    .filter(
      (status) =>
        status.status !== "unmonitored" &&
        INFRASTRUCTURE[status.id]?.watchdog !== "off",
    )
    .map((status) => ({
      id: `infra:${status.id}`,
      name: status.name,
      kind: "infrastructure" as const,
      device: deviceOf(INFRASTRUCTURE[status.id]?.device),
      healthy: toHealthy(status.status),
      reason: status.statusReason,
      downSinceMs: stoppedSinceMs(status),
    }));

  return [...services, ...infrastructure];
}

function defaultGetPushTargetIds(): PushTarget[] {
  return Object.entries(PROJECTS)
    .filter(([, project]) => project.watchdog === "push")
    .map(([id, project]) => ({
      id,
      name: project.name,
      device: deviceOf(project.device),
    }));
}

async function defaultSendAlert(message: string): Promise<void> {
  if (!WATCHDOG_DISCORD_WEBHOOK_URL) {
    logger.warn(`[Watchdog] (no webhook configured) ${message}`);
    return;
  }
  const response = await fetch(WATCHDOG_DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: message }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`webhook HTTP ${response.status}`);
  }
}

const defaultDeps: WatchdogDeps = {
  isRegistryLoaded: () => Object.keys(PROJECTS).length > 0,
  getPullTargets: defaultGetPullTargets,
  getPushTargetIds: defaultGetPushTargetIds,
  sendAlert: defaultSendAlert,
  store: mongoWatchdogStore,
  pushGraceMs: WATCHDOG_PUSH_GRACE_MS,
  confirmDownMs: WATCHDOG_CONFIRM_DOWN_MS,
  alertCooldownMs: WATCHDOG_ALERT_COOLDOWN_MS,
  deviceOutageWindowMs: WATCHDOG_DEVICE_OUTAGE_WINDOW_MS,
  deviceCalmMs: WATCHDOG_DEVICE_CALM_MS,
};

function ensureState(
  target: Pick<WatchdogState, "id" | "name" | "kind" | "mode" | "device">,
): WatchdogState {
  let state = states.get(target.id);
  if (!state) {
    state = newState(target);
    states.set(target.id, state);
  }
  state.name = target.name;
  state.mode = target.mode;
  state.device = target.device;
  return state;
}

export default class WatchdogService {
  /** Overridable for tests; production uses the defaults. */
  public static deps: WatchdogDeps = defaultDeps;

  /**
   * Record a push heartbeat. `failed` marks an explicit failure report
   * (the Healthchecks /fail variant) — the pusher is alive enough to
   * report, but says something is wrong (e.g. a wedged reply queue).
   * Returns false when the project isn't a registered push target.
   */
  public static recordHeartbeat(
    projectId: string,
    options: { failed?: boolean; reason?: string | null; nowMs?: number } = {},
  ): boolean {
    const target = WatchdogService.deps
      .getPushTargetIds()
      .find((candidate) => candidate.id === projectId);
    if (!target) return false;

    const nowMs = options.nowMs ?? Date.now();
    const state = ensureState({ ...target, kind: "service", mode: "push" });
    // A /fail is still a sign of life, so the silence starts over
    state.lastHeartbeatAtMs = nowMs;
    if (options.failed) {
      observeDown(state, nowMs, options.reason || "explicit failure report");
    } else {
      observeUp(state, nowMs);
      state.lastReason = options.reason || null;
    }
    WatchdogService._deliverDue(nowMs).catch((error: unknown) => {
      logger.error(`[Watchdog] Delivery failed: ${getErrorMessage(error)}`);
    });
    return true;
  }

  /**
   * One evaluation pass: age push heartbeats, fold in pull statuses, and
   * send what is due. Called on a 30s interval; a pass still waiting on a
   * slow webhook or store is joined, not doubled.
   */
  public static evaluate(nowMs: number = Date.now()): Promise<void> {
    evaluation ??= WatchdogService._evaluate(nowMs).finally(() => {
      evaluation = null;
    });
    return evaluation;
  }

  private static async _evaluate(nowMs: number): Promise<void> {
    if (!WatchdogService.deps.isRegistryLoaded()) return;
    await WatchdogService._restore(nowMs);
    const observedIds = WatchdogService._observe(nowMs);
    await WatchdogService._deliverDue(nowMs);
    await WatchdogService._sendDailyMessage(nowMs, observedIds);
    await WatchdogService._persist();
  }

  /** Current state list, for the /watchdog route and portal UI. */
  public static getStates(): WatchdogState[] {
    return [...states.values()];
  }

  public static getState(id: string): WatchdogState | null {
    return states.get(id) || null;
  }

  /** Devices most of which failed together and that are not back yet. */
  public static getOpenOutages(): DeviceOutage[] {
    return [...outages.values()].filter((outage) => outage.open);
  }

  /** Resolves when every message due so far was sent or refused. */
  public static settled(): Promise<void> {
    return deliveries;
  }

  /** Test hook — forgets everything, as a restart does. */
  public static _resetForTests(): void {
    states.clear();
    outages.clear();
    savedRecords.clear();
    lastDailyDay = null;
    isRestored = false;
    evaluation = null;
    deliveries = Promise.resolve();
    WatchdogService.deps = defaultDeps;
  }

  /** Fold this pass's observations into the state; returns the targets that had one. */
  private static _observe(nowMs: number): Set<string> {
    const { deps } = WatchdogService;
    const liveIds = new Set<string>();
    const observedIds = new Set<string>();

    for (const target of deps.getPushTargetIds()) {
      liveIds.add(target.id);
      const state = ensureState({ ...target, kind: "service", mode: "push" });
      // Never heartbeated: stays pending — a service that hasn't been
      // cut over yet shouldn't page anyone.
      if (state.lastHeartbeatAtMs === null) continue;

      // While this process wasn't there to listen, silence means nothing.
      const silentFromMs = Math.max(
        state.lastHeartbeatAtMs,
        state.listeningSinceMs ?? 0,
      );
      if (nowMs - silentFromMs > deps.pushGraceMs) {
        observeDown(
          state,
          nowMs,
          `no heartbeat for ${formatDuration(nowMs - state.lastHeartbeatAtMs)}`,
          state.lastHeartbeatAtMs,
        );
      }
      observedIds.add(target.id);
      // Fresh heartbeats turn it up in recordHeartbeat.
    }

    for (const target of deps.getPullTargets()) {
      liveIds.add(target.id);
      const state = ensureState({ ...target, mode: "pull" });
      if (target.healthy === null) continue; // not yet checked — pending

      observedIds.add(target.id);
      if (target.healthy) observeUp(state, nowMs);
      else
        observeDown(
          state,
          nowMs,
          target.reason || "health check failing",
          target.downSinceMs,
        );
    }

    // A project removed from the registry (or switched to watchdog "off",
    // or found to be unmonitored) stops being tracked instead of showing
    // its last state forever.
    for (const id of states.keys()) {
      if (!liveIds.has(id)) states.delete(id);
    }
    const liveDeviceIds = new Set(
      [...states.values()].map((state) => state.device?.id),
    );
    for (const id of outages.keys()) {
      if (!liveDeviceIds.has(id)) outages.delete(id);
    }
    return observedIds;
  }

  /** Send everything due, one delivery after the other so nothing is said twice. */
  private static _deliverDue(nowMs: number): Promise<void> {
    const delivery = deliveries.then(async () => {
      const current = [...states.values()];
      absorbIntoOutages(current, outages, nowMs);
      const alerts = planAlerts(current, outages, WatchdogService.deps, nowMs);
      for (const { message, items } of packLines(alerts)) {
        // The rest is due again next pass; a webhook that refuses one
        // message is not worth a second try right away.
        if (!(await WatchdogService._send(message))) return;
        for (const alert of items) alert.delivered(nowMs);
      }
    });
    // One that throws must not stop every later one
    deliveries = delivery.catch(() => {});
    return delivery;
  }

  /** Once a day: what has been down for over a day, or nothing when nothing has. */
  private static async _sendDailyMessage(
    nowMs: number,
    observedIds: Set<string>,
  ): Promise<void> {
    const day = dailyMessageDue(nowMs, lastDailyDay);
    // Before the store was read, the last message and the real start of an
    // outage are both unknown.
    if (!day || !isRestored) return;

    const lines = stillDownLines(
      [...states.values()].filter((state) => observedIds.has(state.id)),
      nowMs,
    );
    for (const { message } of packLines(lines)) {
      if (!(await WatchdogService._send(message))) return;
    }
    lastDailyDay = day;
  }

  /** Whether the webhook took the message. */
  private static async _send(message: string): Promise<boolean> {
    try {
      await WatchdogService.deps.sendAlert(message);
      logger.warn(`[Watchdog] ${message}`);
      return true;
    } catch (error: unknown) {
      logger.error(
        `[Watchdog] Alert not delivered, trying again next pass (${getErrorMessage(error)}): ${message}`,
      );
      return false;
    }
  }

  /** Read back what the last process knew, retrying each pass until it works. */
  private static async _restore(nowMs: number): Promise<void> {
    if (isRestored) return;
    try {
      const records = await WatchdogService.deps.store.load();
      for (const record of records) {
        savedRecords.set(record._id, JSON.stringify(record));
        if (record.type === "target") {
          const { state } = record;
          states.set(state.id, adoptState(states.get(state.id), state, nowMs));
        } else if (record.type === "device") {
          if (!outages.has(record.outage.id))
            outages.set(record.outage.id, record.outage);
        } else {
          lastDailyDay ??= record.lastDay;
        }
      }
      isRestored = true;
      logger.info(`[Watchdog] Read back ${records.length} saved states`);
    } catch (error: unknown) {
      logger.warn(
        `[Watchdog] Saved states not readable, alerting without them: ${getErrorMessage(error)}`,
      );
    }
  }

  private static async _persist(): Promise<void> {
    // Saving before the old states were read would overwrite them.
    if (!isRestored) return;
    const records = toRecords(states.values(), outages.values(), lastDailyDay);
    const json = new Map(
      records.map((record) => [record._id, JSON.stringify(record)]),
    );
    const changed = records.filter(
      (record) => savedRecords.get(record._id) !== json.get(record._id),
    );
    const removedIds = [...savedRecords.keys()].filter((id) => !json.has(id));
    if (changed.length === 0 && removedIds.length === 0) return;

    try {
      await WatchdogService.deps.store.save(changed, removedIds);
      savedRecords.clear();
      for (const [id, text] of json) savedRecords.set(id, text);
    } catch (error: unknown) {
      logger.warn(
        `[Watchdog] States not saved, trying again next pass: ${getErrorMessage(error)}`,
      );
    }
  }
}
