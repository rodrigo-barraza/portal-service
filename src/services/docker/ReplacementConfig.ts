// ─── What a Replacement Container Keeps ─────────────────────
// Docker merges an image's defaults into the container it creates, and an
// inspect shows the sum. Copied onto another image, that sum would carry
// the newer build's environment, command and health check along. Compared
// with the image the container was made from, what differs is what the
// operator set; everything else is left out, so that Docker fills in the
// defaults of the image the replacement is made from.

import path from "node:path";
import { isDeepStrictEqual } from "node:util";

/** Docker's container and image `Config`; every field may be null. */
export type DockerConfig = Record<string, unknown>;

type StringMap = Record<string, unknown>;

export interface NetworkEndpoint {
  Aliases?: string[] | null;
  Links?: string[] | null;
  IPAMConfig?: Record<string, unknown> | null;
}

export interface OriginalContainer {
  Id: string;
  Config?: DockerConfig;
  HostConfig?: DockerConfig;
  Mounts?: Array<{
    Type?: string;
    Name?: string;
    Destination?: string;
    RW?: boolean;
  }> | null;
  NetworkSettings?: { Networks?: Record<string, NetworkEndpoint> | null };
}

// The image's own fields that hold one value each.
const SINGLE_VALUE_DEFAULTS = ["User", "WorkingDir", "StopSignal"];
const COMPOSE_IMAGE_LABEL = "com.docker.compose.image";

function mapOf(value: unknown): StringMap {
  return value && typeof value === "object" ? (value as StringMap) : {};
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  return typeof value === "object" && Object.keys(value).length === 0;
}

function isSame(first: unknown, second: unknown): boolean {
  return (
    (isEmpty(first) && isEmpty(second)) || isDeepStrictEqual(first, second)
  );
}

/** The entries of `own` that `defaults` does not hold with the same value. */
function withoutDefaults(own: unknown, defaults: unknown): StringMap {
  const inherited = mapOf(defaults);
  return Object.fromEntries(
    Object.entries(mapOf(own)).filter(
      ([key, value]) =>
        !Object.hasOwn(inherited, key) || !isSame(value, inherited[key]),
    ),
  );
}

function operatorEnvironment(own: unknown, defaults: unknown): string[] {
  const inherited = new Set((defaults as string[] | null) ?? []);
  return ((own as string[] | null) ?? []).filter(
    (variable) => !inherited.has(variable),
  );
}

/**
 * The part of a container's Config its operator set. A value equal to the
 * image's default cannot be told from it, and counts as the default.
 */
export function operatorConfig(
  container: DockerConfig,
  image: DockerConfig,
  publishedPorts: string[] = [],
): DockerConfig {
  const config: DockerConfig = { ...container };

  for (const field of SINGLE_VALUE_DEFAULTS) {
    if (isSame(config[field], image[field])) delete config[field];
  }

  // An image's command goes with its entrypoint: Docker takes the image's
  // only where the operator set neither.
  const ownEntrypoint = !isSame(container.Entrypoint, image.Entrypoint);
  if (!ownEntrypoint) delete config.Entrypoint;
  if (
    isSame(container.Cmd, image.Cmd) &&
    (!ownEntrypoint || isEmpty(container.Entrypoint))
  ) {
    delete config.Cmd;
  }

  config.Env = operatorEnvironment(container.Env, image.Env);
  config.Labels = withoutDefaults(container.Labels, image.Labels);
  config.Volumes = withoutDefaults(container.Volumes, image.Volumes);
  // Docker ignores a published port that is not exposed, and the other
  // image may not expose it.
  config.ExposedPorts = {
    ...withoutDefaults(container.ExposedPorts, image.ExposedPorts),
    ...Object.fromEntries(publishedPorts.map((port) => [port, {}])),
  };

  // Docker fills a health check field by field, so it is compared so too.
  const healthcheck = withoutDefaults(container.Healthcheck, image.Healthcheck);
  if (isEmpty(healthcheck)) delete config.Healthcheck;
  else config.Healthcheck = healthcheck;

  return config;
}

