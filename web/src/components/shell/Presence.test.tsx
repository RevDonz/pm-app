import { expect, test } from "vitest";
import { presenceState } from "./Presence";

test("presenceState: open → online; offline → 'offline'; reconnecting/failing/connecting → 'menyambung ulang…'", () => {
  expect(presenceState("open")).toEqual({ online: true, label: "online" });
  expect(presenceState("offline")).toEqual({ online: false, label: "offline" });
  for (const s of ["reconnecting", "failing", "connecting"] as const) {
    expect(presenceState(s)).toEqual({ online: false, label: "menyambung ulang…" });
  }
});
