// Keep the docs root empty until an index page exists.
import { DocsBody, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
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

  const { body: Content, title, toc } = page.data;
  return (
    <DocsPage toc={toc}>
      <DocsTitle>{title}</DocsTitle>
      <DocsBody>
        <Content components={components} />
      </DocsBody>
    </DocsPage>
  );
}
