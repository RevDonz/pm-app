import { describe, expect, test } from "vitest";
import { addRequester, MAX_REQUESTERS, MSG_DUPLICATE_REQUESTER, MSG_MAX_REQUESTERS, MSG_REQUESTER_REQUIRED, optimisticRequesters, progressText, removeRequester, requesterLabel, sentToText, waitingNames } from "./requesters";
import type { RequesterEntry } from "./types";

const e = (name: string, email: string, confirmed = false): RequesterEntry => ({ name, email, confirmed, last_email: null });

describe("addRequester", () => {
  test("appends in order and lower-cases the email", () => {
    const r = addRequester([{ name: "Sari", email: "sari@x.id" }], { name: " Budi ", email: " Budi@X.id " });
    expect(r).toEqual({ ok: true, list: [{ name: "Sari", email: "sari@x.id" }, { name: "Budi", email: "budi@x.id" }] });
  });
  test("a blank name becomes the local part", () => {
    expect(addRequester([], { name: "", email: "Ani@x.id" })).toEqual({ ok: true, list: [{ name: "ani", email: "ani@x.id" }] });
  });
  test("refuses a duplicate email, case ignored", () => {
    expect(addRequester([{ name: "Sari", email: "sari@x.id" }], { name: "S", email: "SARI@x.id" })).toEqual({ ok: false, error: MSG_DUPLICATE_REQUESTER });
  });
  test("refuses the 11th", () => {
    const ten = Array.from({ length: MAX_REQUESTERS }, (_, i) => ({ name: `n${i}`, email: `n${i}@x.id` }));
    expect(addRequester(ten, { name: "x", email: "x@x.id" })).toEqual({ ok: false, error: MSG_MAX_REQUESTERS });
  });
});

describe("removeRequester", () => {
  const two = [{ name: "Sari", email: "sari@x.id" }, { name: "Budi", email: "budi@x.id" }];
  test("removes one", () => {
    expect(removeRequester(two, "SARI@x.id", { awaiting: true })).toEqual({ ok: true, list: [two[1]] });
  });
  test("the last one stays while awaiting", () => {
    expect(removeRequester([two[0]], "sari@x.id", { awaiting: true })).toEqual({ ok: false, error: MSG_REQUESTER_REQUIRED });
  });
  test("the last one may go otherwise", () => {
    expect(removeRequester([two[0]], "sari@x.id", { awaiting: false })).toEqual({ ok: true, list: [] });
  });
});

test("optimisticRequesters keeps the status of those who stay and the first as requester", () => {
  const item = { requester: { name: "Sari", email: "sari@x.id", confirmation: null, last_email: null }, requesters: [e("Sari", "sari@x.id", true), e("Budi", "budi@x.id")] };
  const out = optimisticRequesters(item, [{ name: "Budi", email: "budi@x.id" }, { name: "Ani", email: "ani@x.id" }]);
  expect(out.requesters.map((x) => [x.email, x.confirmed])).toEqual([["budi@x.id", false], ["ani@x.id", false]]);
  expect(out.requester?.email).toBe("budi@x.id");
  expect(optimisticRequesters(item, []).requester).toBeNull();
});

test("texts", () => {
  expect(requesterLabel({ requester: { name: "Sari", email: "s@x.id", confirmation: null, last_email: null }, requesters: [e("Sari", "s@x.id"), e("B", "b@x.id"), e("C", "c@x.id")] })).toBe("Sari +2");
  expect(requesterLabel({ requester: { name: "Sari", email: "s@x.id", confirmation: null, last_email: null }, requesters: [e("Sari", "s@x.id")] })).toBe("Sari");
  expect(progressText(2, 3)).toBe("2 dari 3 pemohon sudah mengonfirmasi");
  expect(progressText(1, 1)).toBeNull();
  expect(waitingNames([e("Sari", "s@x.id", true), e("Budi", "b@x.id"), e("", "c@x.id")])).toEqual(["Budi", "c@x.id"]);
  expect(sentToText(3)).toBe("Email konfirmasi dikirim ke 3 pemohon");
  expect(sentToText(1)).toBeNull();
});
