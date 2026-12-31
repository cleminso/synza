// Share the site links and active section across navigation layouts.
"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

const sections = [
  { label: "README", href: "/readme" },
  { label: "DOCS", href: "/docs" },
];

export function SiteHeader() {
  const pathname = usePathname();
  return (
    <header
      data-home={pathname === "/readme"}
      className="sticky top-0 z-40 flex h-12 shrink-0 items-center gap-4 border-b bg-fd-background px-4 max-md:data-[home=false]:hidden md:fixed md:inset-x-0 md:justify-between"
    >
      <Link href="/readme" className="py-1 text-[0.9375rem] font-semibold">
        Synza
      </Link>
      <nav aria-label="Site" className="flex items-center gap-4 text-sm font-medium">
        <SectionLinks className="py-1 text-fd-muted-foreground hover:text-fd-foreground aria-[current=location]:text-fd-foreground" />
      </nav>
    </header>
  );
}

export function SectionLinks({ className }: { className: string }) {
  const pathname = usePathname();
  return sections.map(({ label, href }) => (
    <Link
      key={href}
      href={href}
      aria-current={pathname === href || pathname.startsWith(`${href}/`) ? "location" : undefined}
      className={className}
    >
      {label}
    </Link>
  ));
}
