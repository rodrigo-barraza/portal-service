// ─── Devices Route ──────────────────────────────────────────

import { Router, type Request, type Response } from "express";
import { DEVICES, PROJECTS, INFRASTRUCTURE } from "../config.ts";
import type { DeviceSpecs, HealthVerdict } from "../types.ts";
import ServiceRegistryService from "../services/ServiceRegistryService.ts";
import InfrastructureRegistryService from "../services/InfrastructureRegistryService.ts";
import DockerStatsService from "../services/DockerStatsService.ts";
import { refreshContainers } from "../services/health/ContainerDirectory.ts";
import type { ProbeFields } from "../services/health/ProbeRecord.ts";

const router = Router();

function extractPort(url: string | null | undefined): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.port ? Number(parsed.port) : null;
  } catch {
    return null;
  }
}

/** What the registry's verdict and last check say of an entry on a device. */
function healthOf(entry: (HealthVerdict & ProbeFields) | undefined) {
  return {
    status: entry?.status ?? "unknown",
    statusReason: entry?.statusReason ?? null,
    container: entry?.container ?? null,
    healthy: entry?.healthy ?? false,
    responseTimeMs: entry?.responseTimeMs ?? null,
    error: entry?.error ?? null,
    checkedAt: entry?.checkedAt ?? null,
  };
}

router.get("/", async (_req: Request, res: Response) => {
  // Live hardware specs from each device's Docker Engine — cached, and
  // absent (null) for devices without a reachable Docker API.
  let specsByDevice: Record<string, DeviceSpecs> = {};
  try {
    specsByDevice = await DockerStatsService.getDeviceSpecs();
  } catch {
    // Specs are best-effort decoration — the device list must never fail on them.
  }

  // The same answer as /services: a container seen to have stopped since the
  // last health round shows as stopped now.
  await refreshContainers();
  const serviceStatusById = new Map(
    ServiceRegistryService.list().map((status) => [status.id, status]),
  );
  const infraStatusById = new Map(
    InfrastructureRegistryService.list().map((status) => [status.id, status]),
  );

  const devices = Object.entries(DEVICES).map(([deviceId, device]) => {
    const hostedServices = Object.entries(PROJECTS)
      .filter(([, service]) => service.device === deviceId)
      .map(([serviceId, service]) => {
        return {
          id: serviceId,
          name: service.name,
          url: service.url,
          port: extractPort(service.url),
          environment: service.environment,
          visibility: service.visibility,
          dockerProject: service.dockerProject || null,
          deployTier: service.deployTier ?? null,
          ...healthOf(serviceStatusById.get(serviceId)),
        };
      });

    const hostedInfra = Object.entries(INFRASTRUCTURE)
      .filter(([, infra]) => infra.device === deviceId)
      .map(([infraId, infra]) => {
        const status = infraStatusById.get(infraId);
        return {
          id: infraId,
          name: infra.name,
          type: infra.type,
          projectType: infra.projectType || null,
          url: infra.url,
          port: infra.port,
          environment: infra.environment,
          visibility: infra.visibility,
          ...healthOf(status),
          metadata: status?.metadata ?? null,
          isInfrastructure: true,
        };
      });

    const hostedCount = hostedServices.length + hostedInfra.length;
    const healthyCount = [...hostedServices, ...hostedInfra].filter(
      (item) => item.healthy,
    ).length;

    // Descriptive fields only — the Docker Engine endpoint (an
    // unauthenticated tcp:// socket for remote hosts), docker binary path
    // and SSH alias stay server-side; this API is public.
    return {
      id: deviceId,
      name: device.name,
      type: device.type,
      hostname: device.hostname,
      os: device.os,
      notes: device.notes,
      specs: specsByDevice[deviceId] ?? null,
      services: hostedServices,
      infrastructure: hostedInfra,
      serviceCount: hostedCount,
      healthyCount,
    };
  });

  res.json({ devices });
});

export default router;
