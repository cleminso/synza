/* Mount the original billing request in conventional file routers. */
import { Effect, FileSystem, Option, Path } from "effect";

export const route = Effect.fnUntraced(function* (
  cwd: string,
  packages: Set<string>,
  server: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { dirname, join, normalize, relative, sep } = yield* Path.Path;
  const has = (path: string) => fs.exists(join(cwd, path));
  const config = (name: string) =>
    Effect.findFirst(["ts", "mjs", "js", "cjs"], (ext) => has(`${name}.config.${ext}`)).pipe(
      Effect.map(Option.isSome),
    );
  const file = (path: string, handler: string, guidance = "") => {
    const target = relative(dirname(path), server.slice(0, -3)).split(sep).join("/");
    const source = target.startsWith(".") ? target : `./${target}`;
    return {
      path: normalize(path),
      content: `import { billing } from "${source}";\n\n${handler}\n`,
      guidance,
    };
  };

  if (packages.has("next") || (yield* config("next"))) {
    const app = (yield* has("app")) ? "app" : (yield* has("src/app")) ? "src/app" : undefined;
    if (!app) return;
    return file(
      `${app}/api/synza/[...all]/route.ts`,
      `export function POST(request: Request) {
  return billing.handler(request);
}`,
    );
  }
  if (packages.has("astro") || (yield* config("astro"))) {
    return file(
      "src/pages/api/synza/[...all].ts",
      `import type { APIRoute } from "astro";

export const prerender = false;
export const POST: APIRoute = ({ request }) => billing.handler(request);`,
    );
  }
  if (packages.has("nuxt") || (yield* config("nuxt"))) {
    return file(
      "server/api/synza/[...all].ts",
      "export default defineEventHandler((event) => billing.handler(toWebRequest(event)));",
    );
  }
  if (packages.has("@sveltejs/kit") || (yield* config("svelte"))) {
    return file(
      "src/routes/api/synza/[...all]/+server.ts",
      `import type { RequestHandler } from "./$types";

export const POST: RequestHandler = ({ request }) => billing.handler(request);`,
    );
  }
  if (packages.has("@solidjs/start") || packages.has("solid-start")) {
    return file(
      "src/routes/api/synza/*all.ts",
      `export function POST({ request }: { request: Request }) {
  return billing.handler(request);
}`,
    );
  }
  if (packages.has("@tanstack/react-start") || packages.has("tanstack-start")) {
    return file(
      "src/routes/api/synza/$.ts",
      `import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/synza/$")({
  server: { handlers: { POST: ({ request }) => billing.handler(request) } },
});`,
    );
  }
  const remix =
    packages.has("@remix-run/server-runtime") ||
    packages.has("@remix-run/react") ||
    (yield* config("remix"));
  if (remix || packages.has("react-router") || (yield* config("react-router"))) {
    return file(
      "app/routes/api.synza.$.ts",
      `export function action({ request }: { request: Request }) {
  return billing.handler(request);
}`,
      remix
        ? ""
        : 'Register route("api/synza/*", "routes/api.synza.$.ts") in app/routes.ts unless you use flatRoutes().',
    );
  }
});
