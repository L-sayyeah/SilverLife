import type { RouteResult } from "../domains/travel/types.ts";
import { coordinates } from "../domains/travel/projection.ts";

/** Route cards and navigation links are the default; map images require explicit opt-in. */
export function readRouteMapKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.WEB_ROUTE_MAP_IMAGES !== "1") return undefined;
  return env.AMAP_STATIC_MAP_KEY?.trim() || env.AMAP_MAPS_API_KEY?.trim() || undefined;
}

/** Fixed upstream only; callers cannot supply URLs, keys, locations or arbitrary map queries. */
export function routeMapUrl(route: RouteResult, alternative: number, key: string): URL {
  const a = route.alternatives[alternative];
  if (!a || !coordinates(route.origin.coordinates) || !coordinates(route.destination.coordinates))
    throw new Error("INVALID_ROUTE_MAP");
  const url = new URL("https://restapi.amap.com/v3/staticmap");
  const endpoints = [route.origin.coordinates, route.destination.coordinates];
  const points = endpoints.map((p) => p.split(",").map(Number));
  // Fit both endpoints to the fixed 760x420 viewport using Web Mercator world pixels.
  const latY = (lat: number) =>
    Math.log(Math.tan(Math.PI / 4 + (Math.min(85, Math.max(-85, lat)) * Math.PI) / 360));
  const lngSpan = Math.abs(points[0]![0]! - points[1]![0]!) / 360;
  const latSpan = Math.abs(latY(points[0]![1]!) - latY(points[1]![1]!)) / (2 * Math.PI);
  const zoom = Math.max(
    1,
    Math.min(
      17,
      Math.floor(
        Math.log2(
          Math.min(
            600 / (256 * Math.max(lngSpan, 0.00001)),
            280 / (256 * Math.max(latSpan, 0.00001)),
          ),
        ),
      ),
    ),
  );
  url.search = new URLSearchParams({
    key,
    size: "760*420",
    scale: "2",
    zoom: String(zoom),
    location: `${((points[0]![0]! + points[1]![0]!) / 2).toFixed(6)},${((points[0]![1]! + points[1]![1]!) / 2).toFixed(6)}`,
    markers: `mid,0x388663,A:${endpoints[0]}|mid,0xCE7A43,B:${endpoints[1]}`,
  }).toString();
  const paths: string[] = [];
  for (const segment of a.geometry ?? []) {
    if (paths.length === 4) break;
    const coords = segment.split(";");
    if (coords.length < 2 || coords.length > 800 || !coords.every(coordinates)) continue;
    const path = `5,0x388663,0.85,,0:${coords
      .map((p) =>
        p
          .split(",")
          .map((n) => Number(n).toFixed(6))
          .join(","),
      )
      .join(";")}`;
    // Keep complete source segments, rather than cutting and joining unrelated points.
    if (paths.join("|").length + path.length > 4500) continue;
    paths.push(path);
  }
  if (paths.length) url.searchParams.set("paths", paths.join("|"));
  return url;
}

export async function fetchRouteMap(url: URL, request: typeof fetch = fetch): Promise<Buffer> {
  const response = await request(url, { signal: AbortSignal.timeout(8000), redirect: "error" });
  if (
    !response.ok ||
    !response.headers.get("content-type")?.startsWith("image/png") ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new Error("ROUTE_MAP_UNAVAILABLE");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2_000_000) throw new Error("ROUTE_MAP_TOO_LARGE");
      chunks.push(chunk);
    }
  } catch (error) {
    await response.body.cancel().catch(() => {});
    throw error;
  }
  const image = Buffer.concat(chunks);
  if (!image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    throw new Error("ROUTE_MAP_UNAVAILABLE");
  return image;
}
