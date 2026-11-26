/** Trusted projection runs after a bounded raw body, before the final MCP/Executor budgets. */
export function routeTextProjection(text: string): string {
  let arraysLimited = false;
  let remainingPoints = 800;
  const allowed = new Set([
    "route",
    "data",
    "paths",
    "transits",
    "distance",
    "duration",
    "walking_distance",
    "steps",
    "instruction",
    "cost",
    "segments",
    "walking",
    "bus",
    "buslines",
    "name",
    "departure_stop",
    "arrival_stop",
    "railway",
    "via_stops",
    "via_num",
    "polyline",
    "entrance",
    "exit",
    "road",
    "status",
    "info",
    "infocode",
    "error",
  ]);
  const walk = (v: unknown, depth = 0): unknown => {
    if (depth > 16) throw new Error("Route nesting limit");
    if (Array.isArray(v)) {
      if (v.length > 120) arraysLimited = true;
      return v.slice(0, 120).map((x) => walk(x, depth + 1));
    }
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .filter(([k]) => allowed.has(k))
          .map(([k, v]) => {
            if (k !== "polyline") return [k, walk(v, depth + 1)];
            if (typeof v !== "string") return [k, ""];
            const rawPoints = v.split(";").filter(Boolean);
            if (
              !rawPoints.every(
                (p) =>
                  /^-?\d{1,3}(?:\.\d{1,8})?,-?\d{1,2}(?:\.\d{1,8})?$/.test(p) &&
                  p.split(",").every((n, j) => Math.abs(Number(n)) <= (j ? 90 : 180)),
              )
            )
              return [k, ""];
            const points = rawPoints.filter((p, i, a) => p !== a[i - 1]);
            // Omit a whole over-budget segment; never draw a fabricated shortcut.
            if (points.length < 2 || points.length > remainingPoints) return [k, ""];
            remainingPoints -= points.length;
            return [k, points.join(";")];
          }),
      );
    return v;
  };
  const value = walk(JSON.parse(text));
  return JSON.stringify(
    value && typeof value === "object" && !Array.isArray(value)
      ? { ...value, projection: { geometryLimited: true, arraysLimited } }
      : value,
  );
}
