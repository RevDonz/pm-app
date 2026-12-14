"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { CopyTextButton } from "./CopyTextButton";
import { PageEndDialog } from "./PageEndDialog";

/** `text`: given when something typed here was not stored yet; it is this person's own, and only this tab has it. */
export function AccessRevokedDialog({ projectHref, text }: { projectHref: string; text: (() => string) | null }) {
  const router = useRouter();
  return (
    <PageEndDialog title="Anda tidak lagi punya akses ke halaman ini." text={text ? "Ketikan Anda dari beberapa detik terakhir mungkin belum tersimpan." : undefined}>
      {text && <CopyTextButton text={text} />}
      <Button onClick={() => router.push(projectHref || "/pages")}>{projectHref ? "Kembali ke proyek" : "Kembali ke daftar"}</Button>
    </PageEndDialog>
  );
}
