import { describe, expect, it } from "vite-plus/test";

import { openCodeConsoleBudgetWindows, openCodeGoWindows } from "./usageWindows.ts";

describe("OpenCode usage windows", () => {
  it("maps Go meters with limited caps and epoch or ISO reset times", () => {
    expect(
      openCodeGoWindows({
        rolling: { percent: 12, resetsAt: 1_793_491_200_000 },
        weekly: { percent: 99, limited: true, resetsAt: "2026-11-01T00:00:00Z" },
        monthly: { percent: 125, resetsAt: 1_793_491_200_000 },
      }),
    ).toEqual([
      {
        id: "go_rolling",
        kind: "session",
        label: "Go session",
        usedPercent: 12,
        windowDurationMins: 300,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
      {
        id: "go_weekly",
        kind: "weekly",
        label: "Go weekly",
        usedPercent: 100,
        windowDurationMins: 10_080,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
      {
        id: "go_monthly",
        kind: "monthly",
        label: "Go monthly",
        usedPercent: 100,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("maps Console model and aggregate budgets with provider coverage", () => {
    const windows = openCodeConsoleBudgetWindows(
      [
        {
          id: "all",
          limit: 20,
          spent: 15,
          scope: "combined",
          per: "set",
          coverage: "all",
          models: [],
          shared: true,
          resetsAt: 1_793_491_200_000,
        },
        {
          id: "models",
          limit: 10,
          spent: 12,
          scope: "each",
          per: "model",
          coverage: "models",
          models: [
            { providerId: "opencode", modelId: "a", name: "Model A", spent: 12 },
            { providerId: "opencode", modelId: "b", name: "Model B", spent: 2 },
          ],
          shared: false,
          resetsAt: 1_793_491_200_000,
        },
        {
          id: "selected",
          limit: 10,
          spent: 1,
          scope: "each",
          per: "set",
          coverage: "models",
          models: [{ providerId: "opencode", modelId: "a", name: "Model A" }],
          shared: false,
          resetsAt: 1_793_491_200_000,
        },
      ],
      { providerIds: ["opencode"] },
    );
    expect(
      windows.map(({ id, usedPercent, modelIds, providerIds }) => ({
        id,
        usedPercent,
        modelIds,
        providerIds,
      })),
    ).toEqual([
      { id: "budget_all", usedPercent: 75, modelIds: undefined, providerIds: ["opencode"] },
      {
        id: "budget_models_opencode_a",
        usedPercent: 100,
        modelIds: ["opencode/a"],
        providerIds: undefined,
      },
      {
        id: "budget_models_opencode_b",
        usedPercent: 20,
        modelIds: ["opencode/b"],
        providerIds: undefined,
      },
      {
        id: "budget_selected",
        usedPercent: 10,
        modelIds: ["opencode/a"],
        providerIds: undefined,
      },
    ]);
  });
});
