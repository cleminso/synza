// Share navigation between the home and documentation layouts.
import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

export const layout = {
  nav: { title: "Synza" },
  links: [{ text: "Docs", url: "/docs" }],
  githubUrl: "https://github.com/cleminso/synza",
} satisfies BaseLayoutProps;
