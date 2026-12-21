import {
  isProviderDriverKind,
  ProviderDriverKind,
  UsageLimitSourceError,
  type ProviderConsumeResetCreditResult,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { codexPlanLabel } from "../provider/CodexProvider.ts";
import { codexRateLimitsToLimits } from "../provider/codexUsageLimits.ts";
import { claudeUsageResponseToLimits } from "../provider/claudeUsageLimits.ts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import {
  openCodeConsoleBudgetWindows,
  openCodeGoWindows,
  type OpenCodeConsoleBudget,
  type OpenCodeGoUsage,
  type OpenCodeGoMeter,
} from "@t3tools/provider-opencode/server/usageWindows";

/** A hub with its management key already read from wherever the setting keeps it. */
export interface CliproxyHub {
  readonly url: UsageLimitSourceConfig["url"];
  readonly managementKey: string;
}

const AuthFile = Schema.Struct({
  id: Schema.String,
  auth_index: Schema.String,
  provider: Schema.String,
  email: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  id_token: Schema.optional(
    Schema.Struct({
      chatgpt_account_id: Schema.optional(Schema.String),
      chatgpt_plan_type: Schema.optional(Schema.String),
      plan_type: Schema.optional(Schema.String),
    }),
  ),
  supports_quota: Schema.optional(Schema.Boolean),
  quota_provider: Schema.optional(Schema.String),
  quota_plugin_id: Schema.optional(Schema.String),
  quota_probe: Schema.optional(Schema.Unknown),
  org_id: Schema.optional(Schema.String),
  org_name: Schema.optional(Schema.String),
  server: Schema.optional(Schema.String),
});
const AuthFiles = Schema.Struct({ files: Schema.Array(AuthFile) });
const AuthFileModels = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const ApiResponse = Schema.Struct({ status_code: Schema.Number, body: Schema.String });
const isResetDelay = Schema.is(Schema.Int.check(Schema.isGreaterThan(0)));
const CodexWindow = Schema.Struct({
  used_percent: Schema.Number,
  reset_at: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_after_seconds: Schema.optional(Schema.Unknown),
  limit_window_seconds: Schema.optional(Schema.Number),
});
const CodexUsage = Schema.Struct({
  plan_type: Schema.optional(Schema.String),
  rate_limit: Schema.NullOr(
    Schema.Struct({
      primary_window: Schema.optional(Schema.NullOr(CodexWindow)),
      secondary_window: Schema.optional(Schema.NullOr(CodexWindow)),
    }),
  ),
});
const OPTIONAL_HUB_CALL_TIMEOUT = "2 seconds";
// The usage endpoint can report a window without a utilization, as the CLI's own schema allows.
const ClaudeWindow = Schema.Struct({
  utilization: Schema.NullOr(Schema.Number),
  resets_at: Schema.NullOr(Schema.String),
});
const ClaudeUsage = Schema.Struct({
  five_hour: Schema.optional(Schema.NullOr(ClaudeWindow)),
  seven_day: Schema.optional(Schema.NullOr(ClaudeWindow)),
  spend: Schema.optional(Schema.Unknown),
  extra_usage: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        is_enabled: Schema.Boolean,
        monthly_limit: Schema.NullOr(Schema.Number),
        used_credits: Schema.NullOr(Schema.Number),
        utilization: Schema.NullOr(Schema.Number),
      }),
    ),
  ),
  limits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        kind: Schema.String,
        percent: Schema.optional(Schema.NullOr(Schema.Number)),
        resets_at: Schema.optional(Schema.NullOr(Schema.String)),
        scope: Schema.optional(
          Schema.NullOr(
            Schema.Struct({
              model: Schema.optional(Schema.NullOr(Schema.Struct({ display_name: Schema.String }))),
            }),
          ),
        ),
      }),
    ),
  ),
});
const CreditList = Schema.Struct({
  credits: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      reset_type: Schema.String,
      expires_at: Schema.String,
    }),
  ),
});