/** The part of a mount in HostConfig.Mounts that is read here. */
interface MountSpec {
  Type?: string;
  Source?: string;
  Target?: string;
}

/** As an inspect writes it: "/data/" and "/data" are one place. */
function destinationOf(target: string | undefined): string {
  const clean = path.posix.normalize(target ?? "");
  return clean.length > 1 ? clean.replace(/\/$/, "") : clean;
}

/**
 * The mounts of the original, each volume by the name it has. The settings
 * may ask for a volume without naming one, in three ways: a mount without a
 * source, a bind that is only a destination, a volume of the image or of
 * `-v /data`. Asked for again so, Docker would make a new and empty one.
 */
function mountsByName(original: OriginalContainer): {
  Binds: string[];
  Mounts?: MountSpec[];
} {
  const host = original.HostConfig ?? {};
  const volumes = new Map(
    (original.Mounts ?? [])
      .filter((mount) => mount.Type === "volume" && mount.Name)
      .map((mount) => [destinationOf(mount.Destination), mount]),
  );
  const placed = new Set<string>();

  const binds = ((host.Binds as string[] | null) ?? []).map((bind) => {
    const parts = bind.split(":");
    const destination = destinationOf(parts.length > 1 ? parts[1] : parts[0]);
    placed.add(destination);
    const name = volumes.get(destination)?.Name;
    return parts.length === 1 && name ? `${name}:${bind}` : bind;
  });
  const mounts = (host.Mounts as MountSpec[] | null)?.map((mount) => {
    const destination = destinationOf(mount.Target);
    placed.add(destination);
    const name = volumes.get(destination)?.Name;
    return mount.Type === "volume" && !mount.Source && name
      ? { ...mount, Source: name }
      : mount;
  });
  const others = [...volumes]
    .filter(([destination]) => !placed.has(destination))
    .map(
      ([destination, { Name, RW }]) =>
        `${Name}:${destination}${RW === false ? ":ro" : ""}`,
    );
  return {
    Binds: [...binds, ...others],
    ...(mounts && { Mounts: mounts }),
  };
}

export interface Replacement {
  /** Body for POST /containers/create. */
  payload: DockerConfig;
  /** Docker 24 takes one network at creation; the rest are connected after. */
  furtherNetworks: Array<[name: string, endpoint: NetworkEndpoint]>;
}

export function planReplacement(
  original: OriginalContainer,
  runningImage: DockerConfig,
  image: { tag: string; id: string },
): Replacement {
  const hostConfig = original.HostConfig ?? {};
  const networkMode = String(hostConfig.NetworkMode ?? "");
  const shortId = original.Id.slice(0, 12);

  const config = operatorConfig(
    original.Config ?? {},
    runningImage,
    Object.keys(mapOf(hostConfig.PortBindings)),
  );
  // Docker's default hostname is the container's own id.
  if (config.Hostname === shortId || networkMode.startsWith("container:")) {
    delete config.Hostname;
  }
  // Compose compares this label with the image to see what is up to date.
  const labels = mapOf(config.Labels);
  if (COMPOSE_IMAGE_LABEL in labels) {
    labels[COMPOSE_IMAGE_LABEL] = image.id;
  }

  // Creation-time fields only: the assigned address, endpoint id and MAC
  // belong to the original.
  const networks = Object.entries(original.NetworkSettings?.Networks ?? {}).map(
    ([name, endpoint]): [string, NetworkEndpoint] => [
      name,
      {
        Aliases: endpoint.Aliases?.filter((alias) => alias !== shortId),
        Links: endpoint.Links ?? undefined,
        IPAMConfig: endpoint.IPAMConfig ?? undefined,
      },
    ],
  );
  const first =
    networks.find(([name]) => name === networkMode) ?? networks.at(0);

  return {
    payload: {
      ...config,
      // By tag, since Docker lists a container under what it was made from.
      // Whoever creates it checks that the tag still meant this image.
      Image: image.tag,
      HostConfig: { ...hostConfig, ...mountsByName(original) },
      NetworkingConfig: {
        EndpointsConfig: first ? Object.fromEntries([first]) : {},
      },
    },
    furtherNetworks: networks.filter((network) => network !== first),
  };
}
