"use client";

// The page /docs/api (spec §5.11), rendered from GET /api/openapi.json. The open endpoint is the URL's #anchor.
// Widths: two panels from 1280 px (the sidebar takes 256 px), a drawer for the list below that, an accordion on phones.

import { useQuery } from "@tanstack/react-query";
import { ChevronRight, List, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import { operationsByTag, type ApiDoc, type Operation } from "@/lib/openapi";
import { useMediaQuery } from "@/lib/useMediaQuery";
import { Button } from "@/components/ui/Button";
import { cn } from "@/components/ui/cn";
import { Dialog } from "@/components/ui/Dialog";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Skeleton } from "@/components/ui/Skeleton";
import { EndpointDetail } from "./EndpointDetail";
import { EndpointList, MethodBadge, WEBHOOK_ID } from "./EndpointList";
import { StartGuide } from "./StartGuide";
import { WebhookGuide } from "./WebhookGuide";

/** The URL's anchor without "#". pushState (not location.hash) keeps Next's router in step with Back. */
function useAnchor(): [string, (id: string) => void] {
  const [anchor, setAnchor] = useState("");
  useEffect(() => {
    const read = () => setAnchor(window.location.hash.slice(1));
    read();
    window.addEventListener("hashchange", read);
    window.addEventListener("popstate", read);
    return () => {
      window.removeEventListener("hashchange", read);
      window.removeEventListener("popstate", read);
    };
  }, []);
  const go = useCallback((id: string) => {
    window.history.pushState(null, "", id ? `#${id}` : window.location.pathname);
    setAnchor(id);
  }, []);
  return [anchor, go];
}

export function ApiDocs() {
  const query = useQuery({ queryKey: ["openapi"], queryFn: () => apiFetch<ApiDoc>("/api/openapi.json"), staleTime: 300_000 });
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <h1 className="text-2xl font-bold">Dokumentasi API</h1>
      {query.data ? (
        <Loaded doc={query.data} />
      ) : query.isError ? (
        <LoadFailed title="Dokumentasi API tidak bisa dimuat." onRetry={() => void query.refetch()} busy={query.isFetching} />
      ) : (
        <div role="status" className="flex flex-col gap-3">
          <span className="sr-only">Memuat…</span>
          <Skeleton className="h-4 w-2/3 rounded-control" />
          <Skeleton className="h-64 w-full rounded-card" />
          <Skeleton className="h-4 w-1/2 rounded-control" />
        </div>
      )}
    </div>
  );
}

