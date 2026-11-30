/**
 * Which of T3's request tags and `orchestration.dispatchCommand` command types a paired device may
 * send through `t3.socket`, per device kind (docs/protocol/RPC.md, "T3 socket": "The allow-list").
 *
 * The tables are generated from the contract, tests/fixtures/t3-socket/allow-list.json, into
 * allowList.generated.ts (scripts/generate-allow-list.ts; test/allowList.test.ts fails with the
 * command when they drift or name something T3's contracts lack). A tag T3 adds is refused until
 * tests/fixtures/t3-socket/generate.py allows it.
 */
import {
  BROWSER_COMMANDS,
  BROWSER_TAGS,
  PHONE_COMMANDS,
  PHONE_TAGS,
  SIGNED_COMMANDS,
} from "./allowList.generated.ts";

/** The table a device gets: a tablet uses the phone's. */
export type Table = "phone" | "browser";

export interface AllowList {
  readonly tags: ReadonlySet<string>;
  /** `payload.type` values of `orchestration.dispatchCommand`. */
  readonly commands: ReadonlySet<string>;
  /** Commands that must carry the device's action signature (`x-cupola-approval`). */
  readonly signedCommands: ReadonlySet<string>;
}

export const DISPATCH_COMMAND = "orchestration.dispatchCommand";
export const APPROVAL_HEADER = "x-cupola-approval";

const table = (tags: ReadonlyArray<string>, commands: ReadonlyArray<string>): AllowList => ({
  tags: new Set(tags),
  commands: new Set(commands),
  signedCommands: new Set(SIGNED_COMMANDS),
});

export const ALLOW_LISTS: Readonly<Record<Table, AllowList>> = {
  phone: table(PHONE_TAGS, PHONE_COMMANDS),
  browser: table(BROWSER_TAGS, BROWSER_COMMANDS),
};
