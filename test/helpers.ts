import { openDb } from "../src/db.ts";
import type { Database } from "bun:sqlite";

export function freshDb(): Database { return openDb(":memory:"); }
