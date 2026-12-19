import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("instalación", () => {
  it("las dependencias se instalan sin correr scripts, también en producción", () => {
    expect(readFileSync(new URL("../../.npmrc", import.meta.url), "utf8")).toMatch(/^ignore-scripts=true$/m);
  });
});
