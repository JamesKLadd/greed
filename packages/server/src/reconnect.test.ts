/**
 * Dropping out and coming back, at every awkward moment.
 *
 * Phones do this constantly: a screen locks, wifi hands over to cellular, a tab
 * is swiped away while a request is in the air. Each of these left a table
 * stuck, a seat played by somebody else, or a room nobody could use.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import { encode, decode, type ClientMessage, type ServerMessage } from "@greed/protocol";
import type { Room, RoomStore } from "./rooms.js";

vi.mock("./db.js", () => ({ accountsEnabled: () => false, query: async () => ({ rows: [] }) }));
/** Signing in takes a moment, as a database a long way off makes it. */
let signInMs = 0;
vi.mock("./auth.js", () => ({
  verifySession: async (token: string) => {
    await new Promise((r) => setTimeout(r, signInMs));
    return { sub: token, username: token, issuedAt: 1 };
  },
  sessionIsCurrent: async () => true,
}));

const { GreedServer } = await import("./server.js");

type Msg<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("dropping out and coming back", () => {
  let wss: WebSocketServer;
  let server: InstanceType<typeof GreedServer>;
  let url: string;
  const open: WebSocket[] = [];

  async function listen(options = {}) {
    wss = new WebSocketServer({ port: 0 });
    server = new GreedServer(wss, {
      heartbeatMs: 0,
      rollOffMs: 150,
      interTurnMs: 50,
      botThinkMs: 20,
      disconnectAutoplayMs: 150,
      ...options,
    });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    url = `ws://localhost:${(wss.address() as AddressInfo).port}`;
  }

  beforeEach(() => {
    signInMs = 0;
  });
  afterEach(async () => {
    for (const ws of open.splice(0)) ws.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  });

  const store = () => (server as unknown as { store: RoomStore }).store;

  async function connect() {
    const ws = new WebSocket(url);
    open.push(ws);
    const msgs: ServerMessage[] = [];
    ws.on("message", (d) => msgs.push(decode<ServerMessage>(d.toString())));
    await new Promise<void>((r) => ws.once("open", () => r()));
    const send = (m: ClientMessage) => ws.send(encode(m));
    const last = <T extends ServerMessage["type"]>(type: T) =>
      msgs.filter((m) => m.type === type).at(-1) as Msg<T> | undefined;
    const until = async <T extends ServerMessage["type"]>(
      type: T,
      ok: (m: Msg<T>) => boolean = () => true,
    ) => {
      for (let i = 0; i < 200; i++) {
        const m = msgs.find((x) => x.type === type && ok(x as Msg<T>));
        if (m) return m as Msg<T>;
        await settle(10);
      }
      throw new Error(`no ${type} arrived`);
    };
    return { ws, msgs, send, last, until };
  }

  /** Two people at a table, the game just asked for. */
  async function table(bots = 0) {
    const host = await connect();
    host.send({ type: "create-room", name: "Host" });
    const { code, token, youId } = await host.until("welcome");
    const guest = await connect();
    guest.send({ type: "join-room", code, name: "Guest" });
    const guestSeat = await guest.until("welcome");
    guest.send({ type: "set-ready", ready: true });
    for (let i = 0; i < bots; i++) host.send({ type: "add-bot" });
    await host.until("lobby", (m) => m.lobby.canStart && m.lobby.seats.length === 2 + bots);
    host.send({ type: "start-game" });
    await host.until("roll-off");
    const seats = [
      { ...host, id: youId, token },
      { ...guest, id: guestSeat.youId, token: guestSeat.token },
    ];
    return { code, host: seats[0], guest: seats[1], seats, room: () => store().get(code) as Room };
  }

  it("still starts the game when somebody drops during the roll-off", async () => {
    await listen();
    const t = await table();
    t.guest.ws.terminate();
    await t.host.until("game");
  });

  it("holds a table whose only player drops during the roll-off", async () => {
    await listen();
    const host = await connect();
    host.send({ type: "create-room", name: "Host" });
    const { token } = await host.until("welcome");
    host.send({ type: "add-bot" });
    await host.until("lobby", (m) => m.lobby.canStart);
    host.send({ type: "start-game" });
    await host.until("roll-off");
    host.ws.terminate();
    await settle(400); // past the moment play begins, with nobody there
    const back = await connect();
    back.send({ type: "reconnect", token });
    await back.until("game");
  });

  it("drops a table its only player walks away from during the roll-off", async () => {
    await listen();
    const host = await connect();
    host.send({ type: "create-room", name: "Host" });
    await host.until("welcome");
    host.send({ type: "add-bot" });
    await host.until("lobby", (m) => m.lobby.canStart);
    host.send({ type: "start-game" });
    await host.until("roll-off");
    host.send({ type: "leave" });
    await settle(300);
    expect(store().all()).toHaveLength(0);
  });

  it("keeps a returned player seated when their dead connection finally closes", async () => {
    await listen();
    const t = await table();
    await t.host.until("game");
    let code = 0;
    t.guest.ws.once("close", (c) => (code = c));
    // The phone came back on a new connection before the old one was missed.
    const back = await connect();
    back.send({ type: "reconnect", token: t.guest.token });
    await back.until("game");
    // Told to stand down rather than cut off: a tab that thought it had merely
    // lost its connection would come straight back for the seat.
    await settle(100);
    expect(code).toBe(4001);
    t.guest.ws.terminate();
    const seat = t.room().seats.find((s) => s.id === t.guest.id)!;
    expect(seat.ws).not.toBeNull();
    expect(t.host.last("game")!.presence.every((p) => p.connected)).toBe(true);
  });

  it("does not play a turn for someone already back in their seat", async () => {
    await listen();
    const t = await table();
    const game = await t.host.until("game");
    const turn = t.seats.find((s) => s.id === game.state.players[game.state.turn.playerIndex].id)!;
    turn.ws.terminate();
    await settle(50);
    const back = await connect();
    back.send({ type: "reconnect", token: turn.token });
    await back.until("game");
    await settle(400); // well past the moment it would have been played for them
    expect(t.room().game!.turn.rollCount).toBe(0);
    expect(t.room().game!.log.some((e) => e.type === "roll")).toBe(false);
  });

  it("does not restart somebody else's clock when a player drops or returns", async () => {
    await listen({ turnIdleMs: 5000 });
    const t = await table();
    const game = await t.host.until("game");
    const current = game.state.players[game.state.turn.playerIndex].id;
    const other = t.seats.find((s) => s.id !== current)!;
    const deadline = t.room().turnDeadline;
    await settle(60);
    other.ws.terminate();
    await settle(60);
    expect(t.room().turnDeadline).toBe(deadline);
    const back = await connect();
    back.send({ type: "reconnect", token: other.token });
    await back.until("game");
    expect(t.room().turnDeadline).toBe(deadline);
  });

  it("never seats a connection that closed while it was signing in", async () => {
    await listen();
    signInMs = 120;
    const ghost = await connect();
    ghost.send({ type: "quick-match", name: "Ghost", auth: "ghost" });
    await settle(20);
    ghost.ws.terminate();
    await settle(250);
    expect(store().all()).toHaveLength(0);
  });

  it("lets a watcher play once the table they were watching has gone", async () => {
    await listen();
    const t = await table();
    const watcher = await connect();
    watcher.send({ type: "spectate", code: t.code });
    await watcher.until("spectating");
    await t.host.until("game");
    t.guest.send({ type: "leave" });
    await settle(50);
    t.host.send({ type: "leave" });
    await watcher.until("left");
    watcher.send({ type: "create-room", name: "Watcher" });
    await watcher.until("welcome");
  });

  describe("after a game", () => {
    /** Finish the game on the spot: only what happens next is under test. */
    async function finished(bots = 0) {
      await listen();
      const t = await table(bots);
      await t.host.until("game");
      t.room().game!.phase = "game-over";
      return t;
    }

    it("runs it back when the only player still to vote leaves", async () => {
      const t = await finished(1);
      t.host.send({ type: "rematch" });
      await settle(40);
      t.guest.ws.terminate();
      await settle(100);
      expect(t.host.msgs.filter((m) => m.type === "roll-off")).toHaveLength(2);
    });

    it("does not carry players who have gone back to the lobby", async () => {
      const t = await finished();
      t.guest.send({ type: "leave" });
      await settle(40);
      t.host.send({ type: "to-lobby" });
      await settle(60);
      expect(t.host.last("lobby")!.lobby.seats.map((s) => s.id)).toEqual([t.host.id]);
    });
  });
});
