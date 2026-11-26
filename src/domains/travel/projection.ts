import { record, bounded } from "../meals/projection.ts";
import type { Place, PlaceResult, RouteResult, RouteLeg } from "./types.ts";
import type { PlaceCandidate } from "./types.ts";
import { randomUUID } from "node:crypto";
export function coordinates(value: string): boolean {
  if (!/^-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?$/u.test(value)) return false;
  const [lng, lat] = value.split(",").map(Number);
  return Math.abs(lng!) <= 180 && Math.abs(lat!) <= 90;
}
export function projectPlaces(value: unknown, query: string): PlaceResult {
  const places = projectPlaceCandidates(value, query)
    .filter((p): p is PlaceCandidate & { coordinates: string } => Boolean(p.coordinates))
    .map(({ id: _id, sourceId: _sourceId, ...p }) => {
      void _id;
      void _sourceId;
      return p;
    });
  return {
    kind: "places",
    title: "请选择准确地点",
    query,
    places,
    missing: places.length ? [] : ["place_not_found"],
  };
}
export function projectPlaceCandidates(value: unknown, query: string): PlaceCandidate[] {
  const r = record(value),
    data = record(r.data),
    list =
      r.pois ??
      r.results ??
      r.geocodes ??
      data.pois ??
      data.results ??
      data.geocodes ??
      (r.location ? [r] : []);
  return (Array.isArray(list) ? list : [])
    .slice(0, 20)
    .map((v): PlaceCandidate | null => {
      const p = record(v);
      const location = bounded(p.location, 80)?.replace(/\s/gu, ""),
        sourceId = bounded(p.id, 128),
        city = bounded(p.cityname ?? p.city, 80),
        adcode = bounded(p.adcode, 20);
      if (!sourceId && (!location || !coordinates(location))) return null;
      const address =
        bounded(p.formatted_address ?? p.address) ??
        bounded(
          [p.province, p.city, p.district, p.street, p.number]
            .filter((v) => typeof v === "string")
            .join(""),
        );
      return {
        id: randomUUID(),
        name: bounded(p.name ?? p.formatted_address, 200) ?? query,
        address,
        ...(location && coordinates(location) ? { coordinates: location } : {}),
        ...(sourceId ? { sourceId } : {}),
        ...(city ? { city } : {}),
        ...(adcode ? { adcode } : {}),
      };
    })
    .filter((x): x is PlaceCandidate => x !== null);
}
const number = (v: unknown): number | null =>
  (typeof v === "number" || typeof v === "string") &&
  String(v).trim() !== "" &&
  Number.isFinite(Number(v)) &&
  Number(v) >= 0
    ? Number(v)
    : null;
export function projectRoute(
  value: unknown,
  origin: Place,
  destination: Place,
  mode: RouteResult["mode"],
  tool: string,
): RouteResult {
  const r = record(value),
    route = record(r.route ?? r.data ?? value);
  const raw = mode === "transit" ? route.transits : route.paths;
  const alternatives = (Array.isArray(raw) ? raw : []).slice(0, 3).map((v) => {
    const p = record(v),
      instructions: string[] = [],
      legs: RouteLeg[] = [],
      geometry: string[] = [];
    let pointsLeft = 800;
    const shape = (value: unknown) => {
      if (typeof value !== "string" || value.length > 40000) return;
      const points = value.split(";");
      if (points.length < 2 || points.length > pointsLeft || !points.every(coordinates)) return;
      pointsLeft -= points.length;
      geometry.push(value);
    };
    const add = (v: unknown) => {
      const s = bounded(v, 1500);
      if (s && instructions.length < 120) instructions.push(s);
      return s;
    };
    const steps = (value: unknown, kind: RouteLeg["kind"]) => {
      if (!Array.isArray(value)) return;
      for (const valueStep of value.slice(0, 120)) {
        const s = record(valueStep),
          instruction = add(s.instruction);
        if (instruction && legs.length < 120)
          legs.push({
            kind,
            instruction,
            distanceMeters: number(s.distance),
            durationSeconds: number(s.duration ?? record(s.cost).duration),
          });
        shape(s.polyline);
      }
    };
    steps(p.steps, mode === "driving" ? "driving" : "walking");
    let transfers: number | null = null;
    if (Array.isArray(p.segments)) {
      let rideCount = 0;
      for (const seg of p.segments.slice(0, 120)) {
        const s = record(seg),
          walk = record(s.walking);
        steps(walk.steps, "walking");
        const bus = record(s.bus);
        if (Array.isArray(bus.buslines) && bus.buslines.length) {
          const b = record(bus.buslines[0]);
          add(
            [b.name, record(b.departure_stop).name, record(b.arrival_stop).name]
              .filter((x) => typeof x === "string")
              .join(" → "),
          );
          const from = bounded(record(b.departure_stop).name, 200),
            to = bounded(record(b.arrival_stop).name, 200),
            entrance = bounded(record(s.entrance).name, 200),
            exit = bounded(record(s.exit).name, 200),
            stopCount = number(b.via_num);
          if (legs.length < 120)
            legs.push({
              kind: "transit",
              instruction: bounded(b.name, 200) ?? "公共交通",
              distanceMeters: number(b.distance),
              durationSeconds: number(b.duration),
              ...(from ? { from: from + (entrance ? `（${entrance}进站）` : "") } : {}),
              ...(to ? { to: to + (exit ? `（${exit}出站）` : "") } : {}),
              ...(stopCount !== null ? { stops: stopCount } : {}),
              ...(Array.isArray(b.via_stops)
                ? {
                    viaStops: b.via_stops
                      .slice(0, 60)
                      .map((stop) => bounded(record(stop).name, 200))
                      .filter((s): s is string => !!s),
                  }
                : {}),
            });
          shape(b.polyline);
          rideCount++;
        }
        const rail = record(s.railway);
        if (rail.name) {
          add(rail.name);
          if (legs.length < 120)
            legs.push({
              kind: "railway",
              instruction: bounded(rail.name, 200)!,
              distanceMeters: number(rail.distance),
              durationSeconds: number(rail.duration),
            });
          shape(rail.polyline);
          rideCount++;
        }
      }
      transfers = Math.max(0, rideCount - 1);
    }
    return {
      distanceMeters: number(p.distance),
      durationSeconds: number(p.duration ?? record(p.cost).duration),
      walkingMeters: mode === "walking" ? number(p.distance) : number(p.walking_distance),
      transfers,
      instructions,
      legs,
      geometry,
    };
  });
  if (!alternatives.length) throw new Error("ROUTE_NOT_FOUND");
  const url = new URL("https://uri.amap.com/navigation");
  url.search = new URLSearchParams({
    from: `${origin.coordinates},${origin.name}`,
    to: `${destination.coordinates},${destination.name}`,
    mode: mode === "walking" ? "walk" : mode === "transit" ? "bus" : "car",
    src: "SilverLife",
  }).toString();
  return {
    kind: "route",
    title: `${origin.name} → ${destination.name}`,
    source: { provider: "Amap", tool, id: null },
    origin,
    destination,
    mode,
    alternatives,
    mapUrl: url.toString(),
    missing: [
      ...(alternatives.some((x) => x.durationSeconds === null || !x.instructions.length)
        ? ["partial_route_data"]
        : []),
      ...(record(r.projection).arraysLimited ? ["route_detail_limited"] : []),
    ],
  };
}
