import { BrandLogo } from "@/components/brand/Logo";
import { appName } from "@/lib/appName";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <p className="flex justify-center text-xl font-bold">
            <BrandLogo name={appName()} className="h-12" />
          </p>
        </div>
        <div className="rounded-card border border-border bg-surface p-6 shadow-card">{children}</div>
      </div>
    </main>
  );
}
