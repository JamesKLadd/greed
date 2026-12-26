/**
 * Recovering from a server Render failed to wake.
 *
 * Both halves together: what counts as stuck (api/wake-server.ts, which can
 * start a redeploy and so has to be sure), and what the game does about it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const HOOK = "https://hook.invalid/deploy";
const stuck = () =>
  new Response("", { status: 503, headers: { "x-render-routing": "hibernate-wake-error" } });
const ok = () => new Response("Greed server OK");

describe("deciding to restart the server", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  /** Health answers in order (the last repeats); counts deploys asked for. */
  async function setup(...health: (() => Response)[]) {
    const { recover } = await import("../../../../api/wake-server.js");
    const seen = { deploys: 0, probes: 0 };
    let hookStatus = 200;
    const fetcher = (async (url: string) => {
      if (url === HOOK) {
        seen.deploys += 1;
        return new Response("", { status: hookStatus });
      }
      return health[Math.min(seen.probes++, health.length - 1)]();
    }) as unknown as typeof fetch;
    let clock = 0;
    const run = (hook: string | undefined = HOOK) =>
      recover({ fetcher, hook, now: () => clock, pause: async () => {} });
    return {
      seen,
      run,
      later: (ms: number) => (clock += ms),
      hookFails: () => (hookStatus = 500),
    };
  }

  it("restarts a server that is stuck on both looks", async () => {
    const s = await setup(stuck);
    expect(await s.run()).toBe("restarting");
    expect(s.seen).toEqual({ deploys: 1, probes: 2 });
  });

  it("leaves a healthy server, a blip and any other failure alone", async () => {
    const slow = () => {
      throw Object.assign(new Error("slow"), { name: "TimeoutError" });
    };
    for (const [health, status] of [
      [[ok], "up"],
      [[stuck, ok], "up"],
      [[() => new Response("", { status: 502 })], "down"],
      [[() => new Response("", { status: 503 })], "down"],
      [[() => new Response("", { status: 429 })], "waking"],
      [[slow], "waking"],
    ] as const) {
      const s = await setup(...health);
      expect(await s.run()).toBe(status);
      expect(s.seen.deploys).toBe(0);
    }
  });

  it("asks once per outage, then tries again if that deploy did not take", async () => {
    const s = await setup(stuck);
    await s.run();
    s.later(60_000);
    expect(await s.run()).toBe("restarting");
    expect(s.seen.deploys).toBe(1);
    s.later(5 * 60_000);
    await s.run();
    expect(s.seen.deploys).toBe(2);
  });

  it("does not claim a restart it could not start", async () => {
    const failed = await setup(stuck);
    failed.hookFails();
    expect(await failed.run()).toBe("down");
    expect(await failed.run()).toBe("down");
    expect(failed.seen.deploys).toBe(2); // a refused request does not use up the turn
    vi.resetModules();
    const unset = await setup(stuck);
    expect(await unset.run("")).toBe("down");
    expect(unset.seen.deploys).toBe(0);
  });
});

describe("the game's side", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv("VITE_SERVER_URL", "wss://game.invalid");
    vi.stubGlobal("location", { protocol: "https:", hostname: "site.invalid" });
    vi.stubGlobal("navigator", { onLine: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** The site's verdict, and whether the server answers, as they change. */
  function world(site: () => string | null, up: () => boolean) {
    const asked = { site: 0, server: 0 };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.endsWith("/health")) {
          asked.server += 1;
          if (up()) return new Response("ok");
        } else {
          asked.site += 1;
          const status = site();
          if (status) return Response.json({ status });
        }
        throw new TypeError("Load failed");
      }),
    );
    return asked;
  }
  /** What the banner has said, in order. */
  async function watch() {
    const mod = await import("./serverRecovery.js");
    const said: string[] = [];
    const back = vi.fn();
    mod.onRecovery((s) => said.push(s), back);
    return { report: mod.reportUnreachable, said, back };
  }

  it("keeps knocking on a server that turned the first request away", async () => {
    let up = false;
    const asked = world(
      () => "waking",
      () => up,
    );
    const { report, said, back } = await watch();
    for (let i = 0; i < 5; i++) report(); // a screen's worth of failures at once
    await vi.advanceTimersByTimeAsync(20_000);
    expect(said).toEqual(["waking"]);
    expect(asked.site).toBe(1);
    expect(asked.server).toBeGreaterThan(3);
    up = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(said).toEqual(["waking", "back"]);
    expect(back).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(said).toEqual(["waking", "back", "idle"]);
  });

  it("says so when it turns out to need a restart", async () => {
    let site = "waking";
    world(
      () => site,
      () => false,
    );
    const { report, said } = await watch();
    report();
    await vi.advanceTimersByTimeAsync(5_000);
    site = "restarting";
    await vi.advanceTimersByTimeAsync(40_000);
    expect(said).toEqual(["waking", "restarting"]);
    site = "waking"; // mid-restart, which is still a restart
    await vi.advanceTimersByTimeAsync(60_000);
    expect(said).toEqual(["waking", "restarting"]);
  });

  it("mends a passing blip without a word, and gives up on a server that stays away", async () => {
    let up = true;
    world(
      () => "up",
      () => up,
    );
    const { report, said, back } = await watch();
    report();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(back).toHaveBeenCalledOnce();
    expect(said).toEqual([]);
    up = false;
    await vi.advanceTimersByTimeAsync(15_000);
    report();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(said).toEqual(["waking", "idle"]);
  });

  it("leaves the player's own lost connection alone", async () => {
    const asked = world(
      () => null,
      () => false,
    );
    const { report, said } = await watch();
    vi.stubGlobal("navigator", { onLine: false });
    report();
    expect(asked.site).toBe(0);
    vi.stubGlobal("navigator", { onLine: true });
    report();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toEqual({ site: 1, server: 0 });
    expect(said).toEqual([]);
  });

  it("asks the site by name from the desktop build", async () => {
    const fetched = vi.fn(async (_url: string) => Response.json({ status: "down" }));
    vi.stubGlobal("fetch", fetched);
    vi.stubGlobal("location", { protocol: "https:", hostname: "tauri.localhost" });
    (await import("./serverRecovery.js")).reportUnreachable();
    expect(fetched.mock.calls[0][0]).toBe("https://playgreed.vercel.app/api/wake-server");
  });
});
