// Render the empty home shell.
import { HomeLayout } from "fumadocs-ui/layouts/home";

import { layout } from "../lib/layout";

export default function Home() {
  return <HomeLayout {...layout} />;
}
