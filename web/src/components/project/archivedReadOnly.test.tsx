import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { EmptyProject } from "@/components/board/EmptyProject";
import type { User } from "@/lib/types";
import { UserProvider } from "@/lib/user-context";
import { ProjectArchivedBanner } from "./ProjectArchivedBanner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = (role: "admin" | "member") =>
  ({ id: "u1", email: "a@x.test", name: "A", handle: "a", role, avatar_color: "#000", theme: "system", email_notifications: true }) as User;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const MEMBER_LINE = "Task tidak bisa ditambah atau diubah sampai admin memulihkannya.";

describe("archived project: no invitation to write", () => {
  test("EmptyProject read-only: no add button and no typing hints", () => {
    act(() => root.render(<EmptyProject onAdd={() => {}} readOnly />));
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).toContain("Belum ada task");
    expect(host.textContent).not.toContain("Ketik judul");
    expect(host.textContent).not.toContain("Token cepat");

    act(() => root.render(<EmptyProject onAdd={() => {}} />));
    expect(host.querySelector("button")?.textContent).toBe("Tambah task pertama");
  });

  test("banner: a member reads why nothing can be changed; an admin gets Pulihkan instead", () => {
    const render = (role: "admin" | "member") =>
      act(() =>
        root.render(
          <QueryClientProvider client={new QueryClient()}>
            <UserProvider value={user(role)}>
              <ProjectArchivedBanner projectId="p1" />
            </UserProvider>
          </QueryClientProvider>,
        ),
      );
    render("member");
    expect(host.textContent).toContain("Proyek ini diarsipkan.");
    expect(host.textContent).toContain(MEMBER_LINE);
    expect(host.querySelector("button")).toBeNull();

    render("admin");
    expect(host.textContent).toContain("Proyek ini diarsipkan.");
    expect(host.textContent).not.toContain(MEMBER_LINE);
    expect(host.querySelector("button")?.textContent).toBe("Pulihkan");
  });
});
