/** The site's schedule for reminders (api/remind.ts): when it asks, and what if it cannot. */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { remind, worthAsking } from "../../../../api/remind.js";

const { crons } = JSON.parse(
  readFileSync(new URL("../../../../vercel.json", import.meta.url), "utf8"),
) as { crons: { path: string; schedule: string }[] };

describe("reminders on a schedule", () => {
  afterEach(() => vi.restoreAllMocks());

  // Vercel runs each job at some point in its hour, and in UTC all year round.
  it.each([
    ["winter", "2026-12-20"],
    ["summer", "2026-07-20"],
  ])("asks at 7 PM Central and in the morning, with a second try at each, in %s", (_, day) => {
    const hours = crons.map((c) => Number(c.schedule.split(" ")[1]));
    for (const minute of [":00", ":59"]) {
      const asked = hours
        .map((h) => new Date(`${day}T${String(h).padStart(2, "0")}${minute}:00Z`))
        .filter(worthAsking)
        .map((at) =>
          Number(
            at.toLocaleString("en-US", {
              timeZone: "America/Chicago",
              hour: "2-digit",
              hourCycle: "h23",
            }),
          ),
        );
      expect(asked.sort((a, b) => a - b)).toEqual([9, 10, 19, 20]);
    }
  });

  it("wakes nobody at any other hour", async () => {
    const fetcher = vi.fn();
    expect(await remind({ fetcher, now: new Date("2026-12-20T18:00:00Z") })).toBe("skipped");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("looks at restarting a server that does not answer, and only then", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = new Date("2026-12-21T01:10:00Z");
    const restart = vi.fn(async () => {});
    const up = vi.fn(async () => new Response("{}"));
    expect(await remind({ fetcher: up, now, restart })).toBe("asked");
    expect(restart).not.toHaveBeenCalled();
    const stuck = vi.fn(async () => new Response("", { status: 503 }));
    const pause = async () => {};
    expect(await remind({ fetcher: stuck, now, restart, pause })).toBe("unreachable");
    expect(restart).toHaveBeenCalledOnce();
  });

  it("asks again when Render refuses to wake the server the first time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const now = new Date("2026-12-24T15:30:00Z");
    const restart = vi.fn(async () => {});
    const pause = vi.fn(async () => {});
    const fetcher = vi
      .fn(async () => new Response("{}"))
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(new Response("", { status: 429 }));
    expect(await remind({ fetcher, now, restart, pause })).toBe("asked");
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(pause).toHaveBeenCalledTimes(2);
    expect(restart).not.toHaveBeenCalled();
  });
});
