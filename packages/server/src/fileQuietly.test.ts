import { describe, expect, it } from "vitest";
import { fileQuietly, statsSettled } from "./rollStats.js";

describe("fileQuietly", () => {
  it("starts its work only after the caller has finished, and statsSettled still waits for it", async () => {
    // Filing a finished run is heavy, synchronous replay work. Started where it
    // was called — after a challenge commit, before the move's reply — it held
    // the reply back, and the run-ending throw froze before the dice rolled.
    let started = false;
    fileQuietly("a test run", async () => {
      started = true;
    });
    expect(started).toBe(false);
    // Not even after the caller's own awaits resolve: the reply goes first.
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toBe(false);
    await statsSettled();
    expect(started).toBe(true);
  });

  it("never lets a failure out", async () => {
    const log = console.error;
    console.error = () => {};
    try {
      fileQuietly("a failing run", async () => {
        throw new Error("boom");
      });
      await expect(statsSettled()).resolves.toBeUndefined();
    } finally {
      console.error = log;
    }
  });
});
