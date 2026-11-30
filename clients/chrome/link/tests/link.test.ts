// The bun run of the shared cases (tests/cases.ts).
import { expect, test } from "bun:test";
import { cases } from "./cases.ts";

test("there are cases to run", () => expect(cases.length).toBeGreaterThan(0));
for (const item of cases) test(item.name, () => item.run());
