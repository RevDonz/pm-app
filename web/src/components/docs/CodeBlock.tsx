/** Code that scrolls sideways instead of widening the page; focusable so the keyboard can scroll it. */
export function CodeBlock({ code, label }: { code: string; label: string }) {
  return (
    <pre
      tabIndex={0}
      role="region"
      aria-label={label}
      className="max-w-full overflow-x-auto rounded-control border border-border bg-bg p-3 font-mono text-xs [tab-size:4]"
    >
      <code>{code}</code>
    </pre>
  );
}
