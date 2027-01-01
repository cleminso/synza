// Share the site links and active section across navigation layouts.
"use client";

import { ThemeSwitch } from "fumadocs-ui/layouts/shared/slots/theme-switch";
import Link from "next/link";
import { usePathname } from "next/navigation";

const sections = [
  { label: "README", href: "/readme" },
  { label: "DOCS", href: "/docs" },
];

export function Brand() {
  return (
    <Link href="/readme" className="site-group justify-self-start px-4">
      Synza
    </Link>
  );
}

export function SiteHeader() {
  return (
    <header className="fixed inset-x-0 top-0 z-40 hidden h-(--fd-banner-height) grid-cols-[1fr_auto_1fr] items-center border-b border-fd-border bg-fd-background px-3 md:grid">
      <Brand />
      <nav aria-label="Site">
        <SectionLinks />
      </nav>
      <SiteActions />
    </header>
  );
}

export function SiteActions() {
  return (
    <div className="flex justify-self-end gap-1">
      <a className="site-group px-3" href="https://github.com/cleminso/synza">
        GitHub
      </a>
      <ThemeSwitch className="site-group w-10 justify-center border-0 p-0" />
    </div>
  );
}

export function SectionLinks() {
  const pathname = usePathname();
  return (
    <div className="site-group">
      {sections.map(({ label, href }) => (
        <Link
          key={href}
          href={href}
          aria-current={
            pathname === href || pathname.startsWith(`${href}/`) ? "location" : undefined
          }
          className="flex h-full items-center rounded-[inherit] px-3 text-neutral-600 aria-[current=location]:text-inherit dark:text-white/65 dark:hover:text-white"
        >
          {label}
        </Link>
      ))}
    </div>
  );
}
