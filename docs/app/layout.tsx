// Keep the site header mounted across home and documentation routes.
import { RootProvider } from "fumadocs-ui/provider/next";
import { Geist, Geist_Mono } from "next/font/google";
import type { ReactNode } from "react";

import { SiteHeader } from "./siteNavigation";
import { StaticSearch } from "./staticSearch";
import "./globals.css";

const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata = { title: "Synza" };

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="en"
      className={`${sans.variable} ${mono.variable} max-md:overscroll-y-none md:[scrollbar-gutter:stable]`}
      suppressHydrationWarning
    >
      <body className="flex min-h-dvh flex-col font-sans antialiased md:pt-(--fd-banner-height) md:[--fd-banner-height:3.5rem]">
        <RootProvider search={{ SearchDialog: StaticSearch }}>
          <SiteHeader />
          {children}
        </RootProvider>
      </body>
    </html>
  );
}
