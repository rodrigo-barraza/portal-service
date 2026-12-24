import { describe, expect, it } from "vitest";
import { operatorConfig, planReplacement } from "../ReplacementConfig.ts";

const IMAGE = { tag: "notes:latest", id: "sha256:0ld" };
const volume = (Name: string, Destination: string, RW = true) => ({
  Type: "volume",
  Name,
  Destination,
  RW,
});

describe("operatorConfig", () => {
  it("leaves out what the container only had from its image", () => {
    const image = {
      User: "app",
      WorkingDir: "/app",
      StopSignal: "SIGINT",
      Entrypoint: ["docker-entrypoint.sh"],
      Cmd: ["node", "new.js"],
      Volumes: { "/cache": {} },
    };
    const config = operatorConfig({ ...image, Tty: false }, image);
    expect(config).toEqual({
      Tty: false,
      Env: [],
      Labels: {},
      Volumes: {},
      ExposedPorts: {},
    });
  });

  it("keeps an environment variable the operator gave another value", () => {
    const { Env } = operatorConfig(
      { Env: ["LOG_LEVEL=debug", "PORT=1"] },
      { Env: ["LOG_LEVEL=info", "PORT=1"] },
    );
    expect(Env).toEqual(["LOG_LEVEL=debug"]);
  });

  it("keeps the command that goes with the operator's own entrypoint", () => {
    const config = operatorConfig(
      { Entrypoint: ["sh", "-c"], Cmd: ["run"] },
      { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["run"] },
    );
    expect(config).toMatchObject({ Entrypoint: ["sh", "-c"], Cmd: ["run"] });
  });

  it("keeps the operator's command on the image's entrypoint", () => {
    const config = operatorConfig(
      { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["worker"] },
      { Entrypoint: ["docker-entrypoint.sh"], Cmd: ["server"] },
    );
    expect(config.Cmd).toEqual(["worker"]);
    expect(config).not.toHaveProperty("Entrypoint");
  });

  it("keeps the part of a health check that is the operator's", () => {
    const { Healthcheck } = operatorConfig(
      { Healthcheck: { Test: ["CMD", "image"], Interval: 60 } },
      { Healthcheck: { Test: ["CMD", "image"], Interval: 30 } },
    );
    expect(Healthcheck).toEqual({ Interval: 60 });
  });
});

describe("planReplacement", () => {
  it("creates from the tag, so that Docker lists it under a name", () => {
    const original = { Id: "a".repeat(64), Config: { Image: "sha256:0ff" } };
    expect(planReplacement(original, {}, IMAGE).payload.Image).toBe(IMAGE.tag);
  });

  it("asks for each volume by its name, and once", () => {
    const { payload } = planReplacement(
      {
        Id: "a".repeat(64),
        HostConfig: {
          Binds: ["/cache", "named:/named:ro"],
          Mounts: [
            { Type: "volume", Target: "/data/", ReadOnly: true },
            { Type: "volume", Source: "chosen", Target: "/chosen" },
            { Type: "tmpfs", Target: "/tmp" },
          ],
        },
        Mounts: [
          volume("c0ffee", "/cache"),
          volume("named", "/named", false),
          volume("f00d", "/data", false),
          volume("chosen", "/chosen"),
          volume("beef", "/of-the-image", false),
        ],
      },
      {},
      IMAGE,
    );
    expect(payload.HostConfig).toEqual({
      Binds: ["c0ffee:/cache", "named:/named:ro", "beef:/of-the-image:ro"],
      Mounts: [
        { Type: "volume", Target: "/data/", ReadOnly: true, Source: "f00d" },
        { Type: "volume", Source: "chosen", Target: "/chosen" },
        { Type: "tmpfs", Target: "/tmp" },
      ],
    });
  });

  it("carries over a volume that has no name in the settings", () => {
    const { payload } = planReplacement(
      {
        Id: "a".repeat(64),
        HostConfig: { Binds: ["/etc/localtime:/etc/localtime:ro"] },
        Mounts: [
          { Type: "bind", Destination: "/etc/localtime" },
          { Type: "volume", Name: "f00d", Destination: "/data", RW: true },
        ],
      },
      {},
      IMAGE,
    );
    expect(payload.HostConfig).toEqual({
      Binds: ["/etc/localtime:/etc/localtime:ro", "f00d:/data"],
    });
  });

  it("keeps a hostname somebody chose, but not Docker's own", () => {
    const hostname = (Hostname: string, NetworkMode = "bridge") =>
      planReplacement(
        {
          Id: "a".repeat(64),
          Config: { Hostname },
          HostConfig: { NetworkMode },
        },
        {},
        IMAGE,
      ).payload.Hostname;
    expect(hostname("notes")).toBe("notes");
    expect(hostname("a".repeat(12))).toBeUndefined();
    expect(hostname("notes", "container:vpn")).toBeUndefined();
  });

  it("creates on the container's main network and names the others", () => {
    const { payload, furtherNetworks } = planReplacement(
      {
        Id: "a".repeat(64),
        HostConfig: { NetworkMode: "main" },
        NetworkSettings: {
          Networks: { extra: { Aliases: ["x"] }, main: { Aliases: null } },
        },
      },
      {},
      IMAGE,
    );
    expect(payload.NetworkingConfig).toEqual({ EndpointsConfig: { main: {} } });
    expect(furtherNetworks).toEqual([["extra", { Aliases: ["x"] }]]);
  });
});
