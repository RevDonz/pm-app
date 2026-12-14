import type { Metadata } from "next";
import { SharedPageView } from "@/components/share/SharedPageView";

// The token is in the URL: keep it out of Referer headers and search indexes. The title of the page itself is set
// in the browser, so that nothing about it is in the HTML of an address that may not be a real link.
export const metadata: Metadata = {
  title: "Halaman dibagikan",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function SharedRoute({ params, searchParams }: PageProps<"/s/[token]">) {
  const { token } = await params;
  const { p } = await searchParams;
  return <SharedPageView token={token} sub={typeof p === "string" && p !== "" ? p : null} />;
}
