import { describe, expect, it } from "vite-plus/test";

import { resolveProviderDriverLabel } from "./providerClients.ts";

describe("resolveProviderDriverLabel", () => {
  it("resolves built-in drivers and ignores Object prototype names", () => {
    expect(resolveProviderDriverLabel("codex")).toBe("Codex");
    expect(resolveProviderDriverLabel("constructor")).toBe("Constructor");
  });
});