const decodeAuthFiles = Schema.decodeUnknownEffect(AuthFiles);
const decodeAuthFileModels = Schema.decodeUnknownEffect(AuthFileModels);
const decodeJsonUnknown = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeApiResponse = Schema.decodeUnknownEffect(ApiResponse);
const decodeCreditList = Schema.decodeUnknownEffect(Schema.fromJsonString(CreditList));
const decodeClaudeUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeUsage));
const decodeCodexUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(CodexUsage));
const GROK_USAGE_URL = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
const GrokUsageResponse = Schema.Struct({
  config: Schema.optional(
    Schema.Struct({
      creditUsagePercent: Schema.optional(Schema.Number),
      currentPeriod: Schema.optional(
        Schema.Struct({
          type: Schema.optional(Schema.String),
          start: Schema.optional(Schema.Unknown),
          end: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
});

function parsePeriodBoundary(value: string | undefined) {
  if (
    !value ||
    value !== value.trim() ||
    !/^(?:\d{4}|[+-]\d{6})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|24:00(?::00(?:\.0+)?)?)(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    )
  ) {
    return Number.NaN;
  }
  // Date parsing can normalize impossible calendar dates instead of rejecting them.
  const datePart = value.slice(0, value.indexOf("T"));
  const date = DateTime.make(`${datePart}T00:00:00.000Z`);
  if (Option.isNone(date)) return Number.NaN;
  const parts = DateTime.toPartsUtc(date.value);
  if (parts.month !== Number(datePart.slice(-5, -3)) || parts.day !== Number(datePart.slice(-2))) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function grokUsageResponseToLimits(response: typeof GrokUsageResponse.Type, checkedAt: string) {
  const period = response.config?.currentPeriod;
  const periodType = period?.type?.replace(/^USAGE_PERIOD_TYPE_/, "");
  const kind = periodType === "WEEKLY" ? "weekly" : periodType === "MONTHLY" ? "monthly" : "other";
  const start = typeof period?.start === "string" ? parsePeriodBoundary(period.start) : NaN;
  const end = parsePeriodBoundary(period?.end);
  const windowDurationMins = Math.round((end - start) / 60_000);
  let usedPercent = response.config?.creditUsagePercent;
  if (usedPercent === undefined && (kind === "weekly" || kind === "monthly") && start < end) {
    // Grok omits a zero percentage while retaining the complete subscription period.
    usedPercent = 0;
  }
  if (usedPercent === undefined || !Number.isFinite(usedPercent)) {
    return makeUsageLimits({ checkedAt, windows: [] });
  }
  const reset = period?.end ? DateTime.make(period.end) : Option.none();
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label: kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Subscription",
    usedPercent: clampPercent(usedPercent),
    ...(Option.isSome(reset) ? { resetsAt: DateTime.formatIso(reset.value) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return makeUsageLimits({ checkedAt, windows: [window] });
}

const decodeGrokUsage = Schema.decodeUnknownEffect(Schema.fromJsonString(GrokUsageResponse));
const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

// Hub responses can contain credentials; expose only failure kind, HTTP status or Node code.
const describeManagementFailure = (error: unknown) => {
  if (Cause.isTimeoutError(error)) return "The hub did not answer within 15 seconds.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      return `The hub answered with HTTP ${reason.response.status}.`;
    }
    const code = transportErrorCode(error);
    if (code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)) {
      return `The hub's TLS certificate is not trusted (${code}). If it comes from a private CA, add that CA to NODE_EXTRA_CA_CERTS.`;
    }
    if (code !== undefined) return `The hub request failed (${code}).`;
  }
  return "The hub management request failed.";
};
const decodeConsumeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      code: Schema.Literals(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    }),
  ),
);

const toSourceError = (error: unknown) =>
  isUsageLimitSourceError(error)
    ? error
    : new UsageLimitSourceError({ detail: describeManagementFailure(error) });

type ManagementVersion = "v8" | "v0";
const MANAGEMENT_ROUTES = {
  accounts: { v8: "credentials", v0: "auth-files" },
  accountModels: { v8: "credentials/models", v0: "auth-files/models" },
  apiCall: { v8: "requests/api-call", v0: "api-call" },
  clearCooldown: { v8: "routing/cooldown/reset", v0: "reset-quota" },
  pluginQuota: {
    v8: (pluginId: string) => `plugins/${encodeURIComponent(pluginId)}/quota`,
    v0: "quota/fetch",
  },
} as const;
const isMissingRoute = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  [404, 405, 501].includes(error.reason.response.status);
const isUnsupportedPluginRoute = (error: unknown) =>
  HttpClientError.isHttpClientError(error) &&
  error.reason._tag === "StatusCodeError" &&
  [404, 501].includes(error.reason.response.status);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};
const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    const parsed = nonEmptyString(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const normalizeHubDriverKind = (rawProvider: string): ProviderDriverKind => {
  const provider = rawProvider.trim();
  switch (provider) {
    case "codex":
      return ProviderDriverKind.make("codex");
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "xai":
      return ProviderDriverKind.make("cursor");
    case "opencode":
    case "opencode-go":
      return ProviderDriverKind.make("opencode");
    default:
      break;
  }
  let slug = provider.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug.length === 0) slug = "hub";
  if (!/^[a-zA-Z]/.test(slug)) slug = `hub-${slug}`;
  slug = slug.slice(0, 64);
  return ProviderDriverKind.make(isProviderDriverKind(slug) ? slug : "hub");
};

const slugPart = (value: string | undefined) =>
  value
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "quota";

function quotaWindowDescriptor(rawWindow: string | undefined): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowDurationMins?: number;
  readonly slug: string;
} {
  const normalized = rawWindow?.toLowerCase().replace(/[\s_-]+/g, "");
  switch (normalized) {
    case "5h":
    case "5hr":
    case "5hrs":
    case "5hour":
    case "5hours":
    case "rolling":
    case "session":
      return { kind: "session", windowDurationMins: 300, slug: "5h" };
    case "7d":
    case "7day":
    case "7days":
    case "week":
    case "weekly":
      return { kind: "weekly", windowDurationMins: 10_080, slug: "7d" };
    case "month":
    case "monthly":
    case "30d":
      return { kind: "monthly", slug: "monthly" };
    default:
      break;
  }
  if (normalized !== undefined) {
    const hours = /^(\d+(?:\.\d+)?)(?:h|hr|hrs|hour|hours)$/.exec(normalized);
    if (hours) {
      const minutes = Math.round(Number(hours[1]) * 60);
      if (Number.isSafeInteger(minutes) && minutes > 0) {
        return {
          kind: minutes <= 24 * 60 ? "session" : "other",
          windowDurationMins: minutes,
          slug: normalized,
        };
      }
    }
    const days = /^(\d+(?:\.\d+)?)(?:d|day|days)$/.exec(normalized);
    if (days) {
      const minutes = Math.round(Number(days[1]) * 24 * 60);
      if (Number.isSafeInteger(minutes) && minutes > 0) {
        return {
          kind: minutes === 10_080 ? "weekly" : minutes >= 28 * 24 * 60 ? "monthly" : "other",
          windowDurationMins: minutes,
          slug: normalized,
        };
      }
    }
  }
  return { kind: "other", slug: slugPart(rawWindow) };
}

