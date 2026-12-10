"use client";

import { FolderKanban } from "lucide-react";
import { useUser } from "@/lib/user-context";

export default function HomePage() {
  const user = useUser();
  return (
    <div className="mx-auto mt-16 flex max-w-md flex-col items-center gap-3 text-center">
      <div className="flex size-14 items-center justify-center rounded-card bg-accent/15 text-accent-text">
        <FolderKanban aria-hidden className="size-7" />
      </div>
      <h1 className="text-xl font-bold">Halo, {user.name.split(" ")[0]}!</h1>
      <p className="text-base">Pilih proyek di sidebar untuk mulai bekerja.</p>
      <p className="text-sm text-muted">
        {user.role === "admin"
          ? "Belum ada proyek? Admin dapat membuatnya lewat menu Admin."
          : "Belum melihat proyek? Minta admin menambahkan Anda ke sebuah proyek."}
      </p>
    </div>
  );
}
