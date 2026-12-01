import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { toModelInfo } from "../../daemon/plugin-loader.ts";

const model = (extra: Partial<Model<Api>>) => ({ provider: "p", id: "m", name: "M", api: "faux", reasoning: true, ...extra }) as Model<Api>;

describe("toModelInfo thinkingLevels", () => {
  it("includes max only when the model maps it", () => {
    expect(toModelInfo(model({ thinkingLevelMap: { xhigh: "xhigh", max: "max" } })).thinkingLevels).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });
  it("drops levels mapped to null and unmapped max", () => {
    expect(toModelInfo(model({ thinkingLevelMap: { minimal: null, high: null, xhigh: "xhigh" } })).thinkingLevels).toEqual(["off", "low", "medium", "xhigh"]);
  });
  it("is ['off'] for non-reasoning models", () => {
    expect(toModelInfo(model({ reasoning: false })).thinkingLevels).toEqual(["off"]);
  });
});
