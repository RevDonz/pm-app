"use client";

import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { CopyTextButton } from "./CopyTextButton";
import { PageEndDialog } from "./PageEndDialog";

/** The open page went to the trash, or is gone (`by`: who did it, when known). What was typed here can still be copied (G91). */
export function PageDeletedDialog({ by, trashed, base, text }: { by: string | null; trashed: boolean; base: string; text: () => string }) {
  const router = useRouter();
  return (
    <PageEndDialog
      title={trashed ? "Halaman ini dipindah ke Sampah" : "Halaman ini sudah dihapus."}
      text={`${by ? `${by} menghapus halaman ini. ` : ""}Ketikan Anda dari beberapa detik terakhir mungkin belum tersimpan.`}
    >
      <CopyTextButton text={text} />
      <Button variant="secondary" onClick={() => router.push(`${base}/trash`)}>
        Buka Sampah
      </Button>
      <Button onClick={() => router.push(base)}>Kembali ke daftar</Button>
    </PageEndDialog>
  );
}
