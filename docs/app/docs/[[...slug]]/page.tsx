// Keep the docs root empty until an index page exists.
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import components from "fumadocs-ui/mdx";
import { notFound } from "next/navigation";

import { source } from "../../../lib/source";

export default async function Page({ params }: PageProps<"/docs/[[...slug]]">) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) {
    if (slug) notFound();
    return <main id="nd-page" className="[grid-area:main]" />;
  }

  const { body: Content, title, description, toc } = page.data;
  return (
    <DocsPage toc={toc} footer={{ className: "docs-pagination" }}>
      <header>
        <DocsTitle className="text-3xl tracking-tight">{title}</DocsTitle>
        {description && (
          <DocsDescription className="mt-2 mb-4 text-[0.9375rem] text-fd-foreground/80">
            {description}
          </DocsDescription>
        )}
      </header>
      <DocsBody className="text-sm/6 text-fd-foreground/80">
        <Content components={components} />
      </DocsBody>
    </DocsPage>
  );
}