function Loaded({ doc }: { doc: ApiDoc }) {
  const groups = useMemo(() => operationsByTag(doc), [doc]);
  const ops = useMemo(() => [...groups.values()].flat(), [groups]);
  const [anchor, go] = useAnchor();
  const wide = useMediaQuery("(min-width: 1280px)");
  const phone = useMediaQuery("(max-width: 767px)");
  const [drawer, setDrawer] = useState(false);
  const op = ops.find((o) => o.id === anchor) ?? null;
  const selected = op ? op.id : anchor === WEBHOOK_ID ? WEBHOOK_ID : "";

  // The content arrives after the page, so the browser cannot scroll to the anchor itself.
  const target = useRef<HTMLHeadingElement & HTMLButtonElement>(null);
  const chosen = useRef(false);
  useEffect(() => {
    if (!selected) return;
    target.current?.scrollIntoView({ block: "start" });
    // Accordion: focus stays on the header that was pressed.
    if (!phone) target.current?.focus({ preventScroll: true });
  }, [selected, phone]);

  function pick(id: string) {
    chosen.current = true;
    setDrawer(false);
    if (id === selected) target.current?.focus();
    else go(id);
  }

  const version = <p className="text-sm text-muted">Versi {doc.info.version}</p>;
  const intro = <StartGuide origin={window.location.origin} level={2} />; // right under the page's h1

  if (phone) {
    return (
      <>
        {version}
        {intro}
        <div className="flex min-w-0 flex-col gap-4">
          {[...groups].map(([tag, list]) => (
            <section key={tag} className="flex flex-col">
              <h2 className="pb-1 text-xs font-semibold text-muted uppercase">{tag}</h2>
              {list.map((o) => (
                <Accordion key={o.id} id={o.id} open={selected === o.id} onToggle={() => go(selected === o.id ? "" : o.id)} headerRef={target} header={<OpHeader op={o} />}>
                  <EndpointDetail doc={doc} op={o} origin={window.location.origin} level={4} />
                </Accordion>
              ))}
            </section>
          ))}
          <Accordion id={WEBHOOK_ID} open={selected === WEBHOOK_ID} onToggle={() => go(selected === WEBHOOK_ID ? "" : WEBHOOK_ID)} headerRef={target} header="Webhook">
            <WebhookGuide doc={doc} level={3} />
          </Accordion>
        </div>
      </>
    );
  }

  const detail = (
    <div className="min-w-0 flex-1 rounded-card border border-border bg-surface p-5">
      {selected === "" ? (
        intro
      ) : (
        <section id={selected} aria-labelledby="docs-judul" className="flex scroll-mt-10 flex-col gap-4">
          <h2 ref={target} id="docs-judul" tabIndex={-1} className="scroll-mt-10 self-start text-xl font-bold">
            {op ? op.summary : "Webhook"}
          </h2>
          {op ? <EndpointDetail key={op.id} doc={doc} op={op} origin={window.location.origin} level={3} /> : <WebhookGuide doc={doc} level={3} />}
        </section>
      )}
    </div>
  );

  const startLink = (
    <button
      type="button"
      aria-current={selected === "" ? "page" : undefined}
      onClick={() => {
        setDrawer(false);
        go("");
      }}
      className={cn("mb-2 flex min-h-11 w-full items-center rounded-control px-2 text-left text-sm font-semibold md:min-h-9", selected === "" ? "bg-accent/10 text-accent-text" : "hover:bg-bg")}
    >
      Mulai
    </button>
  );

  if (wide) {
    return (
      <>
        {version}
        <div className="flex items-start gap-4">
          <div className="sticky top-6 max-h-[calc(100dvh-3rem)] w-[280px] shrink-0 overflow-y-auto rounded-card border border-border bg-surface p-2">
            {startLink}
            <EndpointList groups={groups} selected={selected} onSelect={pick} />
          </div>
          {detail}
        </div>
      </>
    );
  }

  return (
    <>
      {version}
      <Button
        variant="secondary"
        className="self-start"
        onClick={() => {
          chosen.current = false;
          setDrawer(true);
        }}
      >
        <List aria-hidden className="size-4" />
        Daftar endpoint
      </Button>
      {detail}
      <Dialog
        open={drawer}
        onOpenChange={setDrawer}
        title="Daftar endpoint"
        variant="drawer"
        hideTitle
        // After a choice the focus belongs to the endpoint's heading, not to the button that opened the list.
        onCloseAutoFocus={(e) => {
          if (!chosen.current) return;
          e.preventDefault();
          target.current?.focus({ preventScroll: true });
        }}
      >
        <div className="flex items-center justify-between border-b border-border py-1 pr-2 pl-4">
          <p aria-hidden className="font-semibold">
            Daftar endpoint
          </p>
          <button type="button" aria-label="Tutup" onClick={() => setDrawer(false)} className="inline-flex size-11 items-center justify-center rounded-control text-muted hover:bg-bg">
            <X aria-hidden className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {startLink}
          <EndpointList groups={groups} selected={selected} onSelect={pick} />
        </div>
      </Dialog>
    </>
  );
}

function OpHeader({ op }: { op: Operation }) {
  return (
    <>
      <MethodBadge method={op.method} />
      <span className="min-w-0 flex-1">{op.summary}</span>
    </>
  );
}

function Accordion(props: {
  id: string;
  open: boolean;
  onToggle: () => void;
  headerRef: React.RefObject<HTMLButtonElement | null>;
  header: ReactNode;
  children: ReactNode;
}) {
  const { id, open, onToggle, headerRef, header, children } = props;
  return (
    <div id={id} className="scroll-mt-2 border-b border-border">
      <h3>
        <button
          ref={open ? headerRef : undefined}
          type="button"
          aria-expanded={open}
          aria-controls={open ? `${id}-isi` : undefined}
          onClick={onToggle}
          className={cn("flex min-h-11 w-full scroll-mt-2 items-center gap-2 py-1 text-left", open && "font-semibold text-accent-text")}
        >
          {typeof header === "string" ? <span className="flex-1">{header}</span> : header}
          <ChevronRight aria-hidden className={cn("size-4 shrink-0", open && "rotate-90")} />
        </button>
      </h3>
      {open && (
        <div id={`${id}-isi`} className="min-w-0 pt-2 pb-5">
          {children}
        </div>
      )}
    </div>
  );
}
