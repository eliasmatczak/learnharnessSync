/**
 * POST /api/desktop/before-close — called once by the desktop shell on a regular
 * quit, before it stops this server. Runs plugin close handlers under one shared
 * deadline. The Proxy already requires the desktop capability header.
 */
import { browserOnlyMode, desktopLifecycle } from "@/src/server";

export const dynamic = "force-dynamic";

export async function POST() {
	if (browserOnlyMode()) return Response.json({ error: "Only the desktop app closes through this route." }, { status: 404 });
	return Response.json(await desktopLifecycle().runBeforeClose(), { headers: { "Cache-Control": "no-store" } });
}
