import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { clampPercent } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

export interface OpenCodeGoMeter {
  readonly percent: number;
  readonly limited?: boolean | undefined;
  readonly resetsAt?: number | string | undefined;
}

export interface OpenCodeGoUsage {
  readonly rolling: OpenCodeGoMeter;
  readonly weekly: OpenCodeGoMeter;
  readonly monthly: OpenCodeGoMeter;
}

interface OpenCodeConsoleBudgetModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly name: string;
  readonly spent?: number | undefined;
}

export interface OpenCodeConsoleBudget {
  readonly id: string;
  readonly limit: number;
  readonly spent: number;
  readonly scope: "each" | "combined";
  readonly per: "set" | "model";
  readonly coverage: "all" | "models";
  readonly models: readonly OpenCodeConsoleBudgetModel[];
  readonly shared: boolean;
  readonly resetsAt?: number | string | undefined;
}

const MAX_DATE_MS = 8_640_000_000_000_000;

function openCodeResetIso(value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS)) {
    return undefined;
  }
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

const GO_WINDOWS = [
  { key: "rolling", kind: "session", label: "Go session", windowDurationMins: 5 * 60 },
  { key: "weekly", kind: "weekly", label: "Go weekly", windowDurationMins: 7 * 24 * 60 },
  { key: "monthly", kind: "monthly", label: "Go monthly", windowDurationMins: undefined },
] as const;

export function openCodeGoWindows(go: OpenCodeGoUsage): ServerProviderUsageWindow[] {
  return GO_WINDOWS.map(({ key, kind, label, windowDurationMins }) => {
    const meter = go[key];
    const resetsAt = openCodeResetIso(meter.resetsAt);
    return {
      id: `go_${key}`,
      kind,
      label,
      usedPercent: clampPercent(meter.limited ? 100 : meter.percent),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    };
  });
}

const consoleBudgetPercent = (spent: number, limit: number) =>
  limit <= 0 ? 100 : clampPercent((spent / limit) * 100);

export function openCodeConsoleBudgetWindows(
  budgets: readonly OpenCodeConsoleBudget[],
  options: { readonly providerIds?: readonly string[] | undefined } = {},
): ServerProviderUsageWindow[] {
  const providerIds = options.providerIds ?? [];
  const windows: ServerProviderUsageWindow[] = [];
  for (const budget of budgets) {
    const scope = budget.shared || budget.scope === "combined" ? "Shared" : "Individual";
    const suffix = `on the ${scope.toLowerCase()} Console budget`;
    const resetsAt = openCodeResetIso(budget.resetsAt);
    const reset = resetsAt === undefined ? {} : { resetsAt };
    if (
      budget.per === "model" &&
      budget.coverage === "models" &&
      budget.models.length > 0 &&
      budget.models.every((model) => model.spent !== undefined)
    ) {
      for (const model of budget.models) {
        windows.push({
          id: `budget_${budget.id}_${model.providerId}_${model.modelId}`,
          kind: "other",
          label: `${model.name} ${suffix}`,
          modelIds: [`${model.providerId}/${model.modelId}`],
          usedPercent: consoleBudgetPercent(model.spent ?? budget.spent, budget.limit),
          ...reset,
        });
      }
      continue;
    }
    const covered =
      budget.coverage === "all"
        ? "all spend"
        : budget.models.map((model) => model.name).join(", ") || "selected models";
    windows.push({
      id: `budget_${budget.id}`,
      kind: "other",
      label:
        budget.per === "model"
          ? `Most used model across ${covered} ${suffix}`
          : budget.coverage === "all"
            ? `${scope} Console budget for all spend`
            : `${covered} ${suffix}`,
      ...(budget.per === "model"
        ? {
            modelIds: [],
            ...(budget.coverage === "all" ? { providerIds } : {}),
          }
        : budget.coverage === "models"
          ? {
              modelIds: budget.models.map((model) => `${model.providerId}/${model.modelId}`),
            }
          : { providerIds }),
      usedPercent: consoleBudgetPercent(budget.spent, budget.limit),
      ...reset,
    });
  }
  return windows;
}
