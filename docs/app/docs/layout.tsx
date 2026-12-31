// Connect the documentation sidebar to the MDX collection.
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import {
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "fumadocs-ui/layouts/docs/slots/sidebar";
import type { ReactNode } from "react";

import { source } from "../../lib/source";
import { DesktopSidebar, MobileHeader, SidebarTitle } from "./navigation";

export default function Layout({ children }: { children: ReactNode }) {
  const tree = source.pageTree;

  return (
    <DocsLayout
      githubUrl="https://github.com/cleminso/synza"
      containerProps={{ className: "md:min-h-[calc(100dvh-var(--fd-banner-height))]" }}
      tree={{ ...tree }}
      sidebar={{ collapsible: false }}
      slots={{
        header: MobileHeader,
        navTitle: SidebarTitle,
        sidebar: {
          provider: SidebarProvider,
          root: DesktopSidebar,
          trigger: SidebarTrigger,
          useSidebar,
        },
      }}
    >
      {children}
    </DocsLayout>
  );
}
