// Compile the documentation collection with Next.js.
import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();
export default withMDX({ devIndicators: false, output: "export" });
