// Provide the documentation menu on mobile without the desktop sidebar.
import { TreeContextProvider } from "fumadocs-ui/contexts/tree";
import { SidebarProvider } from "fumadocs-ui/layouts/docs/slots/sidebar";

import { source } from "../../lib/source";
import { MobileHeader } from "../docs/navigation";

export default function Readme() {
  return (
    <>
      <TreeContextProvider tree={{ ...source.pageTree }}>
        <SidebarProvider collapsible={false}>
          <MobileHeader />
        </SidebarProvider>
      </TreeContextProvider>
      <main />
    </>
  );
}
