// ── A small Docker 24 in memory ──
// Containers by name or id, tags → image ids, and the rules of the real
// engine that a rollback leans on: an image's defaults are merged into the
// container it makes, only one network is taken at creation, a name is
// held by one container, an image goes with its last tag. Tests put it in
// DockerClient's place.

import type { DockerResponse } from "../../../wrappers/DockerClient.ts";
import {
  DockerStatusError,
  DockerTimeoutError,
} from "../../../wrappers/DockerErrors.ts";

type Config = Record<string, unknown>;

export interface FakeContainer {
  id: string;
  name: string;
  /** Image id. */
  image: string;
  running: boolean;
  config: Config;
  hostConfig: Config;
  networks: Record<string, Config>;
  mounts?: Config[];
  /** Counts the starts; a stop leaves it as it is. */
  starts: number;
  /** Without one, a container with a health check passes it at once. */
  health?: string;
  exitCode?: number;
  restartCount?: number;
}

export interface FakeImage {
  config: Config;
  /** What a container of this image does right after it starts. */
  onStart?: (container: FakeContainer) => void;
}

/** What a call runs into: a 500, or no answer before or after it took effect. */
export type FakeFailure = "status" | "timeout" | "timeout-after";

function reply(statusCode: number, body: unknown = ""): DockerResponse {
  return {
    statusCode,
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

function mergeDefaults(own: Config, image: Config): Config {
  const keyOf = (variable: string) => variable.split("=")[0];
  const environment = [...((own.Env as string[]) ?? [])];
  const known = new Set(environment.map(keyOf));
  for (const variable of (image.Env as string[]) ?? []) {
    if (!known.has(keyOf(variable))) environment.push(variable);
  }
  const maps = Object.fromEntries(
    ["Labels", "ExposedPorts", "Volumes"].map((field) => [
      field,
      { ...(image[field] as Config), ...(own[field] as Config) },
    ]),
  );
  return { ...image, ...own, ...maps, Env: environment };
}

export class FakeDockerEngine {
  public images = new Map<string, FakeImage>();
  public tags = new Map<string, string>();
  public containers: FakeContainer[] = [];
  /** "POST /containers/:ref/start" or an exact path → how it fails. */
  public failures: Record<string, FakeFailure> = {};
  public calls: string[] = [];
  /** Runs before each call: what somebody else does meanwhile. */
  public before: (call: string) => void | Promise<void> = () => {};
  private nextId = 1;

  public reset(): void {
    this.images = new Map();
    this.tags = new Map();
    this.containers = [];
    this.failures = {};
    this.calls = [];
    this.before = () => {};
    this.nextId = 1;
  }

  public add(
    container: Partial<FakeContainer> & Pick<FakeContainer, "name" | "image">,
  ): FakeContainer {
    const added: FakeContainer = {
      id: String(this.nextId++).padStart(4, "0").repeat(16),
      running: true,
      config: mergeDefaults({}, this.images.get(container.image)?.config ?? {}),
      hostConfig: {},
      networks: {},
      starts: 1,
      ...container,
    };
    this.containers.push(added);
    return added;
  }

  public find(reference: string): FakeContainer | undefined {
    return this.containers.find(
      ({ id, name }) => name === reference || id.startsWith(reference),
    );
  }

  public request = async (
    _device: unknown,
    method: string,
    requestPath: string,
    options: { body?: unknown } = {},
  ): Promise<DockerResponse> => {
    const url = new URL(requestPath, "http://docker");
    const call = `${method} ${url.pathname}`;
    const route = call.replace(
      /\/(containers|images|networks)\/[^/]+\//,
      "/$1/:ref/",
    );
    this.calls.push(call);
    await this.before(call);

    const failure = this.failures[call] ?? this.failures[route];
    if (failure === "timeout") throw new DockerTimeoutError(30_000);
    if (failure === "status") {
      return reply(500, { message: `injected failure of ${route}` });
    }
    const answer = this.answer(method, url, options.body as Config);
    if (failure === "timeout-after") throw new DockerTimeoutError(30_000);
    return answer;
  };

  public getJson = async (device: unknown, requestPath: string) => {
    const { statusCode, body } = await this.request(device, "GET", requestPath);
    if (statusCode !== 200) throw new DockerStatusError(statusCode, body);
    return JSON.parse(body);
  };

  private answer(method: string, url: URL, body: Config): DockerResponse {
    const [kind, reference, verb = ""] = url.pathname
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent);
    if (kind === "images") {
      return method === "DELETE"
        ? this.untag(reference)
        : this.answerImage(reference, verb, url);
    }
    if (kind === "networks") {
      const container = this.find(String(body.Container));
      if (!container) return reply(404, { message: "No such container" });
      container.networks[reference] = body.EndpointConfig as Config;
      return reply(200);
    }
    if (reference === "create") {
      return this.create(url.searchParams.get("name")!, body);
    }
    const container = this.find(reference);
    if (!container) {
      return reply(404, { message: `No such container: ${reference}` });
    }
    return this.answerContainer(container, `${method} ${verb}`, url);
  }

  private answerImage(reference: string, verb: string, url: URL) {
    const id = this.images.has(reference)
      ? reference
      : this.tags.get(reference);
    if (!id) return reply(404, { message: "No such image" });
    if (verb === "tag") {
      const { searchParams } = url;
      this.tags.set(
        `${searchParams.get("repo")}:${searchParams.get("tag")}`,
        id,
      );
      return reply(201);
    }
    return reply(200, {
      Id: id,
      RepoTags: this.tagsOf(id),
      Created: "2026-09-01T00:00:00Z",
      Size: 10,
      Config: this.images.get(id)?.config,
    });
  }

  private tagsOf(imageId: string): string[] {
    return [...this.tags]
      .filter(([, id]) => id === imageId)
      .map(([tag]) => tag);
  }

  private untag(tag: string): DockerResponse {
    const id = this.tags.get(tag);
    if (!id) return reply(404, { message: "No such image" });
    this.tags.delete(tag);
    if (this.tagsOf(id).length === 0) this.images.delete(id);
    return reply(200, []);
  }

  private create(name: string, body: Config): DockerResponse {
    if (this.find(name)) return reply(409, { message: "name in use" });
    const wanted = String(body.Image);
    const image = this.images.has(wanted) ? wanted : this.tags.get(wanted);
    if (!image) return reply(404, { message: "No such image" });
    const { HostConfig, NetworkingConfig, ...own } = body;
    const networks = (NetworkingConfig as Config).EndpointsConfig as Record<
      string,
      Config
    >;
    if (Object.keys(networks).length > 1) {
      return reply(500, {
        message: "Container cannot be connected to network endpoints",
      });
    }
    const { id } = this.add({
      name,
      image,
      running: false,
      config: mergeDefaults(own, this.images.get(image)!.config),
      hostConfig: HostConfig as Config,
      networks: { ...networks },
    });
    return reply(201, { Id: id });
  }

  private answerContainer(
    container: FakeContainer,
    action: string,
    url: URL,
  ): DockerResponse {
    switch (action) {
      case "POST stop":
        if (!container.running) return reply(304);
        container.running = false;
        return reply(204);
      case "POST start":
        if (container.running) return reply(304);
        container.running = true;
        container.starts++;
        this.images.get(container.image)?.onStart?.(container);
        return reply(204);
      case "POST restart":
        container.running = true;
        container.starts++;
        return reply(204);
      case "POST rename": {
        const name = url.searchParams.get("name")!;
        if (this.find(name)) return reply(409, { message: "name in use" });
        container.name = name;
        return reply(204);
      }
      case "DELETE ":
        this.containers.splice(this.containers.indexOf(container), 1);
        return reply(204);
      case "GET json":
        return reply(200, {
          Id: container.id,
          Name: `/${container.name}`,
          Image: container.image,
          RestartCount: container.restartCount ?? 0,
          State: {
            Running: container.running,
            StartedAt: new Date(container.starts * 1000).toISOString(),
            ExitCode: container.exitCode ?? 0,
            Health: container.config.Healthcheck
              ? { Status: container.health ?? "healthy" }
              : null,
          },
          Config: container.config,
          HostConfig: container.hostConfig,
          Mounts: container.mounts ?? [],
          NetworkSettings: { Networks: container.networks },
        });
      default:
        return reply(400);
    }
  }
}

export const engine = new FakeDockerEngine();

/** What `vi.mock` puts in the place of wrappers/DockerClient.ts. */
export const fakeDockerModule = {
  DockerClient: {
    dockerRequest: engine.request,
    dockerGetJson: engine.getJson,
  },
};

export const fakeDevice = {
  name: "NAS",
  type: "NAS",
  hostname: "",
  os: "",
  sshAlias: null,
  dockerBin: null,
  dockerApi: "unix:///var/run/docker.sock",
  notes: "",
};
