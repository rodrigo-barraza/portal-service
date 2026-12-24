// ─── Health Verdict ─────────────────────────────────────────
// Turns "did the address answer" into what is true of a registry entry.
// An answer alone is not enough: something else may hold the port, the
// entry's own container may be stopped, and an address may be one that
// only its own machine can reach. Pure — the registries hand in what
// they know (see HealthSurroundings).

import type { HealthContainer, HealthVerdict } from "../../types.ts";
import type { ContainerReading } from "./ContainerDirectory.ts";
import { probeErrorWords } from "./ProbeError.ts";

/** A registry entry, service or infrastructure, as a verdict sees it. */
export interface HealthSubject {
  id: string;
  name: string;
  kind: "service" | "infrastructure";
  projectType: string | null;
  url: string;
  /** Registry id of the device it belongs to. */
  device: string;
  dockerProject: string | null;
  watchdog: string | null;
  /** Asked through a client this service configures, so its registered address decides nothing. */
  hasOwnClient: boolean;
  /** Why this service has no way to check it, whatever its address; null when it has one. */
  uncheckable: string | null;
}

export interface ProbeOutcome {
  healthy: boolean;
  error: string | null;
  checkedAt: string | null;
}

export interface HealthSurroundings {
  containers: ReadonlyMap<string, ContainerReading[]>;
  /** Devices whose Docker hasn't been read for a while: their containers may be otherwise by now. */
  staleDevices: ReadonlySet<string>;
  subjects: HealthSubject[];
  /** The device this process runs on, when it is a registered one. */
  localDevice: string | null;
  deviceName: (deviceId: string) => string;
  /** Which device a hostname belongs to; null when none is registered with it. */
  deviceOfHost: (hostname: string) => string | null;
}

/** Whose response an address gave back, an answer or a failure. */
export interface ResponseOrigin {
  /** "nobody": what is there now hadn't come yet when the address was asked. */
  by: "own" | "other" | "undecided" | "nobody";
  /** The entry's container: null when it has none, undefined when its Docker can't tell. */
  containerId: string | null | undefined;
}

export interface HealthJudgement extends HealthVerdict {
  /** Whether what its address gave back can be shown as the entry's own. */
  isOwnResponse: boolean;
  origin: ResponseOrigin;
}

interface Address {
  device: string | null;
  port: number;
}

export const RUNNING = "running";

export function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "[::1]" ||
    hostname.startsWith("127.")
  );
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Why an entry is never probed at all, or null when it is. */
export function notProbedReason(
  subject: HealthSubject,
  surroundings: Pick<HealthSurroundings, "localDevice" | "deviceName">,
): string | null {
  if (subject.hasOwnClient) return subject.uncheckable;
  if (!subject.url) {
    const type = subject.projectType?.toLowerCase();
    if (type === "library" || type === "kit" || type === "tool")
      return `A ${type}: nothing of it runs on its own, so there is nothing to check`;
    return "It has no registered address, so it can't be checked";
  }

  const url = parseUrl(subject.url);
  if (!url) return "Its registered address isn't a valid URL";
  if (
    isLoopbackHost(url.hostname) &&
    subject.device !== surroundings.localDevice
  ) {
    return `Its address is localhost, which only ${surroundings.deviceName(subject.device)} itself can reach`;
  }
  return subject.uncheckable;
}

function addressOf(
  subject: HealthSubject,
  surroundings: HealthSurroundings,
): Address | null {
  const url = parseUrl(subject.url);
  if (!url) return null;
  return {
    device: isLoopbackHost(url.hostname)
      ? subject.device
      : surroundings.deviceOfHost(url.hostname),
    port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
  };
}

function publisherOf(
  address: Address,
  surroundings: HealthSurroundings,
): ContainerReading | null {
  const onDevice = address.device
    ? surroundings.containers.get(address.device)
    : undefined;
  return (
    onDevice?.find(
      (container) =>
        // Docker lists a stopped container's ports too
        container.state === RUNNING &&
        container.ports.some((port) => port.publicPort === address.port),
    ) ?? null
  );
}

/** On the host's own network, or in another container's, it lists no ports of its own. */
function publishesNothing(container: ContainerReading): boolean {
  return container.ports.every((port) => !port.publicPort);
}

