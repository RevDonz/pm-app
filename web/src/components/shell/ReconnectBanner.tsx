/** Top banner shown while the realtime connection is down (AppShell passes the socket status). */
export function ReconnectBanner({ show }: { show: boolean }) {
  return (
    <div role="status" aria-live="polite">
      {show && (
        <div className="bg-chip-high-bg px-4 py-2 text-center text-sm font-semibold text-chip-high-fg">
          Menyambung ulang…
        </div>
      )}
    </div>
  );
}
