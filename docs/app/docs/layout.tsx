// Connect the documentation sidebar to the MDX collection.
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { ReactNode } from "react";

import { layout } from "../../lib/layout";
import { source } from "../../lib/source";

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout {...layout} tree={source.pageTree}>
      {children}
    </DocsLayout>
  );
}
