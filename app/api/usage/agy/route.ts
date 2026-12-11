import { NextResponse } from "next/server";
import { fetchAgyUsage } from "@/lib/agy";

export const dynamic = "force-dynamic";

// Cached + failure-logged in lib/agy.ts so polls stay cheap and share one
// in-flight refresh when the keyring token expires.
export async function GET() {
  return NextResponse.json(await fetchAgyUsage(), { headers: { "Cache-Control": "no-store" } });
}
