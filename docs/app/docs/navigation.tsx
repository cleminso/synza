// Render documentation navigation below the site header or in the mobile menu.
"use client";

import * as base from "fumadocs-ui/components/sidebar/base";
import { createPageTreeRenderer } from "fumadocs-ui/components/sidebar/page-tree";
import { Sidebar, SidebarTrigger, useSidebar } from "fumadocs-ui/layouts/docs/slots/sidebar";
import { SearchTrigger } from "fumadocs-ui/layouts/shared/slots/search-trigger";
import { useEffect, useRef } from "react";
import type { ComponentProps } from "react";

import { Brand, SectionLinks, SiteActions } from "../siteNavigation";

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
  const { mode, open, setOpen } = useSidebar();
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (mode === "full" && open) setOpen(false);
  }, [mode, open, setOpen]);

  return (
    <header
      id="nd-subnav"
      className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-1 border-b border-fd-border bg-fd-background px-3 [grid-area:header] max-md:layout:[--fd-header-height:3.5rem] md:hidden"
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a")) setOpen(false);
      }}
    >
      <Brand />
      <SearchTrigger className="site-group ms-auto w-10" />
      <SidebarTrigger ref={trigger} className="site-group w-10 justify-center">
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
          aria-label="Site and documentation"
          className="fixed inset-x-0 top-14 bottom-0 overflow-y-auto overscroll-contain"
          onKeyDown={(event) => {
            if (event.key === "Escape") trigger.current?.focus();
          }}
        >
          <MobileMenu />
        </nav>
      )}
    </header>
  );
}

function MobileMenu() {
  return (
    <div className="mobile-menu-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
        <SectionLinks />
        <SiteActions />
      </div>
      <div className="flex flex-col gap-0.5 p-3">
        <PageTree />
      </div>
    </div>
  );
}
