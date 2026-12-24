// ─── What a Replacement Container Keeps ─────────────────────
// Docker merges an image's defaults into the container it creates, and an
// inspect shows the sum. Copied onto another image, that sum would carry
// the newer build's environment, command and health check along. Compared
// with the image the container was made from, what differs is what the
// operator set; everything else is left out, so that Docker fills in the
// defaults of the image the replacement is made from.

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

/** Volumes Docker made for the original without a name in its HostConfig. */
function unnamedVolumes(original: OriginalContainer): string[] {
  const host = original.HostConfig ?? {};
  const bound = new Set([
    ...((host.Binds as string[] | null) ?? []).map(
      (bind) => bind.split(":")[1],
    ),
    ...((host.Mounts as Array<{ Target?: string }> | null) ?? []).map(
      (mount) => mount.Target,
    ),
  ]);
  return (original.Mounts ?? [])
    .filter(
      (mount) =>
        mount.Type === "volume" && mount.Name && !bound.has(mount.Destination),
    )
    .map(
      (mount) =>
        `${mount.Name}:${mount.Destination}${mount.RW === false ? ":ro" : ""}`,
    );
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
  target: { tag: string; imageId: string },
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
    labels[COMPOSE_IMAGE_LABEL] = target.imageId;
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
      Image: target.tag,
      HostConfig: {
        ...hostConfig,
        Binds: [
          ...((hostConfig.Binds as string[] | null) ?? []),
          ...unnamedVolumes(original),
        ],
      },
      NetworkingConfig: {
        EndpointsConfig: first ? Object.fromEntries([first]) : {},
      },
    },
    furtherNetworks: networks.filter((network) => network !== first),
  };
}
