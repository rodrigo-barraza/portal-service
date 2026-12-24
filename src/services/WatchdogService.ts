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
// a device fails together, one message speaks for the device. Each post,
// of alerts and of the daily report, is written right before it is sent: the
// one before it takes a while, and the registry and the readings move on.
//
// The state is kept in Mongo and saved after each message, so a restart
// neither repeats alerts nor restarts the clock of an outage. Losing Mongo
// costs only that memory: alerting goes on from what this process sees.
//
// Heartbeats and passes go through one queue: each reads the saved state
// back first if nobody has yet, and none sees another half done. Only a
// pass announces a failure on a device where more is watched: right after a
// heartbeat, what failed with it may not have reported yet.
//
// The watchdog itself has the usual blind spot: it can't report its own
// host going down — that needs a watcher outside the NAS.
// ============================================================

import {
  getErrorMessage,
  withTimeoutFallback,
} from "@rodrigo-barraza/utilities-library";
import {
  PROJECTS,
  WATCHDOG_PUSH_GRACE_MS,
  WATCHDOG_CONFIRM_DOWN_MS,
  WATCHDOG_ALERT_COOLDOWN_MS,
  WATCHDOG_DEVICE_CALM_MS,
  WATCHDOG_DEVICE_HOLD_MS,
  WATCHDOG_DEVICE_OUTAGE_WINDOW_MS,
  WATCHDOG_REPORT_SETTLE_MS,
} from "../config.ts";
import logger from "../utils/logger.ts";
import { newDailyProgress, nextDailyPost } from "./watchdog/DailyReport.ts";
import {
  formatDuration,
  packLines,
  type Post,
} from "./watchdog/WatchdogMessages.ts";
import {
  planAlerts,
  updateOutages,
  type AlertTimings,
  type PlanOccasion,
} from "./watchdog/WatchdogPlan.ts";
import {
  adoptState,
  newState,
  noteCheck,
  observeDown,
  observeNothing,
  observeUp,
  switchMode,
  type DeviceOutage,
  type WatchdogState,
} from "./watchdog/WatchdogState.ts";
import {
  mongoWatchdogStore,
  toRecords,
  type WatchdogStore,
} from "./watchdog/WatchdogStore.ts";
import {
  readPullTargets,
  readPushTargets,
  type ObservedTarget,
  type PushTarget,
} from "./watchdog/WatchdogTargets.ts";
import { sendToDiscord } from "./watchdog/WatchdogWebhook.ts";

// The process is gone five seconds after it was told to stop; what is left
// of them after this wait is for the save.
const SHUTDOWN_DRAIN_MS = 2_500;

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
}

const states = new Map<string, WatchdogState>();
const outages = new Map<string, DeviceOutage>();
let daily = newDailyProgress();

/** When the saved states were read back; null until they were. */
let restoredAtMs: number | null = null;
/** Record id → its last saved JSON, so a pass writes only what changed. */
const savedRecords = new Map<string, string>();

let evaluation: Promise<void> | null = null;
let queue: Promise<void> = Promise.resolve();

interface Heartbeat {
  target: PushTarget;
  atMs: number;
  /** The reason of a /fail; null for a sign that all is well. */
  failure: string | null;
  note: string | null;
}
/**
 * Accepted, and yet to be taken into the state, in the order they came. Kept
 * apart from the queue, for one that comes while a post is on its way.
 */
let heartbeats: Heartbeat[] = [];

