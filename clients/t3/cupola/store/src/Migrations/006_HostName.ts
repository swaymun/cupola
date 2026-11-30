/**
 * host_name: the final shape after wonder-store migration 0112. Without a row the host uses the
 * computer's own name. Nothing is left out.
 */
import { statements } from "./statements.ts";

export default statements([
  `CREATE TABLE cupola_host_name (
    id INTEGER PRIMARY KEY NOT NULL CHECK (id = 1),
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
    updated_at TEXT NOT NULL
  )`,
]);
