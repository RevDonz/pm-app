import { expect, test } from "vitest";
import { inIntake, itemReadOnly, relationsWritable } from "./readOnly";

test("read-only: an archived task or an archived project; relations also never on an intake request", () => {
  expect(itemReadOnly({}, false)).toBe(false);
  expect(itemReadOnly({ archived_at: null }, false)).toBe(false);
  expect(itemReadOnly({ archived_at: "2026-12-11T00:00:00Z" }, false)).toBe(true);
  expect(itemReadOnly({}, true)).toBe(true);

  expect(inIntake({})).toBe(false);
  expect(inIntake({ intake_state: "accepted" })).toBe(false);
  for (const s of ["pending", "snoozed", "declined"] as const) expect(inIntake({ intake_state: s })).toBe(true);

  expect(relationsWritable({}, false)).toBe(true);
  expect(relationsWritable({}, true)).toBe(false);
  expect(relationsWritable({ archived_at: "2026-12-11T00:00:00Z" }, false)).toBe(false);
  expect(relationsWritable({ intake_state: "declined" }, false)).toBe(false);
});
