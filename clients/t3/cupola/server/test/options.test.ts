import { describe, expect, it } from "vite-plus/test";

import { parseOptions } from "../src/options.ts";

describe("parseOptions", () => {
  it("defaults the data directory to ~/.cupola/t3 and leaves the port to be chosen", () => {
    expect(parseOptions([], {}, "/home/someone")).toEqual({
      baseDir: "/home/someone/.cupola/t3",
      port: undefined,
      bootstrapFd: undefined,
    });
  });

  it("takes the data directory from CUPOLA_T3_HOME, and a flag over that", () => {
    expect(parseOptions([], { CUPOLA_T3_HOME: "/data/a" }, "/h")).toMatchObject({ baseDir: "/data/a" });
    expect(
      parseOptions(["--base-dir", "/data/b", "--port=4100", "--bootstrap-fd", "3"], { CUPOLA_T3_HOME: "/data/a" }, "/h"),
    ).toEqual({ baseDir: "/data/b", port: 4100, bootstrapFd: 3 });
  });

  it("refuses what it does not understand, naming it", () => {
    expect(parseOptions(["--host", "0.0.0.0"], {}, "/h")).toEqual({ problem: "unknown argument: --host" });
    expect(parseOptions(["--port", "0"], {}, "/h")).toEqual({
      problem: "--port needs a whole number from 1 to 65535, got 0",
    });
    expect(parseOptions(["--base-dir"], {}, "/h")).toEqual({ problem: "--base-dir needs a directory" });
    expect(parseOptions(["--bootstrap-fd", "1"], {}, "/h")).toEqual({
      problem: "--bootstrap-fd needs a whole number from 3 to 1024, got 1",
    });
  });
});
