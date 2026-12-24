// ─── Stats Route ────────────────────────────────────────────
// The machines and their containers (live, ring-buffer history, persisted
// metrics), Docker's disk usage, and object-store totals.

import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import DockerStatsService from "../services/DockerStatsService.ts";
import MinioService from "../services/MinioService.ts";
import ContainerMetricsService from "../services/ContainerMetricsService.ts";
import { queryParam } from "../utils/http.ts";

const router = Router();

// A page that reads the figures keeps the collector at its short interval.
router.use((_req: Request, _res: Response, next: NextFunction) => {
  DockerStatsService.noteDemand();
  next();
});

router.get("/host", async (_req: Request, res: Response) => {
  res.json({
    hosts: await DockerStatsService.getHosts(),
    fetchedAt: new Date().toISOString(),
  });
});

router.get("/containers", async (req: Request, res: Response) => {
  const deviceId = queryParam(req, "device");
  const containers = await DockerStatsService.getAll(deviceId);
  res.json({
    containers,
    devices: DockerStatsService.getDeviceReadings(deviceId),
    fetchedAt: new Date().toISOString(),
  });
});

router.get("/containers/history", (req: Request, res: Response) => {
  const history = DockerStatsService.getHistory(queryParam(req, "device"));
  const samples = Object.values(history).reduce(
    (sum, buffer) => sum + buffer.length,
    0,
  );
  res.json({ history, samples });
});

router.get("/containers/metrics", async (req: Request, res: Response) => {
  const limit = queryParam(req, "limit");
  res.json(
    await ContainerMetricsService.getHistory({
      container: queryParam(req, "container"),
      device: queryParam(req, "device"),
      range: queryParam(req, "range") ?? "1h",
      limit: limit ? Number.parseInt(limit, 10) : undefined,
    }),
  );
});

router.post("/invalidate", (_req: Request, res: Response) => {
  DockerStatsService.expireLists();
  res.json({ ok: true });
});

router.get("/system", async (req: Request, res: Response) => {
  const deviceId = queryParam(req, "device");
  if (deviceId) {
    res.json(await DockerStatsService.getSystemInfo(deviceId));
    return;
  }
  const { systems, failures } = await DockerStatsService.getAllSystemInfo();
  // The array holds the devices that answered; the others are named here.
  if (failures.length > 0) {
    res.setHeader("X-Unread-Devices", encodeURIComponent(failures.join(" ")));
  }
  res.json(systems);
});

router.get("/storage", async (_req: Request, res: Response) => {
  const buckets = await MinioService.listBuckets();
  const totalObjects = buckets.reduce(
    (sum, bucket) => sum + bucket.objectCount,
    0,
  );
  const totalSize = buckets.reduce((sum, bucket) => sum + bucket.totalSize, 0);
  res.json({
    buckets,
    totalObjects,
    totalSize,
    fetchedAt: new Date().toISOString(),
  });
});

export default router;
