"use client";
/**
 * Panel del dueño de Selichat. El acceso lo decide el API (PLATFORM_ADMIN_EMAILS): para
 * cualquier otra cuenta esta sección responde «no existe».
 */
import { brandCssVars } from "@chatea/shared";
import { ArrowLeft, Loader2, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Logo } from "@/components/ui";
import { api } from "@/lib/api";
import { useSession } from "@/lib/auth-client";

const TABS = [
  { href: "/admin", label: "Resumen" },
  { href: "/admin/pagos", label: "Pagos" },
  { href: "/admin/cobro", label: "Cómo te pagan" },
];

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { data: session, isPending } = useSession();
  const [allowed, setAllowed] = useState<boolean | null>(null);

  useEffect(() => {
    if (isPending) return;
    if (!session) {
      router.replace(`/entrar?next=${encodeURIComponent(pathname)}`);
      return;
    }
    api<{ admin: boolean }>("/api/admin/me")
      .then((r) => setAllowed(r.admin))
      .catch(() => setAllowed(false));
  }, [isPending, session, router, pathname]);

  if (allowed === null)
    return (
      <div className="flex min-h-dvh items-center justify-center gap-2 text-sm text-zinc-500">
        <Loader2 className="size-4 animate-spin" /> Cargando…
      </div>
    );
  if (!allowed)
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-3 text-center">
        <p className="text-5xl font-bold text-zinc-300">404</p>
        <p className="text-sm text-zinc-500">Esta página no existe.</p>
        <Link href="/panel" className="btn">
          Ir a mi panel
        </Link>
      </div>
    );

  return (
    <div style={brandCssVars(null) as React.CSSProperties} className="min-h-dvh">
      <header className="sticky top-0 z-30 border-b border-zinc-200 bg-white/90 backdrop-blur dark:border-zinc-800 dark:bg-zinc-950/90">
        <div className="mx-auto flex h-16 max-w-7xl items-center gap-4 px-5">
          <Logo />
          <span className="flex items-center gap-1 rounded-full bg-brand-50 px-2 py-0.5 text-xs font-semibold text-brand-800 dark:bg-brand-950 dark:text-brand-300">
            <ShieldCheck className="size-3.5" /> Dueño
          </span>
          <nav className="ml-4 flex gap-1 text-sm">
            {TABS.map((t) => {
              const active =
                t.href === "/admin" ? pathname === "/admin" : pathname.startsWith(t.href);
              return (
                <Link
                  key={t.href}
                  href={t.href}
                  className={`rounded-full px-3 py-1.5 ${
                    active
                      ? "bg-brand-600 font-medium text-brand-ink"
                      : "text-zinc-600 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-zinc-800"
                  }`}
                >
                  {t.label}
                </Link>
              );
            })}
          </nav>
          <Link
            href="/panel"
            className="ml-auto flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
          >
            <ArrowLeft className="size-4" /> Mi tienda
          </Link>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-5 py-8">{children}</main>
    </div>
  );
}
