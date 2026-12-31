// Render documentation navigation below the site header or in the mobile menu.
"use client";

import * as base from "fumadocs-ui/components/sidebar/base";
import { createPageTreeRenderer } from "fumadocs-ui/components/sidebar/page-tree";
import { useDocsLayout } from "fumadocs-ui/layouts/docs";
import { Sidebar, SidebarTrigger, useSidebar } from "fumadocs-ui/layouts/docs/slots/sidebar";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";

import { SectionLinks } from "../siteNavigation";

const PageTree = createPageTreeRenderer(base);

export function DesktopSidebar(props: ComponentProps<typeof Sidebar>) {
  const { mode } = useSidebar();
  return mode === "full" ? <Sidebar {...props} /> : null;
}

// The default slot would add a second home link above search.
export function SidebarTitle() {
  return null;
}

export function MobileHeader() {
  const { slots } = useDocsLayout();
  const { mode, open, setOpen } = useSidebar();
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (mode === "full" && open) setOpen(false);
  }, [mode, open, setOpen]);

  return (
    <header
      id="nd-subnav"
      className="sticky top-(--fd-docs-row-1) z-40 flex h-(--fd-header-height) items-center border-b bg-fd-background ps-4 pe-2 [grid-area:header] max-md:layout:[--fd-header-height:3rem] md:hidden"
    >
      <Link href="/readme" className="me-auto font-semibold">
        Synza
      </Link>
      {slots.searchTrigger && <slots.searchTrigger.sm hideIfDisabled className="size-10" />}
      {slots.themeSwitch && <slots.themeSwitch className="size-10 justify-center border-0" />}
      <SidebarTrigger ref={trigger} className="grid size-10 place-items-center">
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 20 20"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <path d={open ? "M4 4l12 12M16 4 4 16" : "M2 5h16M2 10h16M2 15h16"} />
        </svg>
      </SidebarTrigger>
      {open && (
        <nav
          id="nd-sidebar-mobile"
          aria-label="Documentation"
          className="fixed inset-x-0 top-(--fd-docs-row-2) bottom-0 overflow-y-auto overscroll-contain"
          onKeyDown={(event) => {
            if (event.key === "Escape") trigger.current?.focus();
          }}
          onClick={(event) => {
            if (event.target instanceof Element && event.target.closest("a")) setOpen(false);
          }}
        >
          <MobileMenu />
        </nav>
      )}
    </header>
  );
}

function MobileMenu() {
  const [site, setSite] = useState(false);

  return (
    <>
      <button
        type="button"
        className="flex w-full items-center gap-2 border-b px-5 py-3 font-mono text-xs text-fd-muted-foreground uppercase"
        onClick={() => setSite(!site)}
      >
        <svg aria-hidden="true" width="12" height="12" fill="none" stroke="currentColor">
          <path d={site ? "M2 6h9M6 2 2 6l4 4" : "M1 3h10M1 6h10M1 9h10"} />
        </svg>
        {site ? "Docs" : "Menu"}
      </button>
      <div key={site ? "site" : "docs"} className="mobile-menu-panel">
        {site ? (
          <div className="flex flex-col divide-y border-b font-mono uppercase">
            <SectionLinks className="px-5 py-4 aria-[current=location]:bg-fd-primary/5" />
          </div>
        ) : (
          <div className="flex flex-col gap-0.5 p-3">
            <PageTree />
          </div>
        )}
      </div>
    </>
  );
}
