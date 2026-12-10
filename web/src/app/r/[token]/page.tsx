import type { Metadata } from "next";
import { RequesterView } from "@/components/requester/RequesterView";
import { RequesterShell } from "@/components/requester/RequesterShell";

// The token is in the URL: keep it out of Referer headers and search indexes.
export const metadata: Metadata = {
  title: "Permintaan Anda",
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export default async function RequesterPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <RequesterShell>
      <RequesterView token={token} />
    </RequesterShell>
  );
}
