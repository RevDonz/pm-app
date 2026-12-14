"use client";

import { useParams } from "next/navigation";
import { PageEditor } from "@/components/pages/PageEditor";

/** /p/[key]/pages/[id]. The list beside it is PagesShell's, in the layout. */
export default function PageScreen() {
  const { id } = useParams<{ id: string }>();
  return <PageEditor key={id} pageId={id} />;
}
