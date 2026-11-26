import type { Source } from "../meals/types.ts";
export interface Place {
  name: string;
  coordinates: string;
  address: string | null;
  city?: string;
  adcode?: string;
}
export interface PlaceCandidate extends Omit<Place, "coordinates"> {
  id: string;
  coordinates?: string;
  sourceId?: string;
}
export interface RouteSelection {
  resultId: string;
  originId: string;
  destinationId: string;
}
export interface RouteRequest {
  origin: string;
  destination: string;
  city?: string;
  cityd?: string;
  mode: "walking" | "driving" | "transit";
  dateExpression?: string;
  time?: string;
}
export interface RouteDeparture {
  date: string | null;
  time: string | null;
  timeZone: string;
}
export interface PlaceChoicesResult {
  kind: "place_choices";
  title: string;
  request: RouteRequest;
  departure?: RouteDeparture;
  origins: PlaceCandidate[];
  destinations: PlaceCandidate[];
  missing: string[];
}
export interface PlaceResult {
  kind: "places";
  title: string;
  query: string;
  places: Place[];
  missing: string[];
}
export interface RouteResult {
  departure?: RouteDeparture;
  kind: "route";
  title: string;
  source: Source;
  origin: Place;
  destination: Place;
  mode: "walking" | "driving" | "transit";
  alternatives: {
    distanceMeters: number | null;
    durationSeconds: number | null;
    walkingMeters: number | null;
    transfers: number | null;
    instructions: string[];
    /** Bounded source details for the UI; absent on older saved routes. */
    legs?: RouteLeg[];
    /** Source geometry only. Never included in model-facing results. */
    geometry?: string[];
  }[];
  mapUrl: string;
  missing: string[];
}
export interface RouteLeg {
  kind: "walking" | "transit" | "driving" | "railway";
  instruction: string;
  distanceMeters: number | null;
  durationSeconds: number | null;
  from?: string;
  to?: string;
  stops?: number;
  viaStops?: string[];
}
