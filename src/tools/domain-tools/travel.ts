import Type from "typebox";
import { defineTool, ToolExecutionError } from "../registry.ts";
import {
  coordinates,
  projectPlaceCandidates,
  projectRoute,
} from "../../domains/travel/projection.ts";
import type {
  Place,
  PlaceCandidate,
  RouteRequest,
  RouteDeparture,
  RouteSelection,
} from "../../domains/travel/types.ts";
import { BusinessResultStore, type BusinessData } from "../../domains/results.ts";
import { RouteSelectionSchema } from "../../domains/travel/selection.ts";
import { resolveDate, resolveTime } from "../../domains/agenda/time.ts";
import { randomUUID } from "node:crypto";

export function createRouteTool(options: {
  has: (remote: string) => boolean;
  call: (
    remote: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ text: string; tool: string }>;
  results: BusinessResultStore;
  publish: (data: BusinessData) => Promise<Record<string, unknown>>;
  context: () => { referenceAt?: string; timeZone?: string };
}) {
  const text = Type.String({ minLength: 1, maxLength: 200 });
  const json = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw new ToolExecutionError(
        "BUSINESS_FORMAT_UNSUPPORTED",
        "地点资料格式暂不支持，请稍后再试。",
      );
    }
  };
  const find = async (
    query: string,
    city: string | undefined,
    signal?: AbortSignal,
  ): Promise<PlaceCandidate[]> => {
    if (coordinates(query))
      return [{ id: randomUUID(), name: query, coordinates: query, address: null }];
    let found: PlaceCandidate[] = [];
    if (options.has("maps_text_search")) {
      const r = await options.call(
        "maps_text_search",
        { keywords: query, ...(city ? { city, citylimit: true } : {}) },
        signal,
      );
      found = projectPlaceCandidates(json(r.text), query);
      const related = found.filter((p) => p.name.includes(query) || query.includes(p.name));
      if (related.length) found = related;
      const campuses = found.filter((p) => /(?:校区|创新港|医学部)[)）]?$/u.test(p.name));
      if (/大学|学院/u.test(query) && !/校区|创新港|医学部/u.test(query) && campuses.length > 1)
        return campuses.slice(0, 6);
      const exact = found.filter((p) => p.name === query);
      if (exact.length === 1) return exact;
    }
    if (!found.length && options.has("maps_geo")) {
      const r = await options.call(
        "maps_geo",
        { address: query, ...(city ? { city } : {}) },
        signal,
      );
      found = projectPlaceCandidates(json(r.text), query);
    }
    return found.slice(0, 6);
  };
  const locate = async (
    p: PlaceCandidate,
    city: string | undefined,
    signal?: AbortSignal,
  ): Promise<Place> => {
    if (p.coordinates)
      return {
        name: p.name,
        address: p.address,
        coordinates: p.coordinates,
        ...(p.city ? { city: p.city } : {}),
        ...(p.adcode ? { adcode: p.adcode } : {}),
      };
    if (p.sourceId && options.has("maps_search_detail")) {
      const r = await options.call("maps_search_detail", { id: p.sourceId }, signal),
        details = projectPlaceCandidates(json(r.text), p.name);
      const matched = details.find(
        (d) => d.coordinates && (!d.sourceId || d.sourceId === p.sourceId),
      );
      if (matched?.coordinates)
        return {
          name: p.name,
          address: matched.address ?? p.address,
          coordinates: matched.coordinates,
          ...(matched.city || city ? { city: matched.city ?? city! } : {}),
          ...(matched.adcode ? { adcode: matched.adcode } : {}),
        };
    }
    // Some servers only return coordinates from address geocoding; never pick a first match.
    if (options.has("maps_geo")) {
      const r = await options.call(
          "maps_geo",
          { address: [p.name, p.address].filter(Boolean).join(" "), ...(city ? { city } : {}) },
          signal,
        ),
        points = projectPlaceCandidates(json(r.text), p.name).filter((d) => d.coordinates);
      if (points.length === 1)
        return {
          name: p.name,
          address: p.address,
          coordinates: points[0]!.coordinates!,
          ...(points[0]!.city ? { city: points[0]!.city } : {}),
          ...(points[0]!.adcode ? { adcode: points[0]!.adcode } : {}),
        };
    }
    throw new ToolExecutionError(
      "PLACE_NEEDS_ADDRESS",
      "暂时无法确定所选地点，请补充校区、出入口或附近地标，不需要提供坐标。",
    );
  };
  return defineTool({
    name: "planRoute",
    description:
      "按地点名称或地址规划高德路线；自动搜索地点并获取位置，用户不需要坐标。重名或多校区时返回地点名称/地址选择卡，不猜第一项。city可省略，transit表示公交或地铁；dateExpression/time保留用户出行时间原话，未来班次须出发前核实。selection仅引用真实地点卡ID；查询不自动保存日程。",
    parameters: Type.Object(
      {
        origin: text,
        destination: text,
        city: Type.Optional(Type.String({ maxLength: 80 })),
        cityd: Type.Optional(text),
        mode: Type.Union([
          Type.Literal("walking"),
          Type.Literal("driving"),
          Type.Literal("transit"),
        ]),
        dateExpression: Type.Optional(text),
        time: Type.Optional(text),
        selection: Type.Optional(RouteSelectionSchema),
      },
      { additionalProperties: false },
    ),
    async execute(args, { signal }) {
      let request: RouteRequest = {
          origin: args.origin,
          destination: args.destination,
          ...(args.city ? { city: args.city } : {}),
          ...(args.cityd ? { cityd: args.cityd } : {}),
          mode: args.mode,
          ...(args.dateExpression ? { dateExpression: args.dateExpression } : {}),
          ...(args.time ? { time: args.time } : {}),
        },
        departure: RouteDeparture | undefined,
        origins: PlaceCandidate[],
        destinations: PlaceCandidate[];
      if (args.selection) {
        const selection = args.selection as RouteSelection,
          stored = await options.results.get(selection.resultId);
        if (stored.data.kind !== "place_choices")
          throw new ToolExecutionError("PLACE_SELECTION_INVALID", "地点选择已失效，请重新查询。");
        const previous = stored.data;
        if (
          request.origin !== previous.request.origin ||
          request.destination !== previous.request.destination ||
          request.mode !== previous.request.mode ||
          request.city !== previous.request.city ||
          request.cityd !== previous.request.cityd ||
          request.dateExpression !== previous.request.dateExpression ||
          request.time !== previous.request.time
        )
          throw new ToolExecutionError(
            "PLACE_SELECTION_STALE",
            "出行条件已经改变，请重新查询地点。",
          );
        const from = previous.origins.find((p) => p.id === selection.originId),
          to = previous.destinations.find((p) => p.id === selection.destinationId);
        if (!from || !to)
          throw new ToolExecutionError("PLACE_SELECTION_INVALID", "请从本次查询的地点中选择。");
        origins = [from];
        destinations = [to];
        request = previous.request;
        departure = previous.departure;
      } else {
        if (request.time && !request.dateExpression)
          throw new ToolExecutionError("TRIP_DATE_REQUIRED", "您打算哪一天出发？告诉我日期即可。");
        if (request.dateExpression || request.time) {
          const ctx = options.context(),
            timeZone = ctx.timeZone ?? "Asia/Shanghai";
          try {
            departure = {
              date: request.dateExpression
                ? resolveDate(
                    request.dateExpression,
                    ctx.referenceAt ?? new Date().toISOString(),
                    timeZone,
                  )
                : null,
              time: request.time ? resolveTime(request.time.replace(/钟$/u, "")) : null,
              timeZone,
            };
          } catch {
            throw new ToolExecutionError(
              "TRIP_TIME_NEEDS_CLARIFICATION",
              "请再确认一下出行日期和时间，例如明天上午9点。",
            );
          }
        }
        [origins, destinations] = await Promise.all([
          find(request.origin, request.city, signal),
          find(request.destination, request.cityd ?? request.city, signal),
        ]);
      }
      if (origins.length !== 1 || destinations.length !== 1)
        return {
          status: "needs_place_selection",
          ...(await options.publish({
            kind: "place_choices",
            title: "请确认出发地和目的地",
            request,
            ...(departure ? { departure } : {}),
            origins,
            destinations,
            missing: [
              ...(!origins.length ? ["origin_not_found"] : []),
              ...(!destinations.length ? ["destination_not_found"] : []),
            ],
          })),
          message:
            "请按名称和地址选地点；没有匹配地点时补充校区、出入口或附近地标，不需要提供坐标。",
        };
      const [origin, destination] = await Promise.all([
        locate(origins[0]!, request.city, signal),
        locate(destinations[0]!, request.cityd ?? request.city, signal),
      ]);
      const city = request.city || origin.city || origin.adcode,
        cityd = request.cityd || destination.city || destination.adcode || city;
      if (request.mode === "transit" && (!city || !cityd))
        throw new ToolExecutionError(
          "TRIP_CITY_REQUIRED",
          "请告诉我起点和终点所在城市，我会按地名定位。",
        );
      const r = await options.call(
        `maps_direction_${request.mode === "transit" ? "transit_integrated" : request.mode}`,
        {
          origin: origin.coordinates,
          destination: destination.coordinates,
          ...(request.mode === "transit" ? { city: city!, cityd: cityd! } : {}),
        },
        signal,
      );
      const route = projectRoute(json(r.text), origin, destination, request.mode, r.tool);
      return options.publish({
        ...route,
        ...(departure ? { departure } : {}),
        missing: [...route.missing, ...(departure ? ["future_timetable_not_verified"] : [])],
      });
    },
  });
}
