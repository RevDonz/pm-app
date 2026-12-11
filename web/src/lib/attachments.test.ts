import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  attachmentsQueryKey,
  attachmentUrl,
  formatSize,
  MAX_FILE_BYTES,
  pastedFile,
  pastedImages,
  resetUploads,
  resetUploadsForTest,
  startUploads,
  thumbUrl,
  uploadAttachment,
} from "./attachments";
import { FakeXHR, xhrs } from "./attachments.fakeXhr";

beforeEach(() => {
  xhrs.length = 0;
  vi.stubGlobal("XMLHttpRequest", FakeXHR);
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetUploadsForTest();
});

test("formatSize: 2516582 → '2,4 MB'; 900 → '900 B'", () => {
  expect(formatSize(2516582)).toBe("2,4 MB");
  expect(formatSize(900)).toBe("900 B");
  expect(formatSize(0)).toBe("0 B");
  expect(formatSize(1536)).toBe("1,5 KB");
  expect(formatSize(1024 * 1024 - 1)).toBe("1 MB");
  expect(formatSize(20 * 1024 * 1024)).toBe("20 MB");
});

test("urls are derived from the id (never a storage key)", () => {
  expect(attachmentUrl("a1")).toBe("/api/attachments/a1");
  expect(thumbUrl("a1")).toBe("/api/attachments/a1/thumb");
});

test("uploadAttachment sends the raw file with the encoded name and a mutation id, reports progress, resolves with the DTO", async () => {
  const file = new File(["hello"], "laporan akhir.pdf", { type: "application/pdf" });
  const seen: number[] = [];
  const p = uploadAttachment("it-1", file, (n) => seen.push(n), new AbortController().signal);
  const x = xhrs[0];
  expect(x.method).toBe("POST");
  expect(x.url).toBe("/api/items/it-1/attachments");
  expect(x.headers["Content-Type"]).toBe("application/octet-stream");
  expect(x.headers["X-File-Name"]).toBe("laporan%20akhir.pdf");
  expect(x.headers["X-Client-Mutation-Id"]).toMatch(/^[0-9a-f-]{36}$/);
  expect(x.body).toBe(file);
  x.progress(45, 100);
  x.respond(201, { attachment: { id: "a1", item_id: "it-1" } });
  await expect(p).resolves.toMatchObject({ id: "a1" });
  expect(seen).toEqual([45, 100]);
});

test("uploadAttachment rejects with the api's code and message; a 413 without JSON still reads 'Ukuran file maksimal 20 MB.'", async () => {
  const f = new File(["x"], "a.png", { type: "image/png" });
  const p1 = uploadAttachment("it-1", f, () => {}, new AbortController().signal);
  xhrs[0].respond(409, { error: { code: "too_many_attachments", message: "Maksimal 50 lampiran per task." } });
  await expect(p1).rejects.toMatchObject({ status: 409, code: "too_many_attachments", message: "Maksimal 50 lampiran per task." });
  const p2 = uploadAttachment("it-1", f, () => {}, new AbortController().signal);
  xhrs[1].respondText(413, "<html>413</html>");
  await expect(p2).rejects.toMatchObject({ status: 413, code: "file_too_large", message: "Ukuran file maksimal 20 MB." });
});

test("a file over 20 MB is refused before any request", () => {
  const qc = new QueryClient();
  const big = new File(["x"], "video.mp4");
  Object.defineProperty(big, "size", { value: MAX_FILE_BYTES + 1 });
  startUploads(qc, "it-1", [big]);
  expect(xhrs).toHaveLength(0);
});

test("the 51st attachment is refused before any request", () => {
  const qc = new QueryClient();
  qc.setQueryData(attachmentsQueryKey("it-1"), Array.from({ length: 50 }, (_, i) => ({ id: `a${i}` })));
  startUploads(qc, "it-1", [new File(["x"], "a.png", { type: "image/png" })]);
  expect(xhrs).toHaveLength(0);
});

function dt(files: File[], text = ""): Pick<DataTransfer, "files" | "items" | "getData"> {
  return { files: files as unknown as FileList, items: [] as unknown as DataTransferItemList, getData: (t: string) => (t === "text/plain" ? text : "") };
}

test("pastedImages: images only, and none when the paste carries text", () => {
  const png = new File(["x"], "image.png", { type: "image/png" });
  const pdf = new File(["x"], "a.pdf", { type: "application/pdf" });
  expect(pastedImages(dt([png, pdf]))).toEqual([png]);
  expect(pastedImages(dt([png], "Halo"))).toEqual([]);
  expect(pastedImages(dt([], "Halo"))).toEqual([]);
  expect(pastedImages(null)).toEqual([]);
});

test("pastedFile names a screenshot by the moment it was pasted; a real name stays", () => {
  const shot = new File(["x"], "image.png", { type: "image/png" });
  expect(pastedFile(shot, new Date(2026, 11, 11, 14, 30, 5)).name).toBe("tempel-20261211-143005.png");
  const jpg = new File(["x"], "image.jpeg", { type: "image/jpeg" });
  expect(pastedFile(jpg, new Date(2026, 0, 2, 3, 4, 5)).name).toBe("tempel-20260102-030405.jpg");
  const named = new File(["x"], "struk.png", { type: "image/png" });
  expect(pastedFile(named)).toBe(named);
});

test("the 50 pre-check counts only uploads that started: 49 held + [valid, too big] → the valid one uploads", () => {
  const qc = new QueryClient();
  qc.setQueryData(attachmentsQueryKey("it-1"), Array.from({ length: 49 }, (_, i) => ({ id: `a${i}` })));
  const big = new File(["x"], "video.mp4");
  Object.defineProperty(big, "size", { value: MAX_FILE_BYTES + 1 });
  startUploads(qc, "it-1", [new File(["x"], "valid.png", { type: "image/png" }), big]);
  expect(xhrs.map((x) => x.headers["X-File-Name"])).toEqual(["valid.png"]);
});

test("60 files on an empty task: the first 50 upload, the last 10 are refused", () => {
  const qc = new QueryClient();
  qc.setQueryData(attachmentsQueryKey("it-1"), []);
  const files = Array.from({ length: 60 }, (_, i) => new File(["x"], `f${i + 1}.pdf`, { type: "application/pdf" }));
  startUploads(qc, "it-1", files);
  expect(xhrs.map((x) => x.headers["X-File-Name"])).toEqual(files.slice(0, 50).map((f) => f.name));
});

test("resetUploads (sign-out) aborts every upload in flight", () => {
  const qc = new QueryClient();
  startUploads(qc, "it-1", [new File(["x"], "a.png", { type: "image/png" }), new File(["x"], "b.png", { type: "image/png" })]);
  expect(xhrs).toHaveLength(2);
  resetUploads();
  expect(xhrs.map((x) => x.aborted)).toEqual([true, true]);
});