/** Run a task once every earlier one has ended, however it ended. */
function enqueue(task: () => Promise<void>): Promise<void> {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

const defaultDeps: WatchdogDeps = {
  isRegistryLoaded: () => Object.keys(PROJECTS).length > 0,
  getPullTargets: readPullTargets,
  getPushTargetIds: readPushTargets,
  sendAlert: (message) => sendToDiscord(message),
  store: mongoWatchdogStore,
  pushGraceMs: WATCHDOG_PUSH_GRACE_MS,
  confirmDownMs: WATCHDOG_CONFIRM_DOWN_MS,
  alertCooldownMs: WATCHDOG_ALERT_COOLDOWN_MS,
  deviceOutageWindowMs: WATCHDOG_DEVICE_OUTAGE_WINDOW_MS,
  deviceHoldMs: WATCHDOG_DEVICE_HOLD_MS,
  reportSettleMs: WATCHDOG_REPORT_SETTLE_MS,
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
  if (state.mode !== target.mode) switchMode(state, target.mode);
  state.name = target.name;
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
    const note = options.reason || null;
    const failure = options.failed ? note || "explicit failure report" : null;
    heartbeats.push({ target, atMs: nowMs, failure, note });
    enqueue(async () => {
      await WatchdogService._restore(nowMs);
      await WatchdogService._sendDue(nowMs, () =>
        WatchdogService._nextAlerts(nowMs, "heartbeat"),
      );
      await WatchdogService._persist();
    }).catch((error: unknown) => {
      logger.error(`[Watchdog] Heartbeat failed: ${getErrorMessage(error)}`);
    });
    return true;
  }

  /**
   * One evaluation pass: age push heartbeats, fold in pull statuses, and
   * send what is due. Called on a 30s interval; a pass still waiting on a
   * slow webhook or store is joined, not doubled.
   */
  public static evaluate(atMs?: number): Promise<void> {
    evaluation ??= enqueue(() =>
      WatchdogService._evaluate(atMs ?? Date.now()),
    ).finally(() => {
      evaluation = null;
    });
    return evaluation;
  }

  private static async _evaluate(nowMs: number): Promise<void> {
    if (!WatchdogService.deps.isRegistryLoaded()) return;
    await WatchdogService._restore(nowMs);
    await WatchdogService._sendDue(nowMs, () =>
      WatchdogService._nextAlerts(nowMs, "pass"),
    );
    await WatchdogService._sendDue(nowMs, () =>
      WatchdogService._nextOfDay(nowMs),
    );
    await WatchdogService._persist();
  }

  /**
   * Send post after post until none is due, and save after each the webhook
   * took. Every one is written from the state as it is by then: what was due
   * before the last one went out may be over, or watched no longer.
   */
  private static async _sendDue(
    nowMs: number,
    nextPost: () => Post | null,
  ): Promise<void> {
    while (WatchdogService.deps.isRegistryLoaded()) {
      WatchdogService._reconcile(nowMs);
      const post = nextPost();
      // The rest is due again next pass; a webhook that refuses one
      // message is not worth a second try right away.
      if (!post || !(await WatchdogService._send(post.message))) return;
      post.taken();
      await WatchdogService._persist();
    }
  }

  /** Read the saved states back at the start, before the first pass is due. */
  public static restore(): Promise<void> {
    return enqueue(() => WatchdogService._restore(Date.now()));
  }

  /**
   * Finish what is under way and save. Call before Mongo closes; a webhook
   * that takes too long is left behind, its message due again next start.
   */
  public static async shutdown(): Promise<void> {
    await withTimeoutFallback(queue, SHUTDOWN_DRAIN_MS);
    await WatchdogService._persist();
  }

  /** Current state list, for the /watchdog route and portal UI. */
  public static getStates(): WatchdogState[] {
    return [...states.values()];
  }

  public static getState(id: string): WatchdogState | null {
    return states.get(id) || null;
  }

  /** Devices most of which failed together and that are not back yet, told or not. */
  public static getOpenOutages(): DeviceOutage[] {
    return [...outages.values()].filter((outage) => outage.phase !== "over");
  }

  /** Resolves when every heartbeat and pass so far was dealt with. */
  public static settled(): Promise<void> {
    return queue;
  }

  /** Test hook — forgets everything, as a restart does. */
  public static _resetForTests(): void {
    states.clear();
    outages.clear();
    savedRecords.clear();
    daily = newDailyProgress();
    restoredAtMs = null;
    evaluation = null;
    queue = Promise.resolve();
    heartbeats = [];
    WatchdogService.deps = defaultDeps;
  }

  private static _takeHeartbeats(): void {
    for (const { target, atMs, failure, note } of heartbeats) {
      const state = ensureState({ ...target, kind: "service", mode: "push" });
      // A /fail is still a sign of life, so the silence starts over
      state.lastHeartbeatAtMs = atMs;
      if (failure) {
        observeDown(state, atMs, failure);
      } else {
        observeUp(state, atMs);
        state.lastReason = note;
      }
    }
    heartbeats = [];
  }

  /** Bring the state in line with the registry and with what is observed now. */
  private static _reconcile(nowMs: number): void {
    const { deps } = WatchdogService;
    const liveIds = new Set<string>();
    WatchdogService._takeHeartbeats();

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
      const silentForMs = nowMs - silentFromMs;
      // Pushers that stop together run out of their grace up to a beat
      // apart; the first to do so waits for one that is late as well.
      if (state.status === "up")
        noteCheck(state, nowMs, silentForMs > deps.pushGraceMs / 2);
      if (silentForMs > deps.pushGraceMs) {
        observeDown(
          state,
          nowMs,
          `no heartbeat for ${formatDuration(nowMs - state.lastHeartbeatAtMs)}`,
          state.lastHeartbeatAtMs,
        );
      }
      // Fresh heartbeats turn it up in _takeHeartbeats.
    }

    for (const target of deps.getPullTargets()) {
      liveIds.add(target.id);
      const state = ensureState({ ...target, mode: "pull" });
      state.checkedAtMs = target.checkedAtMs ?? null;
      if (target.healthy === null) observeNothing(state, nowMs);
      else if (target.healthy) observeUp(state, nowMs, target.missedCheck);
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
  }

  /** As many of the alerts due now as one post holds. */
  private static _nextAlerts(
    nowMs: number,
    occasion: PlanOccasion,
  ): Post | null {
    const { deps } = WatchdogService;
    const current = [...states.values()];
    updateOutages(current, outages, deps, nowMs);
    const [first] = packLines(
      planAlerts(current, outages, deps, nowMs, occasion),
    );
    if (!first) return null;
    return {
      message: first.message,
      taken: () => {
        for (const alert of first.items) alert.delivered(nowMs);
      },
    };
  }

  private static _nextOfDay(nowMs: number): Post | null {
    // Before the store was read, the last message and the real start of an
    // outage are both unknown.
    if (restoredAtMs === null) return null;
    return nextDailyPost(daily, [...states.values()], {
      startedAtMs: restoredAtMs,
      nowMs,
    });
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
    if (restoredAtMs !== null) return;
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
          daily = record.progress;
        }
      }
      restoredAtMs = nowMs;
      logger.info(`[Watchdog] Read back ${records.length} saved states`);
    } catch (error: unknown) {
      logger.warn(
        `[Watchdog] Saved states not readable, alerting without them: ${getErrorMessage(error)}`,
      );
    }
  }

  private static async _persist(): Promise<void> {
    // Saving before the old states were read would overwrite them.
    if (restoredAtMs === null) return;
    const records = toRecords(states.values(), outages.values(), daily);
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
