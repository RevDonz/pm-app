import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { appName } from "@/lib/appName";
import { sysText } from "@/lib/sysbar";
import AuthLayout from "@/app/(auth)/layout";
import { RequesterShell } from "@/components/requester/RequesterShell";
import { AppNameProvider } from "./AppNameProvider";
import { BrandLogo } from "./Logo";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  vi.unstubAllEnvs();
});
const render = (ui: React.ReactNode) => act(() => root.render(ui));
const logo = () => host.querySelector('svg[role="img"]');

describe("the app's name", () => {
  test("is Flow unless APP_NAME says otherwise", () => {
    vi.stubEnv("APP_NAME", "");
    expect(appName()).toBe("Flow");
    vi.stubEnv("APP_NAME", " Alur Kantor ");
    expect(appName()).toBe("Alur Kantor");
  });

  test("the logo is one image called Flow, its wordmark in the text colour", () => {
    render(<BrandLogo name="Flow" />);
    expect(logo()!.getAttribute("aria-label")).toBe("Flow");
    expect([...logo()!.querySelectorAll("g")].map((g) => g.getAttribute("fill"))).toEqual(["#4C42F3", "currentColor"]);
  });

  test("another APP_NAME is written as text beside the symbol", () => {
    render(<BrandLogo name="Alur" />);
    expect(logo()).toBeNull();
    expect(host.textContent).toBe("Alur");
    expect(host.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  test("sign-in and requester headers carry the logo", () => {
    vi.stubEnv("APP_NAME", "");
    render(<AuthLayout>x</AuthLayout>);
    expect(logo()!.getAttribute("aria-label")).toBe("Flow");
    render(
      <RequesterShell>x</RequesterShell>,
    );
    expect(logo()!.getAttribute("aria-label")).toBe("Flow");
    render(
      <AppNameProvider value="Alur">
        <RequesterShell>x</RequesterShell>
      </AppNameProvider>,
    );
    expect(host.querySelector("header")!.textContent).toBe("Alur");
  });

  test("the update notice names the app", () => {
    expect(sysText("outdated", "Flow")).toContain("Versi baru Flow sudah tersedia.");
    expect(sysText("offline", "Flow")).not.toContain("{app}");
  });
});
