import { describe, it, expect } from "vitest";
import { routeMapUrl, fetchRouteMap, readRouteMapKey } from "../src/app/route-map.ts";
import { projectRoute } from "../src/domains/travel/projection.ts";

const place = { name: "public test", coordinates: "116.3,39.3", address: null };
const route = projectRoute(
  { route: { paths: [{ steps: [{ instruction: "test", polyline: "116.3,39.3;116.4,39.4" }] }] } },
  place,
  { ...place, coordinates: "116.4,39.4" },
  "walking",
  "test",
);
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
describe("bounded private route map requests", () => {
  it("keeps images disabled by default even when an MCP key exists", () => {
    expect(readRouteMapKey({ AMAP_MAPS_API_KEY: "synthetic-key" })).toBeUndefined();
    expect(
      readRouteMapKey({ WEB_ROUTE_MAP_IMAGES: "0", AMAP_STATIC_MAP_KEY: "synthetic-key" }),
    ).toBeUndefined();
    expect(readRouteMapKey({ WEB_ROUTE_MAP_IMAGES: "1", AMAP_MAPS_API_KEY: "synthetic-key" })).toBe(
      "synthetic-key",
    );
    expect(
      readRouteMapKey({
        WEB_ROUTE_MAP_IMAGES: "1",
        AMAP_MAPS_API_KEY: "fallback",
        AMAP_STATIC_MAP_KEY: "dedicated",
      }),
    ).toBe("dedicated");
  });
  it("uses a fixed provider and real source segments without joining gaps", () => {
    const url = routeMapUrl(route, 0, "synthetic-private-key");
    expect(url.origin).toBe("https://restapi.amap.com");
    expect(url.pathname).toBe("/v3/staticmap");
    expect(url.searchParams.get("paths")).toContain("116.300000,39.300000;116.400000,39.400000");
    expect(url.searchParams.get("markers")).toContain("A:116.3,39.3");
    const old = structuredClone(route);
    delete old.alternatives[0]!.geometry;
    expect(routeMapUrl(old, 0, "key").searchParams.has("paths")).toBe(false);
    expect(() => routeMapUrl(route, 3, "key")).toThrow("INVALID_ROUTE_MAP");
    expect(() =>
      routeMapUrl({ ...route, origin: { ...place, coordinates: "999,90" } }, 0, "key"),
    ).toThrow();
  });
  it("bounds geometry in outbound URLs instead of accepting a huge image query", () => {
    const large = structuredClone(route);
    large.alternatives[0]!.geometry = Array.from({ length: 20 }, () => "116.3,39.3;116.4,39.4");
    expect(routeMapUrl(large, 0, "key").searchParams.get("paths")!.split("|")).toHaveLength(4);
  });
  it("checks image type, signature, request timeout and redirect policy", async () => {
    const url = routeMapUrl(route, 0, "key");
    const bytes = await fetchRouteMap(url, async (_url, options) => {
      expect(options?.redirect).toBe("error");
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      return new Response(signature, { headers: { "Content-Type": "image/png" } });
    });
    expect(bytes).toEqual(signature);
    await expect(
      fetchRouteMap(
        url,
        async () =>
          new Response('{"private":"error"}', { headers: { "Content-Type": "application/json" } }),
      ),
    ).rejects.toThrow("ROUTE_MAP_UNAVAILABLE");
    await expect(
      fetchRouteMap(
        url,
        async () => new Response("not png", { headers: { "Content-Type": "image/png" } }),
      ),
    ).rejects.toThrow("ROUTE_MAP_UNAVAILABLE");
    await expect(
      fetchRouteMap(
        url,
        async () =>
          new Response(new Uint8Array(2_000_001), { headers: { "Content-Type": "image/png" } }),
      ),
    ).rejects.toThrow("ROUTE_MAP_TOO_LARGE");
  });
});
