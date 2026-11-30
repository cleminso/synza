import { jazz } from "../../../lib/jazz.server.ts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return (await jazz()).next().GET(request);
}

export async function POST(request: Request) {
  return (await jazz()).next().POST(request);
}

export async function DELETE(request: Request) {
  return (await jazz()).next().DELETE(request);
}
