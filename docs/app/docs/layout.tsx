// Connect the documentation sidebar to the MDX collection.
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import {
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "fumadocs-ui/layouts/docs/slots/sidebar";
import type { ReactNode } from "react";

import { layout } from "../../lib/layout";
import { source } from "../../lib/source";
import { DesktopSidebar, MobileHeader } from "./navigation";

export default function Layout({ children }: { children: ReactNode }) {
  const tree = source.pageTree;

  return (
    <DocsLayout
      {...layout}
      tree={{ ...tree }}
      sidebar={{ collapsible: false }}
      slots={{
        header: MobileHeader,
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