function quotaResetAt(value: unknown, serverTimeOffsetMs: number): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const parsed = DateTime.make(value);
  if (Option.isNone(parsed)) return undefined;
  const offset = Number.isFinite(serverTimeOffsetMs) ? serverTimeOffsetMs : 0;
  const adjusted = DateTime.make(DateTime.toEpochMillis(parsed.value) - offset);
  return Option.isSome(adjusted) ? DateTime.formatIso(adjusted.value) : undefined;
}

function pluginQuotaLimits(
  payload: unknown,
  checkedAt: string,
  options: { readonly providerIds?: readonly string[] | undefined } = {},
) {
  const rawRoot = asRecord(payload);
  const root =
    rawRoot?.groups === undefined && rawRoot?.subscription === undefined
      ? (asRecord(rawRoot?.data) ?? rawRoot)
      : rawRoot;
  const subscription = asRecord(root?.subscription);
  const plan = firstString(
    subscription?.tierName,
    subscription?.tier_name,
    subscription?.plan,
    subscription?.tierId,
    subscription?.tier_id,
  );
  const serverTimeOffsetMs =
    finiteNumber(root?.serverTimeOffsetMs) ?? finiteNumber(root?.server_time_offset_ms) ?? 0;
  const groups = Array.isArray(root?.groups) ? root.groups : [];
  const windows: ServerProviderUsageWindow[] = [];
  const usedIds = new Set<string>();
  const providerIds = options.providerIds;
  for (const [groupIndex, groupValue] of groups.entries()) {
    const group = asRecord(groupValue);
    if (!group) continue;
    const displayName = firstString(group.displayName, group.display_name, group.name);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucketValue of buckets) {
      const bucket = asRecord(bucketValue);
      if (!bucket) continue;
      const remainingFraction = finiteNumber(bucket.remainingFraction ?? bucket.remaining_fraction);
      if (remainingFraction === undefined) continue;
      const rawWindow = firstString(bucket.window, bucket.window_name);
      const description = firstString(bucket.description);
      const descriptor = quotaWindowDescriptor(rawWindow);
      const resetsAt = quotaResetAt(bucket.resetTime ?? bucket.reset_time, serverTimeOffsetMs);
      const baseId = `plugin_${groupIndex + 1}_${descriptor.slug}`;
      let id = baseId;
      for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${baseId}_${suffix}`;
      usedIds.add(id);
      const bucketLabel = description ?? rawWindow;
      const label =
        displayName && bucketLabel
          ? `${displayName} · ${bucketLabel}`
          : (bucketLabel ?? displayName ?? "Quota");
      windows.push({
        id,
        kind: descriptor.kind,
        label,
        ...(providerIds === undefined ? {} : { providerIds }),
        usedPercent: clampPercent((1 - remainingFraction) * 100),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(descriptor.windowDurationMins === undefined
          ? {}
          : { windowDurationMins: descriptor.windowDurationMins }),
      });
    }
  }
  return {
    plan,
    usageLimits:
      windows.length === 0
        ? makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" })
        : makeUsageLimits({ checkedAt, windows }),
  };
}

type AccountReadOutcome =
  | { readonly kind: "account"; readonly account: UsageLimitSourceAccount }
  | { readonly kind: "unsupported"; readonly provider: string };

const OPENCODE_CONSOLE_URL = "https://opencode.ai/console";

function parseOpenCodeGoMeters(payload: unknown): OpenCodeGoUsage | undefined {
  const root = asRecord(payload);
  const usage = asRecord(root?.usage);
  if (!usage) return undefined;
  const meter = (value: unknown): OpenCodeGoMeter | undefined => {
    const record = asRecord(value);
    if (!record) return undefined;
    const percent = finiteNumber(record.percent);
    if (percent === undefined) return undefined;
    const rawReset = record.resetsAt ?? record.resets_at;
    const resetsAt =
      typeof rawReset === "string"
        ? rawReset
        : typeof rawReset === "number" && Number.isFinite(rawReset)
          ? rawReset
          : undefined;
    const limited = record.limited === true || record.status === "rate-limited";
    return {
      percent,
      ...(limited ? { limited: true } : {}),
      ...(resetsAt === undefined ? {} : { resetsAt }),
    };
  };
  const rolling = meter(usage.rolling);
  const weekly = meter(usage.weekly);
  const monthly = meter(usage.monthly);
  return rolling && weekly && monthly ? { rolling, weekly, monthly } : undefined;
}

function parseConsoleBudgets(payload: unknown): OpenCodeConsoleBudget[] | undefined {
  const rawItems = Array.isArray(payload)
    ? payload
    : Array.isArray(asRecord(payload)?.budgets)
      ? (asRecord(payload)!.budgets as unknown[])
      : undefined;
  if (!rawItems) return undefined;
  const budgets: OpenCodeConsoleBudget[] = [];
  for (const item of rawItems) {
    const record = asRecord(item);
    if (!record) continue;
    const id = firstString(record.ruleID, record.rule_id, record.id);
    const limit = finiteNumber(record.limitDollars ?? record.limit_dollars ?? record.limit);
    const spent = finiteNumber(record.spentDollars ?? record.spent_dollars ?? record.spent);
    const rawReset = record.resetsAt ?? record.resets_at;
    const resetsAt =
      typeof rawReset === "number" || typeof rawReset === "string" ? rawReset : undefined;
    if (!id || limit === undefined || spent === undefined) continue;
    const rawScope = record.scope;
    const scope = rawScope === "combined" || rawScope === "shared" ? "combined" : "each";
    const per = record.per === "model" ? "model" : "set";
    const coverage = record.coverage === "all" ? "all" : "models";
    const shared = typeof record.shared === "boolean" ? record.shared : scope === "combined";
    const modelsRaw = Array.isArray(record.models) ? record.models : [];
    const models = modelsRaw.flatMap((modelValue) => {
      const model = asRecord(modelValue);
      if (!model) return [];
      const providerId = firstString(model.providerID, model.providerId, model.provider_id);
      const modelId = firstString(model.modelID, model.modelId, model.model_id);
      if (!providerId || !modelId) return [];
      const name =
        firstString(model.name, model.modelName, model.model_name) ?? `${providerId}/${modelId}`;
      const modelSpent = finiteNumber(model.spent ?? model.spentDollars ?? model.spent_dollars);
      return [
        {
          providerId,
          modelId,
          name,
          ...(modelSpent === undefined ? {} : { spent: modelSpent }),
        },
      ];
    });
    budgets.push({
      id,
      limit,
      spent,
      scope,
      per,
      coverage,
      models,
      shared,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  if (rawItems.length > 0 && budgets.length === 0) return undefined;
  return budgets;
}

const CODEX_BASE = "https://chatgpt.com/backend-api/wham";
const CREDIT_URL = `${CODEX_BASE}/rate-limit-reset-credits`;

const CREDIT_REDEEM_NAMESPACE = new Uint8Array([
  0x6f, 0x1c, 0x2a, 0x9e, 0x2d, 0x4b, 0x4c, 0x1e, 0x9a, 0x7f, 0x3b, 0x8d, 0x5e, 0x0c, 0x1a, 0x42,
]);

// UUIDv5 per account and credit also deduplicates retries across T3 environments.
const creditRedeemRequestId = Effect.fn("CliproxyApi.creditRedeemRequestId")(function* (
  accountId: string,
  creditId: string,
) {
  const digest = yield* Digest.Digest;
  const name = new TextEncoder().encode(`${accountId}:${creditId}`);
  const input = new Uint8Array(CREDIT_REDEEM_NAMESPACE.length + name.length);
  input.set(CREDIT_REDEEM_NAMESPACE);
  input.set(name, CREDIT_REDEEM_NAMESPACE.length);
  const bytes = (yield* digest.digest(Digest.sha1, input).pipe(Effect.orDie)).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
});

type AuthFile = typeof AuthFile.Type;
/** Sends one upstream request with the account's token, as GET or as a JSON POST of `data`. */
type HubCall = (
  url: string,
  data?: unknown,
) => Effect.Effect<string, UsageLimitSourceError | Schema.SchemaError>;
type HubRawCall = (input: {
  readonly url: string;
  readonly data?: unknown;
  readonly headers?: Record<string, string>;
}) => Effect.Effect<
  { readonly status: number; readonly body: string },
  UsageLimitSourceError | Schema.SchemaError
>;
type HubReading = Omit<UsageLimitSourceAccount, "id" | "driver">;
interface HubProvider {
  readonly driver: ProviderDriverKind;
  readonly header: (account: AuthFile) => Record<string, string>;
  readonly read: (input: {
    readonly account: AuthFile;
    readonly call: HubCall;
    readonly rawCall: HubRawCall;
    readonly checkedAt: string;
  }) => Effect.Effect<HubReading, UsageLimitSourceError | Schema.SchemaError>;
}

const listedIdentity = (account: AuthFile) => {
  const workspaceId =
    account.id_token?.chatgpt_account_id?.trim() || account.org_id?.trim() || undefined;
  return {
    ...(account.email ? { email: account.email } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
};

const credits = Effect.fn("CliproxyApi.credits")(function* (call: HubCall) {
  const response = yield* decodeCreditList(yield* call(CREDIT_URL));
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  return response.credits
    .filter(
      (credit) =>
        credit.reset_type === "codex_rate_limits" &&
        credit.status === "available" &&
        Date.parse(credit.expires_at) > now,
    )
    .toSorted((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at));
});

const CODEX_HUB: HubProvider = {
  driver: ProviderDriverKind.make("codex"),
  header: (account) => ({
    Authorization: "Bearer $TOKEN$",
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(account.id_token?.chatgpt_account_id
      ? { "Chatgpt-Account-Id": account.id_token.chatgpt_account_id }
      : {}),
  }),
  read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
    const [[usage, receivedAtMs], available] = yield* Effect.all(
      [
        call(`${CODEX_BASE}/usage`).pipe(
          Effect.flatMap(decodeCodexUsage),
          Effect.zip(Clock.currentTimeMillis),
        ),
        credits(call).pipe(
          Effect.timeoutOption(OPTIONAL_HUB_CALL_TIMEOUT),
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        ),
      ],
      { concurrency: 2 },
    );
    const toWindow = (window: typeof CodexWindow.Type | null | undefined) =>
      window
        ? {
            usedPercent: window.used_percent,
            resetsAt:
              window.reset_at ??
              (isResetDelay(window.reset_after_seconds)
                ? receivedAtMs / 1000 + window.reset_after_seconds
                : null),
            ...(window.limit_window_seconds === undefined
              ? {}
              : { windowDurationMins: window.limit_window_seconds / 60 }),
          }
        : null;
    const next = available?.[0];
    const planType =
      usage.plan_type ?? account.id_token?.plan_type ?? account.id_token?.chatgpt_plan_type;
    return {
      ...listedIdentity(account),
      plan: codexPlanLabel(planType),
      usageLimits: {
        ...codexRateLimitsToLimits({
          checkedAt,
          snapshot: {
            planType: planType ?? null,
            primary: toWindow(usage.rate_limit?.primary_window),
            secondary: toWindow(usage.rate_limit?.secondary_window),
          },
        }),
        ...(available
          ? {
              resetCredits: {
                availableCount: available.length,
                ...(next
                  ? {
                      nextCreditId: next.id,
                      nextExpiresAt: DateTime.formatIso(DateTime.makeUnsafe(next.expires_at)),
                    }
                  : {}),
              },
            }
          : {}),
      },
    };
  }),
};

const GROK_CLI_VERSION = "1.0.77";

const OPENCODE_HUB: HubProvider = {
  driver: ProviderDriverKind.make("opencode"),
  header: () => ({ Authorization: "Bearer $TOKEN$" }),
  read: Effect.fnUntraced(function* ({ account, rawCall, checkedAt }) {
    const orgId = account.org_id?.trim() || undefined;
    const rawServer = account.server?.trim();
    const serverUrl = rawServer ? URL.parse(rawServer) : URL.parse(OPENCODE_CONSOLE_URL);
    if (
      !serverUrl ||
      !/^https?:$/.test(serverUrl.protocol) ||
      serverUrl.username ||
      serverUrl.password ||
      serverUrl.search ||
      serverUrl.hash
    ) {
      return yield* new UsageLimitSourceError({
        detail: "The OpenCode hub account has an invalid server URL.",
      });
    }
    const goHeaders = orgId ? { "x-opencode-org-id": orgId } : undefined;
    const consoleHeaders = orgId ? { "x-org-id": orgId } : undefined;
    const goPaths = ["/zen/go/v1/usage", "/inference/go/v1/usage"] as const;
    const consoleUrl = new URL(serverUrl.href);
    consoleUrl.pathname = `${consoleUrl.pathname.replace(/\/+$/u, "")}/api/policies/current-budgets`;
    const readGo = Effect.gen(function* () {
      let response = yield* rawCall({
        url: new URL(goPaths[0], serverUrl.origin).toString(),
        ...(goHeaders ? { headers: goHeaders } : {}),
      });
      if (response.status === 404 || response.status === 405) {
        response = yield* rawCall({
          url: new URL(goPaths[1], serverUrl.origin).toString(),
          ...(goHeaders ? { headers: goHeaders } : {}),
        });
      }
      if (response.status === 403 || response.status === 404 || response.status === 405) {
        return undefined;
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new UsageLimitSourceError({
          detail: `The OpenCode Go usage request failed (HTTP ${response.status}).`,
        });
      }
      const usage = parseOpenCodeGoMeters(yield* decodeJsonUnknown(response.body));
      if (!usage) {
        return yield* new UsageLimitSourceError({
          detail: "The hub returned an unreadable OpenCode usage response.",
        });
      }
      return usage;
    });
    const readBudgets = Effect.gen(function* () {
      const response = yield* rawCall({
        url: consoleUrl.toString(),
        ...(consoleHeaders ? { headers: consoleHeaders } : {}),
      });
      if (response.status === 403 || response.status === 404) {
        return [] as OpenCodeConsoleBudget[];
      }
      if (response.status < 200 || response.status >= 300) {
        return yield* new UsageLimitSourceError({
          detail: `The OpenCode budgets request failed (HTTP ${response.status}).`,
        });
      }
      const budgets = parseConsoleBudgets(yield* decodeJsonUnknown(response.body));
      if (!budgets) {
        return yield* new UsageLimitSourceError({
          detail: "The hub returned unreadable OpenCode budgets.",
        });
      }
      return budgets;
    });
    const [go, budgets] = yield* Effect.all([readGo, readBudgets], { concurrency: 2 });
    const windows = [
      ...(go ? openCodeGoWindows(go) : []),
      ...openCodeConsoleBudgetWindows(budgets, { providerIds: ["opencode"] }),
    ];
    return {
      ...listedIdentity(account),
      usageLimits:
        windows.length === 0
          ? makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" })
          : makeUsageLimits({ checkedAt, windows }),
    };
  }),
};

// Keyed by the auth-files `provider`; accounts of any other provider are skipped.
const HUB_PROVIDERS = new Map<string, HubProvider>([
  ["codex", CODEX_HUB],
  ["opencode", OPENCODE_HUB],
  [
    "claude",
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "anthropic-beta": "oauth-2025-04-20",
        // The OAuth usage endpoint can return 429 without a Claude Code user agent.
        "User-Agent": "claude-code/2.1.273",
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeClaudeUsage(
          yield* call("https://api.anthropic.com/api/oauth/usage"),
        );
        const model_scoped = (usage.limits ?? []).flatMap((limit) =>
          limit.kind === "weekly_scoped" && limit.scope?.model && typeof limit.percent === "number"
            ? [
                {
                  display_name: limit.scope.model.display_name,
                  utilization: limit.percent,
                  resets_at: limit.resets_at ?? null,
                },
              ]
            : [],
        );
        const rateLimits = {
          five_hour: usage.five_hour ?? null,
          seven_day: usage.seven_day ?? null,
          model_scoped,
          spend: usage.spend,
          extra_usage: usage.extra_usage ?? null,
        };
        return {
          ...listedIdentity(account),
          plan: "Claude Subscription",
          usageLimits: claudeUsageResponseToLimits({
            checkedAt,
            response: { rate_limits_available: true, rate_limits: rateLimits },
          }).limits,
        };
      }),
    },
  ],
  [
    "xai",
    {
      // Grok Build logins report as the cursor driver; the legacy grok driver is retired.
      driver: ProviderDriverKind.make("cursor"),
      header: () => ({
        Authorization: "Bearer $TOKEN$",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": GROK_CLI_VERSION,
        "User-Agent": `grok-cli/${GROK_CLI_VERSION}`,
      }),
      read: Effect.fnUntraced(function* ({ account, call, checkedAt }) {
        const usage = yield* decodeGrokUsage(yield* call(GROK_USAGE_URL));
        return {
          ...listedIdentity(account),
          usageLimits: grokUsageResponseToLimits(usage, checkedAt),
        };
      }),
    },
  ],
]);

export const makeCliproxyApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  // Keeps HTTP errors intact so callers can tell a missing route from other failures.
  const send = Effect.fn("CliproxyApi.send")(function* (
    hub: CliproxyHub,
    version: ManagementVersion,
    path: string,
    body?: unknown,
  ) {
    const url = yield* Effect.try({
      try: () => {
        const base = new URL(hub.url);
        // Users often paste the hub's web panel URL, which ends in management.html.
        base.pathname = base.pathname.replace(/(\/management\.html)?\/?$/i, "/");
        return new URL(`${version}/management/${path}`, base).toString();
      },
      catch: () => new UsageLimitSourceError({ detail: "The hub URL is not valid." }),
    });
    const request = (
      body === undefined ? HttpClientRequest.get(url) : HttpClientRequest.post(url)
    ).pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${hub.managementKey}`));
    return yield* client
      .execute(body === undefined ? request : request.pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout("15 seconds"),
      );
  });

  const management = (hub: CliproxyHub, version: ManagementVersion, path: string, body?: unknown) =>
    send(hub, version, path, body).pipe(Effect.mapError(toSourceError));

  const authFiles = Effect.fn("CliproxyApi.authFiles")(function* (hub: CliproxyHub) {
    const listed = yield* send(hub, "v8", MANAGEMENT_ROUTES.accounts.v8).pipe(
      Effect.map((response) => ({ version: "v8" as const, response })),
      Effect.catchIf(isMissingRoute, () =>
        send(hub, "v0", MANAGEMENT_ROUTES.accounts.v0).pipe(
          Effect.map((response) => ({ version: "v0" as const, response })),
        ),
      ),
      Effect.mapError(toSourceError),
    );
    return { version: listed.version, files: (yield* decodeAuthFiles(listed.response)).files };
  });

  // Older hubs lack this endpoint; the account then counts for every model of its driver.
  const routedModels = Effect.fn("CliproxyApi.routedModels")(function* (
    hub: CliproxyHub,
    version: ManagementVersion,
    account: AuthFile,
  ) {
    const response = yield* management(
      hub,
      version,
      `${MANAGEMENT_ROUTES.accountModels[version]}?name=${encodeURIComponent(account.id)}`,
    );
    return (yield* decodeAuthFileModels(response)).models.flatMap(({ id }) =>
      id.trim() ? [id.trim()] : [],
    );
  });

  const apiCallRaw = Effect.fn("CliproxyApi.apiCallRaw")(function* (
    hub: CliproxyHub,
    version: ManagementVersion,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
  ) {
    const raw = yield* management(hub, version, MANAGEMENT_ROUTES.apiCall[version], {
      auth_index: account.auth_index,
      method: data === undefined ? "GET" : "POST",
      url,
      header,
      ...(data === undefined ? {} : { data: yield* encodeJson(data) }),
    });
    const response = yield* decodeApiResponse(raw);
    return { status: response.status_code, body: response.body };
  });

  const apiCall = Effect.fn("CliproxyApi.apiCall")(function* (
    hub: CliproxyHub,
    version: ManagementVersion,
    account: AuthFile,
    header: Record<string, string>,
    url: string,
    data?: unknown,
  ) {
    const response = yield* apiCallRaw(hub, version, account, header, url, data);
    if (response.status < 200 || response.status >= 300) {
      return yield* new UsageLimitSourceError({
        detail: `The provider refused the hub request (HTTP ${response.status}).`,
      });
    }
    return response.body;
  });

  const readAccount = Effect.fn("CliproxyApi.readAccount")(function* (
    hub: CliproxyHub,
    version: ManagementVersion,
    account: AuthFile,
    provider: HubProvider,
  ) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const rawCall: HubRawCall = ({ url, data, headers }) =>
      apiCallRaw(hub, version, account, { ...provider.header(account), ...headers }, url, data);
    const call: HubCall = (url, data) =>
      rawCall({ url, data }).pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? Effect.succeed(response.body)
            : Effect.fail(
                new UsageLimitSourceError({
                  detail: `The provider refused the hub request (HTTP ${response.status}).`,
                }),
              ),
        ),
      );
    const reading = yield* provider.read({ account, call, rawCall, checkedAt }).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            // Source-error details are already credential-free (status codes only).
            message: isUsageLimitSourceError(error)
              ? error.detail
              : "The hub could not read this account's usage.",
          }),
        }),
      ),
    );
    return { id: account.id, driver: provider.driver, ...reading };
  });

  const pluginEligible = (version: ManagementVersion, account: AuthFile) => {
    if (account.disabled || HUB_PROVIDERS.has(account.provider) || !account.provider.trim()) {
      return false;
    }
    const pluginId = account.quota_plugin_id?.trim();
    const validPluginId = Boolean(pluginId) && pluginId !== "." && pluginId !== "..";
    if (version === "v8") return account.supports_quota === true && validPluginId;
    return account.supports_quota === true || account.quota_probe != null || validPluginId;
  };

  const readPluginAccount = Effect.fn("CliproxyApi.readPluginAccount")(function* (
    hub: CliproxyHub,
    version: ManagementVersion,
    account: AuthFile,
  ): Effect.fn.Return<AccountReadOutcome, never> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const driver = normalizeHubDriverKind(account.provider);
    const provider = account.provider.trim();
    const pluginId = account.quota_plugin_id?.trim();
    const path =
      version === "v8"
        ? MANAGEMENT_ROUTES.pluginQuota.v8(pluginId ?? "")
        : MANAGEMENT_ROUTES.pluginQuota.v0;
    const body =
      version === "v8"
        ? { auth_index: account.auth_index }
        : {
            auth_index: account.auth_index,
            provider: account.quota_provider?.trim() || account.provider,
          };
    const result = yield* send(hub, version, path, body).pipe(Effect.result);
    if (result._tag === "Failure") {
      if (isUnsupportedPluginRoute(result.failure)) {
        return { kind: "unsupported" as const, provider };
      }
      return {
        kind: "account" as const,
        account: {
          id: account.id,
          driver,
          ...listedIdentity(account),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: toSourceError(result.failure).detail,
          }),
        },
      };
    }
    const providerIds =
      account.provider.trim() === "opencode-go" || account.quota_provider?.trim() === "opencode-go"
        ? ["opencode-go"]
        : undefined;
    const reading = pluginQuotaLimits(
      result.success,
      checkedAt,
      providerIds === undefined ? {} : { providerIds },
    );
    return {
      kind: "account" as const,
      account: {
        id: account.id,
        driver,
        ...listedIdentity(account),
        ...(reading.plan ? { plan: reading.plan } : {}),
        usageLimits: reading.usageLimits,
      },
    };
  });

  const readAccounts = Effect.fn("CliproxyApi.readAccounts")(function* (
    hub: CliproxyHub,
  ): Effect.fn.Return<
    {
      readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
      readonly unreadProviders: ReadonlyArray<string>;
    },
    UsageLimitSourceError
  > {
    const { version, files: accounts } = yield* authFiles(hub).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "The hub could not list accounts." }),
      ),
    );
    type AccountTask =
      | { readonly kind: "builtin"; readonly account: AuthFile; readonly provider: HubProvider }
      | { readonly kind: "plugin"; readonly account: AuthFile };
    const tasks: AccountTask[] = [];
    for (const account of accounts) {
      if (account.disabled) continue;
      const provider = HUB_PROVIDERS.get(account.provider);
      if (provider) {
        tasks.push({ kind: "builtin", account, provider });
      } else if (pluginEligible(version, account)) {
        tasks.push({ kind: "plugin", account });
      }
    }
    const taskAccountIds = new Set(tasks.map((task) => task.account.id));
    const nonEligibleUnread = accounts.flatMap((account) =>
      account.disabled ||
      HUB_PROVIDERS.has(account.provider) ||
      !account.provider.trim() ||
      taskAccountIds.has(account.id)
        ? []
        : [account.provider.trim()],
    );
    // Model lists are optional, so their lookups run apart from the quota reads and stop at one
    // short deadline; a slow lookup must not push a refresh past its budget.
    const readOutcomes = Effect.forEach(
      tasks,
      (task): Effect.Effect<AccountReadOutcome> =>
        task.kind === "builtin"
          ? readAccount(hub, version, task.account, task.provider).pipe(
              Effect.map((account): AccountReadOutcome => ({ kind: "account", account })),
            )
          : readPluginAccount(hub, version, task.account),
      { concurrency: 16 },
    );
    const readModels = Effect.forEach(
      tasks,
      ({ account }) =>
        routedModels(hub, version, account).pipe(
          Effect.timeoutOption("2 seconds"),
          Effect.orElseSucceed(() => Option.none()),
        ),
      { concurrency: "unbounded" },
    );
    const [outcomes, models] = yield* Effect.all([readOutcomes, readModels], { concurrency: 2 });
    const readings: UsageLimitSourceAccount[] = [];
    const unsupportedProviders: string[] = [];
    outcomes.forEach((outcome, index) => {
      if (outcome.kind === "unsupported") {
        unsupportedProviders.push(outcome.provider);
        return;
      }
      const listed = models[index];
      readings.push(
        listed && Option.isSome(listed)
          ? { ...outcome.account, models: listed.value }
          : outcome.account,
      );
    });
    return {
      accounts: readings,
      unreadProviders: [...new Set([...nonEligibleUnread, ...unsupportedProviders])].toSorted(),
    };
  });

  const consume = Effect.fn("CliproxyApi.consume")(function* (
    hub: CliproxyHub,
    accountId: string,
    creditId: string,
  ): Effect.fn.Return<ProviderConsumeResetCreditResult, UsageLimitSourceError> {
    const operation = Effect.gen(function* () {
      const { version, files } = yield* authFiles(hub);
      const account = files.find((account) => account.id === accountId);
      if (!account || account.disabled || account.provider !== "codex") {
        return yield* new UsageLimitSourceError({
          detail: "The Codex hub account is missing or disabled.",
        });
      }
      const body = yield* apiCall(
        hub,
        version,
        account,
        CODEX_HUB.header(account),
        `${CREDIT_URL}/consume`,
        {
          redeem_request_id: yield* creditRedeemRequestId(
            account.id_token?.chatgpt_account_id ?? account.id,
            creditId,
          ).pipe(Effect.provideService(Digest.Digest, digest)),
          credit_id: creditId,
        },
      );
      const response = yield* decodeConsumeResponse(body);
      const outcome = (
        {
          reset: "reset",
          nothing_to_reset: "nothingToReset",
          no_credit: "noCredit",
          already_redeemed: "alreadyRedeemed",
        } as const
      )[response.code];
      if (outcome !== "reset" && outcome !== "alreadyRedeemed") return { outcome };
      const cleared = yield* management(hub, version, MANAGEMENT_ROUTES.clearCooldown[version], {
        auth_index: account.auth_index,
      }).pipe(Effect.result);
      return {
        outcome,
        ...(cleared._tag === "Failure"
          ? {
              warning:
                "Credit redeemed, but the hub cooldown could not be cleared. Routing may resume after its cooldown expires.",
            }
          : {}),
      } as const;
    });
    return yield* operation.pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "The hub returned an unexpected reset-credit response.",
            }),
      ),
    );
  });
  return { readAccounts, consume };
});