function registeredOwner(
  container: ContainerReading,
  surroundings: HealthSurroundings,
): HealthSubject | null {
  return (
    surroundings.subjects.find(
      (subject) =>
        subject.dockerProject === container.name &&
        subject.device === container.device,
    ) ?? null
  );
}

/**
 * The entry's own container, on its own device. Infrastructure registers
 * no container name, so there it is the one named after the entry, else
 * whatever publishes its port and belongs to no registered project.
 */
export function findOwnContainer(
  subject: HealthSubject,
  surroundings: HealthSurroundings,
): ContainerReading | null {
  const onDevice = surroundings.containers.get(subject.device);
  if (!onDevice) return null;

  const ownName =
    subject.dockerProject ??
    (subject.kind === "infrastructure" ? subject.id : null);
  const named = onDevice.find((container) => container.name === ownName);
  if (named || subject.kind === "service") return named ?? null;

  const address = addressOf(subject, surroundings);
  if (address?.device !== subject.device) return null;
  const publisher = publisherOf(address, surroundings);
  return publisher && !registeredOwner(publisher, surroundings)
    ? publisher
    : null;
}

type Occupant = { name: string } | "undecided" | null;

/** Who is really at the entry's address, when it isn't the entry itself. */
function findOccupant(
  subject: HealthSubject,
  own: ContainerReading | null,
  surroundings: HealthSurroundings,
): Occupant {
  // Nobody else speaks its protocol and takes its credentials
  if (subject.hasOwnClient) return null;
  const address = addressOf(subject, surroundings);
  if (!address?.device) return null;
  const isOwnRunning = own?.state === RUNNING && own.device === address.device;

  const publisher = publisherOf(address, surroundings);
  if (publisher) {
    if (publisher === own || publisher.name === subject.id) return null;
    const owner = registeredOwner(publisher, surroundings);
    // A container that lives in another's network (a VPN's, a proxy's) is
    // reached through the ports of that one.
    if (!owner && isOwnRunning && publishesNothing(own)) return null;
    return { name: owner?.name ?? publisher.name };
  }
  if (isOwnRunning) return null;

  // A container on the host's own network publishes no port, so two entries
  // registered at one address are compared by whose container runs.
  const sharing = surroundings.subjects.filter((other) => {
    if (other.id === subject.id && other.kind === subject.kind) return false;
    const otherAddress = addressOf(other, surroundings);
    return (
      otherAddress?.device === address.device &&
      otherAddress.port === address.port
    );
  });
  if (sharing.length === 0) return null;
  const running = sharing.find((other) => {
    const container = findOwnContainer(other, surroundings);
    return container?.state === RUNNING && publishesNothing(container);
  });
  return running ? { name: running.name } : "undecided";
}

/** "Exited (0) 6 weeks ago" → "Its container stopped 6 weeks ago (exit code 0)". */
function stoppedContainerWords(container: ContainerReading): string {
  switch (container.state) {
    case "created":
      return "Its container was created but never started";
    case "paused":
      return "Its container is paused";
    case "restarting":
      return "Its container keeps restarting";
  }
  if (container.lifecycle?.oomKilled)
    return "Its container ran out of memory and was stopped";
  const exited = /^Exited \((\d+)\) (.+ ago)$/.exec(container.status);
  if (!exited) return "Its container is stopped";
  const [, exitCode, when] = exited;
  return `Its container stopped ${when.charAt(0).toLowerCase()}${when.slice(1)} (exit code ${exitCode})`;
}

function toHealthContainer(
  container: ContainerReading | null,
  { staleDevices }: HealthSurroundings,
): HealthContainer | null {
  if (!container) return null;
  // "Up 2 days (healthy)": the list has the health check's result before the
  // inspect that `lifecycle` comes from
  const healthInStatus = /\((healthy|unhealthy|health: starting)\)/.exec(
    container.status,
  );
  return {
    name: container.name,
    device: container.device,
    state: container.state,
    status: container.status,
    health:
      container.lifecycle?.health ??
      healthInStatus?.[1].replace("health: ", "") ??
      null,
    startedAt: container.lifecycle?.startedAt ?? null,
    finishedAt: container.lifecycle?.finishedAt ?? null,
    exitCode: container.lifecycle?.exitCode ?? null,
    protected: container.protected,
    stale: staleDevices.has(container.device),
  };
}

