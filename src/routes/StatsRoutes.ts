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
import { DiskNotMeasuredError } from "../wrappers/DockerErrors.ts";

const router = Router();

/** About what a first walk of the disk takes on a slow machine. */
const DISK_RETRY_AFTER_SECONDS = 30;

// A page that reads the figures keeps the collector at its short interval.
router.use((_req: Request, _res: Response, next: NextFunction) => {
  DockerStatsService.noteDemand();
  next();
});

router.get("/host", (_req: Request, res: Response) => {
  res.json({
    hosts: DockerStatsService.getHosts(),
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

// Asked by a page after an action, so that its next read shows the result.
router.post("/invalidate", async (_req: Request, res: Response) => {
  await DockerStatsService.renewLists();
  res.json({ ok: true });
});

function sendDiskUse(deviceId: string | undefined, res: Response): void {
  if (deviceId) {
    res.json(DockerStatsService.getSystemInfo(deviceId));
    return;
  }
  const { systems, failures } = DockerStatsService.getAllSystemInfo();
  // The array holds the devices that answered; the others are named here.
  if (failures.length > 0) {
    res.setHeader("X-Unread-Devices", encodeURIComponent(failures.join(" ")));
  }
  res.json(systems);
}

router.get("/system", (req: Request, res: Response) => {
  try {
    sendDiskUse(queryParam(req, "device"), res);
  } catch (error: unknown) {
    if (!(error instanceof DiskNotMeasuredError)) throw error;
    // Nothing has failed: every poll until then would log an error.
    res
      .status(503)
      .set("Retry-After", String(DISK_RETRY_AFTER_SECONDS))
      .json({ error: error.message });
  }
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
