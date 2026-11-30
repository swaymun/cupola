/**
 * The whole store as one Layer over a `SqlClient`: Cupola's migrations run first, then one service
 * per table family. `t3.ts` provides T3's own connection; `testing.ts` a throwaway database.
 */
import * as Layer from "effect/Layer";

import * as ComputerSessions from "./ComputerSessions.ts";
import * as Devices from "./Devices.ts";
import * as HostName from "./HostName.ts";
import * as LiveActivity from "./LiveActivity.ts";
import { runMigrations } from "./Migrations.ts";
import * as Push from "./Push.ts";
import * as Retention from "./Retention.ts";
import * as Sync from "./Sync.ts";
import * as Voice from "./Voice.ts";

/** Creates or upgrades Cupola's tables. Building it twice migrates nothing the second time. */
export const layerMigrations = Layer.effectDiscard(runMigrations());

export const layerServices = Layer.mergeAll(
  ComputerSessions.layer,
  Devices.layer,
  HostName.layer,
  LiveActivity.layer,
  Push.layer,
  Retention.layer,
  Sync.layer,
  Voice.layer,
);

export const layer = layerServices.pipe(Layer.provide(layerMigrations));