/** The verdict, taking every container reading at its word. */
function judgeBy(
  subject: HealthSubject,
  probe: ProbeOutcome | null,
  surroundings: HealthSurroundings,
): HealthJudgement {
  const own = findOwnContainer(subject, surroundings);
  const container = toHealthContainer(own, surroundings);
  const containerId = surroundings.containers.has(subject.device)
    ? (own?.id ?? null)
    : undefined;
  const verdict = (
    status: HealthVerdict["status"],
    statusReason: string | null,
    by: ResponseOrigin["by"] = "other",
    isOwnResponse = by === "own",
  ): HealthJudgement => ({
    status,
    statusReason,
    container,
    isOwnResponse,
    origin: { by, containerId },
  });

  const neverProbed = notProbedReason(subject, surroundings);
  if (neverProbed) return verdict("unmonitored", neverProbed);
  if (!probe?.checkedAt) return verdict("unknown", "Not checked yet");

  // Without a container, nothing says the entry should be running at all.
  const deployed = Boolean(subject.dockerProject) || own !== null;

  const occupant = findOccupant(subject, own, surroundings);

  // It can't have answered, so whatever came back is something else's. But
  // one that keeps restarting fails by itself, seen running or not.
  if (own && own.state !== RUNNING)
    return verdict(
      "down",
      stoppedContainerWords(own),
      own.state === "restarting" && !occupant ? "own" : "other",
      false,
    );

  // Whether the address works or fails, it says nothing about an entry
  // that isn't the one behind it.
  if (occupant && occupant !== "undecided")
    return verdict(
      deployed ? "down" : "unmonitored",
      `${occupant.name} runs at its address, so nothing is known about ${subject.name} itself`,
    );

  if (probe.healthy) {
    if (occupant === "undecided")
      return verdict(
        "unknown",
        "Something answers, but another project is registered at the same address and we can't tell which one it is",
        "undecided",
      );
    if (probe.error)
      return verdict(
        "healthy",
        "It missed its last check and is being checked again",
        "own",
      );
    return verdict(
      "healthy",
      container?.health === "unhealthy"
        ? "It answers, but its container's own health check fails"
        : null,
      "own",
    );
  }

  const failure = probeErrorWords(probe.error);
  // One that is deployed is down either way: it fails there, or isn't there
  if (occupant === "undecided")
    return verdict(
      deployed ? "down" : "unknown",
      `Another project is registered at the same address, and we can't tell which one fails there: ${failure}`,
      "undecided",
    );
  if (subject.watchdog === "off" && !deployed)
    return verdict(
      "unmonitored",
      `${capitalize(failure)}. Its alerts are off, so it may simply not be started`,
      "own",
    );
  return verdict(
    "down",
    own && !container?.stale
      ? `Its container runs, but ${failure}`
      : capitalize(failure),
    "own",
  );
}

/** The one place that decides an entry's status and says why. */
export function judgeHealth(
  subject: HealthSubject,
  probe: ProbeOutcome | null,
  surroundings: HealthSurroundings,
): HealthJudgement {
  const judgement = judgeBy(subject, probe, surroundings);
  const { containers, staleDevices } = surroundings;
  const hasAnswered = probe?.healthy && !probe.error;
  if (!hasAnswered || judgement.status === "healthy" || staleDevices.size === 0)
    return judgement;

  // It answered just now. What Docker said a while ago doesn't outweigh that.
  const current = judgeBy(subject, probe, {
    ...surroundings,
    containers: new Map(
      [...containers].filter(([device]) => !staleDevices.has(device)),
    ),
  });
  const { container } = judgement;
  const isStoppedByOldWord =
    current.status === "healthy" && container && container.state !== RUNNING;
  return {
    ...current,
    container,
    statusReason: isStoppedByOldWord
      ? "It answers. Docker last reported its container as stopped, and hasn't been read since"
      : current.statusReason,
  };
}
