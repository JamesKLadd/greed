import { describe, expect, it } from "vitest";
import { keyBytes, pushState } from "./push.js";

const phone = {
  worker: true,
  push: true,
  permission: "default" as NotificationPermission,
  ios: false,
  standalone: false,
};

describe("whether this device can have reminders", () => {
  it("is on only when allowed AND subscribed", () => {
    expect(pushState(phone, false)).toBe("off");
    expect(pushState({ ...phone, permission: "granted" }, false)).toBe("off");
    expect(pushState({ ...phone, permission: "granted" }, true)).toBe("on");
    // Permission taken back in the browser: a leftover subscription is not "on".
    expect(pushState({ ...phone, permission: "default" }, true)).toBe("off");
  });

  it("says why it cannot be", () => {
    const iphone = { ...phone, push: false, permission: null, ios: true };
    expect(pushState({ ...phone, permission: "denied" }, false)).toBe("blocked");
    expect(pushState(iphone, false)).toBe("install");
    expect(pushState({ ...iphone, standalone: true }, false)).toBe("unsupported");
    expect(pushState({ ...iphone, ios: false }, false)).toBe("unsupported");
    expect(pushState({ ...phone, worker: false }, false)).toBe("unsupported");
  });

  it("reads a URL-safe key", () => {
    expect([...keyBytes("-_8")]).toEqual([251, 255]);
  });
});
