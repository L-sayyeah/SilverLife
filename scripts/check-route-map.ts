import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadProjectEnv, PROJECT_ENV_PATH } from "../src/config/env.ts";
import { projectRoute } from "../src/domains/travel/projection.ts";
import { fetchRouteMap, routeMapUrl } from "../src/app/route-map.ts";

// Only public landmark coordinates, never real chat history or private addresses.
loadProjectEnv();
const key = process.env.AMAP_STATIC_MAP_KEY?.trim() || process.env.AMAP_MAPS_API_KEY?.trim();
if (!key) {
  console.error(
    "[Route map] Configure AMAP_STATIC_MAP_KEY or AMAP_MAPS_API_KEY (Web Service key).",
  );
  process.exitCode = 1;
} else {
  const place = { name: "Public map check", coordinates: "116.397428,39.909230", address: null };
  const route = projectRoute(
    { route: { paths: [{ steps: [] }] } },
    place,
    { ...place, coordinates: "116.407428,39.919230" },
    "walking",
    "public-map-check",
  );
  try {
    const image = await fetchRouteMap(routeMapUrl(route, 0, key));
    const dir = path.join(path.dirname(PROJECT_ENV_PATH), "artifacts", "presentation");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "public-map.png"), image);
    console.log(
      `[Route map] PASS: received actual Amap PNG (${image.length} bytes); artifacts/presentation/public-map.png`,
    );
  } catch {
    console.error(
      "[Route map] Failed: check Web Service key permissions, quota and network. Credentials and upstream responses are not logged.",
    );
    process.exitCode = 1;
  }
}
