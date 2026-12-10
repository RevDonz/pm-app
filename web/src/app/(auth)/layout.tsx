export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <div
            aria-hidden
            className="mx-auto mb-3 size-12 rounded-card bg-gradient-to-br from-accent to-[#a78bfa] shadow-card"
          />
          <p className="text-xl font-bold">pm-app</p>
        </div>
        <div className="rounded-card border border-border bg-surface p-6 shadow-card">{children}</div>
      </div>
    </main>
  );
}
