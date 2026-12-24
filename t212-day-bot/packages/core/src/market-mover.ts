import type { Json } from "./database.generated.js";

export interface MoverData {
  source: string;
  session: string;
  price: number;
  change_pct: number;
  volume: number;
  updated_at: string;
}

export function readMoverData(value: Json | null): MoverData | null {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    typeof value.source !== "string" ||
    typeof value.session !== "string" ||
    typeof value.price !== "number" ||
    typeof value.change_pct !== "number" ||
    typeof value.volume !== "number" ||
    typeof value.updated_at !== "string"
  ) {
    return null;
  }
  return {
    source: value.source,
    session: value.session,
    price: value.price,
    change_pct: value.change_pct,
    volume: value.volume,
    updated_at: value.updated_at,
  };
}
