// Provide Fumadocs services to both layouts.
import { RootProvider } from "fumadocs-ui/provider/next";
import type { ReactNode } from "react";

import "./globals.css";

export const metadata = { title: "Synza" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="flex min-h-dvh flex-col">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
