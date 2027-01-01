/** Cloudflare Worker entry point for A Fine Wall. */
import handler from "vinext/server/app-router-entry";
import { isAppDataPath } from "./app-data";
import { handleWallAppDataRequest, requestWallId, wallDatabase } from "./walls";
import { WALLS } from "../app/walls";
import {
  handleWallPhotoRequest,
  WALL_PHOTO_PATH,
} from "./wall-photo";

const LEGACY_SITE_HOST = "a-fine-wall.bnugent1021.chatgpt.site";
const CLOUDFLARE_SITE_ORIGIN = "https://a-fine-wall.bnugent1021.workers.dev";

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

const worker: ExportedHandler<Env> = {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.hostname.toLowerCase() === LEGACY_SITE_HOST) {
      return Response.redirect(
        new URL(`${url.pathname}${url.search}`, CLOUDFLARE_SITE_ORIGIN),
        308,
      );
    }

    if (isAppDataPath(url.pathname)) {
      return handleWallAppDataRequest(request, env);
    }

    if (url.pathname === WALL_PHOTO_PATH) {
      let wallId;
      try {
        wallId = requestWallId(request);
      } catch {
        return Response.json({ error: "Choose a valid wall." }, { status: 400 });
      }
      const response = await handleWallPhotoRequest(
        request,
        env.WALL_PHOTOS,
        wallDatabase(env, wallId),
        wallId,
      );
      if (
        response.status !== 404 ||
        (request.method !== "GET" && request.method !== "HEAD")
      ) {
        return response;
      }

      return new Response(null, {
        status: 307,
        headers: {
          "Cache-Control": "no-store",
          Location: WALLS.find(wall => wall.id === wallId)!.defaultPhoto,
        },
      });
    }

    return handler.fetch(request, env, ctx);
  },
};

export default worker;
