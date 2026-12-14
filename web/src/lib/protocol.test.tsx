import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, test } from "vitest";
import {
  _resetProtocolForTests,
  isAppOutdated,
  PROTOCOL_VERSION,
  setServerProtocol,
  subscribeAppOutdated,
  useAppOutdated,
} from "./protocol";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => _resetProtocolForTests());

describe("protocol", () => {
  test("PROTOCOL_VERSION is 4; a server reporting 5 marks the app outdated, 4 and 3 do not", () => {
    expect(PROTOCOL_VERSION).toBe(4);
    for (const v of [4, 3, 2, 1, undefined]) {
      setServerProtocol(v);
      expect(isAppOutdated()).toBe(false);
    }
    setServerProtocol(5);
    expect(isAppOutdated()).toBe(true);
  });

  test("absent, lower or equal server protocol is not outdated", () => {
    setServerProtocol(undefined);
    expect(isAppOutdated()).toBe(false);
    setServerProtocol(1);
    expect(isAppOutdated()).toBe(false);
    setServerProtocol(PROTOCOL_VERSION);
    expect(isAppOutdated()).toBe(false);
  });

  test("a higher server protocol is outdated, and it sticks", () => {
    const calls: number[] = [];
    const unsub = subscribeAppOutdated(() => calls.push(1));
    setServerProtocol(PROTOCOL_VERSION + 1);
    expect(isAppOutdated()).toBe(true);
    setServerProtocol(PROTOCOL_VERSION + 1); // no second notification
    setServerProtocol(undefined);
    setServerProtocol(1);
    expect(isAppOutdated()).toBe(true);
    expect(calls).toHaveLength(1);
    unsub();
  });

  test("useAppOutdated re-renders when the server turns out newer", () => {
    const host = document.createElement("div");
    const root: Root = createRoot(host);
    function Probe() {
      return <span>{useAppOutdated() ? "outdated" : "current"}</span>;
    }
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe("current");
    act(() => setServerProtocol(PROTOCOL_VERSION + 1));
    expect(host.textContent).toBe("outdated");
    act(() => root.unmount());
  });
});
