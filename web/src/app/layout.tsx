import type { Metadata } from "next";
import { headers } from "next/headers";
import { Plus_Jakarta_Sans } from "next/font/google";
import "./globals.css";
import { Providers } from "./providers";
import { themeInitScript } from "@/lib/theme";

const jakarta = Plus_Jakarta_Sans({
  variable: "--font-jakarta",
  subsets: ["latin"],
  display: "swap",
});

export const metadata: Metadata = {
  title: { default: "pm-app", template: "%s · pm-app" },
  description: "Manajemen proyek tim, realtime.",
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // The per-request nonce from src/proxy.ts (app-wide CSP). Reading headers() renders every page per request,
  // which a nonce needs anyway.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    // data-theme is set by the inline script before hydration, hence the suppress.
    <html lang="id" className={`${jakarta.variable} h-full antialiased`} data-theme="light" suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themeInitScript }} />
      </head>
      <body className="min-h-full">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
