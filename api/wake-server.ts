/**
 * Restart the game server when Render has failed to wake it.
 *
 * The free plan stops the server when nobody is playing and starts it again on
 * the next request. Sometimes that start fails, and then EVERY request is
 * answered 503 with `x-render-routing: hibernate-wake-error` until somebody
 * redeploys by hand — the server cannot fix it, because the server is what is
 * not running. So this lives on the site's own host, and the game asks it to
 * look whenever it cannot reach the server.
 *
 * Asked by players rather than run on a timer, on purpose: a timer that checks
 * the server is a timer that keeps it awake.
 *
 * Anyone can call it, so it decides nothing on the caller's word. It looks for
 * itself, twice, and redeploys only on that exact failure — never on a slow
 * cold start, a deploy in progress or a crash, where a redeploy is no help.
 * Render queues a deploy asked for during another one, so two players landing
 * here together cannot cancel each other's.
 *
 * RENDER_DEPLOY_HOOK_URL is the service's Deploy Hook (Render → Settings), set
 * on Vercel for Production. It can start a deploy and nothing else. Unset, this
 * still reports what it sees and restarts nothing.
 */

export type ServerHealth = "up" | "waking" | "stuck" | "down";
export type WakeStatus = "up" | "waking" | "restarting" | "down";

const SERVER = (process.env.VITE_SERVER_URL || "wss://greed-server.onrender.com")
  .replace(/^ws/, "http")
  .replace(/\/+$/, "");

const PROBE_MS = 8_000;
/** Between the two looks: long enough for a one-off routing blip to pass. */
const CONFIRM_MS = 4_000;
/** A deploy takes about two minutes. Past this, one that did not work is retried. */
const RETRY_MS = 4 * 60_000;

/** When this instance last asked for a deploy. The CDN holds the reply too. */
let askedAt = -Infinity;

export async function probe(fetcher: typeof fetch = fetch): Promise<ServerHealth> {
  try {
    const res = await fetcher(`${SERVER}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(PROBE_MS),
    });
    if (res.ok) return "up";
    const routing = res.headers.get("x-render-routing") ?? "";
    if (routing.includes("wake-error")) return "stuck";
    // On record, because Render documents none of these.
    console.error("[wake] the server answered", res.status, routing);
    // Turned away without being woken. Asking again gets in; a redeploy is no help.
    return res.status === 429 ? "waking" : "down";
  } catch (err) {
    // Render holds a request while the server starts, for longer than we wait.
    return (err as Error).name === "TimeoutError" ? "waking" : "down";
  }
}

export async function recover(
  deps: {
    fetcher?: typeof fetch;
    hook?: string;
    now?: () => number;
    pause?: (ms: number) => Promise<void>;
  } = {},
): Promise<WakeStatus> {
  const {
    fetcher = fetch,
    hook = process.env.RENDER_DEPLOY_HOOK_URL,
    now = Date.now,
    pause = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = deps;

  let health = await probe(fetcher);
  if (health !== "stuck") return health;
  if (now() - askedAt < RETRY_MS) return "restarting";
  await pause(CONFIRM_MS);
  health = await probe(fetcher);
  if (health !== "stuck") return health;
  if (now() - askedAt < RETRY_MS) return "restarting"; // another caller got here first
  if (!hook) {
    console.error("[wake] the server is stuck and RENDER_DEPLOY_HOOK_URL is not set");
    return "down";
  }

  const before = askedAt;
  askedAt = now();
  try {
    const res = await fetcher(hook, { method: "POST", signal: AbortSignal.timeout(PROBE_MS) });
    if (!res.ok) throw new Error(`deploy hook answered ${res.status}`);
    console.log("[wake] the server was stuck; asked Render to redeploy it");
    return "restarting";
  } catch (err) {
    askedAt = before;
    // The message only: the hook's address is itself the credential.
    console.error("[wake] could not start a redeploy:", (err as Error).name);
    return "down";
  }
}

export async function GET(): Promise<Response> {
  const status = await recover();
  return Response.json(
    { status },
    {
      headers: {
        // The desktop build asks from its own origin. Nothing here is private.
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "no-store",
        // Everyone who asks while a restart is under way gets the same answer.
        ...(status === "restarting" ? { "Vercel-CDN-Cache-Control": "max-age=90" } : {}),
      },
    },
  );
}
