import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmingUrl, sendToDiscord } from "../WatchdogWebhook.ts";

const HOOK = "https://discord.example/api/webhooks/1/token";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sendToDiscord", () => {
  it("asks Discord to answer only once the message is saved", async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: "1" }));
    vi.stubGlobal("fetch", fetchMock);
    await sendToDiscord("hello", HOOK);
    expect(fetchMock).toHaveBeenCalledWith(
      `${HOOK}?wait=true`,
      expect.objectContaining({ body: JSON.stringify({ content: "hello" }) }),
    );
  });

  it("keeps the webhook's own query", () => {
    expect(confirmingUrl(`${HOOK}?thread_id=7&wait=false`)).toBe(
      `${HOOK}?thread_id=7&wait=true`,
    );
  });

  it("is refused by anything but a success", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 429 }));
    await expect(sendToDiscord("hello", HOOK)).rejects.toThrow("HTTP 429");
  });

  it("calls nobody without a webhook", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await sendToDiscord("hello", "");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
