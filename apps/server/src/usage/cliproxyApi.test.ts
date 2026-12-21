import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { usageWindowAppliesToModel, windowLimitsModel } from "@t3tools/shared/usageLimits";

import { makeCliproxyApi } from "./cliproxyApi.ts";

const config = {
  kind: "cliproxy",
  url: "http://hub.test:8317",
  managementKey: "management-secret",
  enabled: true,
} as const;
const accounts = [
  {
    id: "first.json",
    auth_index: "a",
    provider: "codex",
    email: "first@example.com",
    id_token: { chatgpt_account_id: "account-a" },
  },
  {
    id: "second.json",
    auth_index: "b",
    provider: "codex",
    email: "second@example.com",
    id_token: { chatgpt_account_id: "account-b" },
  },
];
const credit = (id: string, expires_at = "2099-01-01T00:00:00Z") => ({
  id,
  expires_at,
  status: "available",
  reset_type: "codex_rate_limits",
});
const RequestBody = Schema.Struct({
  auth_index: Schema.String,
  provider: Schema.optional(Schema.String),
  method: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  header: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  data: Schema.optional(Schema.String),
});
type RequestBody = typeof RequestBody.Type;
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(RequestBody));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function fixture(
  options: {
    accounts?: Array<{
      id: string;
      auth_index: string;
      provider: string;
      email?: string;
      disabled?: boolean;
      project_id?: string;
      id_token?: { chatgpt_account_id: string; plan_type?: string; chatgpt_plan_type?: string };
      supports_quota?: boolean;
      quota_provider?: string;
      quota_plugin_id?: string;
      quota_probe?: unknown;
      org_id?: string;
      org_name?: string;
      server?: string;
    }>;
    upstream?: (request: RequestBody) => { status: number; body: unknown; delayMs?: number };
    cooldownStatus?: number;
    models?: (name: string) => Response;
    pluginQuota?: (input: { path: string; body?: RequestBody }) => {
      status?: number;
      body: unknown;
    };
    managementStatus?: (input: { version: "v8" | "v0"; path: string }) => number | undefined;
    // "v0" stands in for a hub older than CLIProxyAPI v8.0.0, which has no v8 routes.
    hubVersion?: "v8" | "v0";
  } = {},
) {
  const requests: Array<{ path: string; body?: RequestBody }> = [];
  const version = options.hubVersion ?? "v8";
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      expect(request.headers.authorization).toBe("Bearer management-secret");
      const path = new URL(request.url).pathname;
      const body =
        request.body._tag === "Uint8Array"
          ? decodeRequest(new TextDecoder().decode(request.body.body))
          : undefined;
      requests.push({ path, ...(body ? { body } : {}) });
      if (!path.includes(`/${version}/management/`)) {
        return HttpClientResponse.fromWeb(
          request,
          new Response("404 page not found", { status: 404 }),
        );
      }
      const overrideStatus = options.managementStatus?.({ version, path });
      if (overrideStatus !== undefined) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ error: "override" }, { status: overrideStatus }),
        );
      }
      const route = (v8: string, v0: string) =>
        path.endsWith(`/${version}/management/${version === "v8" ? v8 : v0}`);
      if (route("credentials/models", "auth-files/models"))
        return HttpClientResponse.fromWeb(
          request,
          options.models?.(new URL(request.url).searchParams.get("name")!) ??
            Response.json({}, { status: 404 }),
        );
      if (route("credentials", "auth-files"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ files: options.accounts ?? accounts }),
        );
      if (route("routing/cooldown/reset", "reset-quota"))
        return HttpClientResponse.fromWeb(
          request,
          Response.json({}, { status: options.cooldownStatus ?? 200 }),
        );
      if (path.includes(`/${version}/management/plugins/`) || route("__never__", "quota/fetch")) {
        const result = options.pluginQuota?.({ path, ...(body ? { body } : {}) });
        if (!result) {
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 404 }));
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json(result.body, { status: result.status ?? 200 }),
        );
      }
      expect(route("requests/api-call", "api-call")).toBe(true);
      expect(body?.header?.Authorization).toBe("Bearer $TOKEN$");
      const upstream = options.upstream?.(body!) ?? {
        status: 200,
        body: body?.url?.endsWith("/consume")
          ? { code: "reset" }
          : body?.url?.endsWith("/rate-limit-reset-credits")
            ? {
                credits: [
                  credit("later", "2099-02-01T00:00:00Z"),
                  credit("first"),
                  credit("expired", "2000-01-01T00:00:00Z"),
                  { ...credit("used"), status: "redeemed" },
                ],
              }
            : {
                plan_type: "pro",
                rate_limit: {
                  secondary_window: {
                    used_percent: 78,
                    reset_at: 4070908800,
                    reset_after_seconds: 60,
                    limit_window_seconds: 604800,
                  },
                },
              },
      };
      if (upstream.delayMs) yield* Effect.sleep(upstream.delayMs);
      return HttpClientResponse.fromWeb(
        request,
        Response.json({ status_code: upstream.status, body: encodeJson(upstream.body) }),
      );
    }),
  );
  return {
    requests,
    api: makeCliproxyApi.pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provide(NodeCrypto.layer),
    ),
  };
}

describe("CLIProxyAPI hub failures", () => {
  it.effect("does not follow a redirect from the hub", () =>
    Effect.gen(function* () {
      const redirectModes: Array<string | undefined> = [];
      // Stands in for fetch: following the hub's redirect would reach a host that answers.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        redirectModes.push(init?.redirect);
        if (init?.redirect === "error") throw new TypeError("fetch failed");
        return Response.json({ files: [] });
      };
      const api = yield* makeCliproxyApi.pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provide(NodeCrypto.layer),
      );
      yield* Effect.flip(api.readAccounts(config));
      expect(redirectModes).toEqual(["error"]);
    }),
  );
});

describe("CLIProxyAPI built-in management API", () => {
  it.effect(
    "reads both accounts and their earliest unexpired credits without plugin endpoints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1788710400000);
        const test = fixture();
        const api = yield* test.api;
        const { accounts: result } = yield* api.readAccounts(config);
        expect(result.map((account) => account.usageLimits.resetCredits)).toEqual([
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
          { availableCount: 2, nextCreditId: "first", nextExpiresAt: "2099-01-01T00:00:00.000Z" },
        ]);
        expect(result[0]?.usageLimits.windows).toMatchObject([
          {
            id: "secondary",
            usedPercent: 78,
            kind: "weekly",
            resetsAt: "2099-01-01T00:00:00.000Z",
          },
        ]);
        const calls = test.requests.filter((request) => request.body?.url);
        expect(calls.map((request) => request.body?.auth_index).sort()).toEqual([
          "a",
          "a",
          "b",
          "b",
        ]);
        expect(
          calls.find((request) => request.body?.auth_index === "b")?.body?.header?.[
            "Chatgpt-Account-Id"
          ],
        ).toBe("account-b");
      }),
  );

  it.effect("names the models the hub routes to each account, when the hub lists them", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [...accounts, { ...accounts[1]!, id: "third.json", auth_index: "c" }],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }, { id: " " }] })
            : name === "third.json"
              ? Response.json({ models: [] })
              : Response.json({}, { status: 404 }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result.map((account) => account.models)).toEqual([["gpt-5.6-sol"], undefined, []]);
      expect(result[1]?.usageLimits.windows).toHaveLength(1);
    }),
  );

  it.effect.each([
    "https://tools.test/cliproxy",
    "https://tools.test/cliproxy/management.html",
    "https://tools.test/cliproxy/management.html?tab=accounts",
  ])("keeps the path of a hub served under a prefix: %s", (url) =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      yield* api.readAccounts({ ...config, url });
      expect(test.requests.length).toBeGreaterThan(0);
      expect(
        test.requests.every((request) => request.path.startsWith("/cliproxy/v8/management/")),
      ).toBe(true);
    }),
  );

  it.effect("anchors relative resets to the usage response even when credits fail later", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({
        upstream: (request) =>
          request.url?.endsWith("rate-limit-reset-credits")
            ? { status: 503, delayMs: 1500, body: { token: "do-not-publish" } }
            : {
                status: 200,
                delayMs: 375,
                body: {
                  rate_limit: {
                    primary_window: { used_percent: 12, reset_after_seconds: 3600 },
                    secondary_window: {
                      used_percent: 45,
                      reset_at: null,
                      reset_after_seconds: 86400,
                    },
                  },
                },
              },
      });
      const api = yield* test.api;
      const read = yield* Effect.forkChild(api.readAccounts(config));
      yield* TestClock.adjust(1500);
      const { accounts: result } = yield* Fiber.join(read);
      expect(result[0]?.usageLimits.checkedAt).toBe("2026-09-06T16:00:00.000Z");
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "primary", usedPercent: 12, resetsAt: "2026-09-06T17:00:00.375Z" },
        { id: "secondary", usedPercent: 45, resetsAt: "2026-09-07T16:00:00.375Z" },
      ]);
      expect(result[0]?.usageLimits.resetCredits).toBeUndefined();
    }),
  );

  it.effect("isolates a failed account and never publishes upstream error bodies", () =>
    Effect.gen(function* () {
      const test = fixture({
        upstream: (request) =>
          request.auth_index === "a"
            ? { status: 401, body: { token: "do-not-publish" } }
            : {
                status: 200,
                body: request.url?.endsWith("rate-limit-reset-credits")
                  ? { credits: [] }
                  : {
                      rate_limit: {
                        primary_window: { used_percent: 12, reset_after_seconds: "bad" },
                      },
                    },
              },
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.unavailable).toEqual({
        reason: "probeFailed",
        message: "The provider refused the hub request (HTTP 401).",
      });
      expect(result[1]?.usageLimits.windows[0]?.usedPercent).toBe(12);
      expect(result[1]?.usageLimits.windows[0]?.resetsAt).toBeUndefined();
      expect(encodeJson(result)).not.toContain("do-not-publish");
    }),
  );

  it.effect("maps Claude scoped windows without a scheduler plugin", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ ...accounts[0]!, provider: "claude" }],
        // The usage endpoint answers 429 to requests without a Claude Code user agent.
        upstream: (request) => ({
          status: request.header?.["User-Agent"]?.startsWith("claude-code/") ? 200 : 429,
          body: {
            five_hour: { utilization: 10, resets_at: null },
            seven_day: { utilization: 50, resets_at: "2099-01-01T00:00:00Z" },
            limits: [
              {
                kind: "weekly_scoped",
                percent: 80,
                resets_at: null,
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
        }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(
        result[0]?.usageLimits.windows.map((window) => [window.id, window.usedPercent]),
      ).toEqual([
        ["five_hour", 10],
        ["seven_day", 50],
        ["seven_day_fable", 80],
      ]);
    }),
  );

  it.effect("reads an xAI account as Grok with Grok CLI headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [{ id: "xai.json", auth_index: "x", provider: "xai", email: "x@example.com" }],
        upstream: () => ({
          status: 200,
          body: {
            config: {
              creditUsagePercent: 40,
              currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2099-01-01T00:00:00Z" },
            },
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ driver: "cursor", email: "x@example.com" });
      expect(account?.usageLimits.windows).toMatchObject([
        { id: "subscription", kind: "weekly", usedPercent: 40 },
      ]);
      const call = test.requests.find((request) => request.body?.url)?.body;
      expect(call?.method).toBe("GET");
      expect(call?.url).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
      expect(call?.header).toMatchObject({
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-version": expect.any(String),
        "User-Agent": expect.stringMatching(/^grok-cli\//),
      });
    }),
  );

  it.effect("pins redemption to the displayed credit and clears only that account's cooldown", () =>
    Effect.gen(function* () {
      const test = fixture();
      const api = yield* test.api;
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      const redemptions = test.requests.filter((request) =>
        request.body?.url?.endsWith("/consume"),
      );
      expect(redemptions).toHaveLength(2);
      expect(redemptions[0]?.body?.data).toBe(redemptions[1]?.body?.data);
      expect(redemptions[0]?.body?.data).toBe(
        encodeJson({
          redeem_request_id: "519d5243-011a-5b7b-91f3-44d85f095705",
          credit_id: "credit-b",
        }),
      );
      expect(
        test.requests
          .filter((request) => request.path.endsWith("/v8/management/routing/cooldown/reset"))
          .map((request) => request.body?.auth_index),
      ).toEqual(["b", "b"]);
    }),
  );

  it.effect("skips disabled accounts and rejects redemption on them", () =>
    Effect.gen(function* () {
      const test = fixture({ accounts: [{ ...accounts[0]!, disabled: true }] });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({ accounts: [], unreadProviders: [] });
      expect((yield* api.consume(config, "first.json", "credit").pipe(Effect.result))._tag).toBe(
        "Failure",
      );
      expect(
        test.requests.every((request) => request.path.endsWith("/v8/management/credentials")),
      ).toBe(true);
    }),
  );

  it.effect("names the providers of enabled accounts it cannot read", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          { id: "kimi.json", auth_index: "k", provider: "kimi-ai" },
          { id: "gemini.json", auth_index: "g", provider: "antigravity" },
          { id: "other.json", auth_index: "o", provider: "kimi-ai" },
          { id: "off.json", auth_index: "x", provider: "qwen", disabled: true },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["antigravity", "kimi-ai"],
      });
      expect(
        test.requests.every((request) => request.path.endsWith("/v8/management/credentials")),
      ).toBe(true);
    }),
  );
  it.effect("uses the v0 routes of a hub older than CLIProxyAPI v8", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1788710400000);
      const test = fixture({
        hubVersion: "v0",
        accounts: [
          accounts[0]!,
          accounts[1]!,
          {
            id: "plugin.json",
            auth_index: "p",
            provider: "kimi",
            supports_quota: true,
          },
        ],
        models: (name) =>
          name === "first.json"
            ? Response.json({ models: [{ id: "gpt-5.6-sol" }] })
            : Response.json({}, { status: 404 }),
        pluginQuota: () => ({ body: { groups: [] } }),
      });
      const api = yield* test.api;
      const { accounts: result } = yield* api.readAccounts(config);
      expect(result[0]?.usageLimits.windows).toMatchObject([
        { id: "secondary", usedPercent: 78, kind: "weekly" },
      ]);
      expect(result.find((account) => account.id === "first.json")?.models).toEqual([
        "gpt-5.6-sol",
      ]);
      expect(yield* api.consume(config, "second.json", "credit-b")).toEqual({ outcome: "reset" });
      expect(
        test.requests
          .filter((request) => request.path.includes("/v8/"))
          .map((request) => request.path),
      ).toEqual(["/v8/management/credentials", "/v8/management/credentials"]);
      expect(
        test.requests.filter((request) =>
          request.path.endsWith("/v0/management/routing/cooldown/reset"),
        ),
      ).toHaveLength(0);
      expect(
        test.requests.filter((request) => request.path.endsWith("/v0/management/reset-quota")),
      ).toHaveLength(1);
      expect(
        test.requests.filter((request) => request.path.endsWith("/v0/management/quota/fetch")),
      ).toHaveLength(1);
    }),
  );

  it.effect.each([401, 403, 500])("does not fall back to v0 when v8 answers HTTP %s", (status) =>
    Effect.gen(function* () {
      const test = fixture({
        managementStatus: ({ version }) => (version === "v8" ? status : undefined),
      });
      const api = yield* test.api;
      const error = yield* Effect.flip(api.readAccounts(config));
      expect(error.detail).toBe(`The hub answered with HTTP ${status}.`);
      expect(test.requests.map((request) => request.path)).toEqual(["/v8/management/credentials"]);
    }),
  );

  it.effect("reads OpenCode Go usage and Console budgets with org headers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "go.json",
            auth_index: "opencode",
            provider: "opencode",
            email: "user@example.com",
            org_id: "org-1",
            server: "https://opencode.example/console",
          },
        ],
        upstream: (request) => {
          if (request.url === "https://opencode.example/zen/go/v1/usage") {
            expect(request.header?.["x-opencode-org-id"]).toBe("org-1");
            expect(request.header?.["x-org-id"]).toBeUndefined();
            return {
              status: 200,
              body: {
                usage: {
                  rolling: { status: "ok", percent: 10, resetsAt: "2099-01-01T00:00:00Z" },
                  weekly: { status: "ok", percent: 20, resetsAt: 4070908800000 },
                  monthly: { status: "ok", percent: 30, resetsAt: "2099-03-01T00:00:00Z" },
                },
              },
            };
          }
          expect(request.url).toBe("https://opencode.example/console/api/policies/current-budgets");
          expect(request.header?.["x-org-id"]).toBe("org-1");
          expect(request.header?.["x-opencode-org-id"]).toBeUndefined();
          return {
            status: 200,
            body: [
              {
                ruleID: "all",
                limitDollars: 20,
                spentDollars: 5,
                scope: "combined",
                per: "set",
                coverage: "all",
                models: [],
                shared: true,
                resetsAt: 4070908800000,
              },
            ],
          };
        },
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({
        id: "go.json",
        driver: "opencode",
        email: "user@example.com",
        workspaceId: "org-1",
      });
      expect(account?.usageLimits.credentialFingerprint).toBeUndefined();
      expect(account?.usageLimits.windows).toEqual([
        expect.objectContaining({
          id: "go_rolling",
          kind: "session",
          usedPercent: 10,
          windowDurationMins: 300,
          resetsAt: "2099-01-01T00:00:00.000Z",
        }),
        expect.objectContaining({
          id: "go_weekly",
          kind: "weekly",
          usedPercent: 20,
          windowDurationMins: 10080,
          resetsAt: "2099-01-01T00:00:00.000Z",
        }),
        expect.objectContaining({
          id: "go_monthly",
          kind: "monthly",
          usedPercent: 30,
          resetsAt: "2099-03-01T00:00:00.000Z",
        }),
        expect.objectContaining({
          id: "budget_all",
          kind: "other",
          usedPercent: 25,
          providerIds: ["opencode"],
          resetsAt: "2099-01-01T00:00:00.000Z",
        }),
      ]);
    }),
  );

  it.effect("keeps OpenCode Console budgets when Go usage is refused", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "go.json",
            auth_index: "opencode",
            provider: "opencode",
            email: "user@example.com",
          },
        ],
        upstream: (request) => {
          if (request.url?.endsWith("/zen/go/v1/usage")) {
            return { status: 403, body: { error: "no subscription" } };
          }
          if (request.url?.includes("/api/policies/current-budgets")) {
            return {
              status: 200,
              body: [
                {
                  ruleID: "model",
                  limitDollars: 10,
                  spentDollars: 10,
                  scope: "each",
                  per: "model",
                  coverage: "models",
                  models: [
                    { providerID: "opencode", modelID: "limited", name: "Limited", spent: 10 },
                  ],
                  shared: false,
                  resetsAt: "2099-01-01T00:00:00Z",
                },
              ],
            };
          }
          return { status: 200, body: { usage: { rolling: {}, weekly: {}, monthly: {} } } };
        },
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account?.driver).toBe("opencode");
      expect(account?.usageLimits.windows).toMatchObject([
        {
          id: "budget_model_opencode_limited",
          label: "Limited on the individual Console budget",
          modelIds: ["opencode/limited"],
          usedPercent: 100,
        },
      ]);
      const consoleCalls = test.requests.filter((request) =>
        request.body?.url?.includes("/api/policies/current-budgets"),
      );
      expect(consoleCalls).toHaveLength(1);
    }),
  );

  it.effect("keeps OpenCode Console budgets without a reset time", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "go.json",
            auth_index: "opencode",
            provider: "opencode",
          },
        ],
        upstream: (request) => {
          if (request.url?.endsWith("/zen/go/v1/usage")) {
            return { status: 403, body: {} };
          }
          if (request.url?.includes("/api/policies/current-budgets")) {
            return {
              status: 200,
              body: [
                {
                  ruleID: "missing",
                  limitDollars: 10,
                  spentDollars: 10,
                  scope: "each",
                  per: "set",
                  coverage: "all",
                  models: [],
                  shared: false,
                },
                {
                  ruleID: "invalid",
                  limitDollars: 10,
                  spentDollars: 10,
                  scope: "each",
                  per: "set",
                  coverage: "all",
                  models: [],
                  shared: false,
                  resetsAt: "not-a-date",
                },
                {
                  ruleID: "known",
                  limitDollars: 10,
                  spentDollars: 5,
                  scope: "each",
                  per: "set",
                  coverage: "all",
                  models: [],
                  shared: false,
                  resetsAt: "2099-01-01T00:00:00Z",
                },
              ],
            };
          }
          return { status: 200, body: { usage: { rolling: {}, weekly: {}, monthly: {} } } };
        },
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      const windows = account?.usageLimits.windows ?? [];
      expect(windows.map((window) => window.id).toSorted()).toEqual([
        "budget_invalid",
        "budget_known",
        "budget_missing",
      ]);
      const byId = new Map(windows.map((window) => [window.id, window]));
      expect(byId.get("budget_missing")).toMatchObject({ usedPercent: 100 });
      expect(byId.get("budget_invalid")).toMatchObject({ usedPercent: 100 });
      expect(Object.hasOwn(byId.get("budget_missing")!, "resetsAt")).toBe(false);
      expect(Object.hasOwn(byId.get("budget_invalid")!, "resetsAt")).toBe(false);
      expect(byId.get("budget_known")?.resetsAt).toBe("2099-01-01T00:00:00.000Z");
    }),
  );

  it.effect("caps rate-limited OpenCode Go meters at 100 percent", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "go.json",
            auth_index: "opencode",
            provider: "opencode",
          },
        ],
        upstream: (request) => {
          if (request.url?.endsWith("/zen/go/v1/usage")) {
            return {
              status: 200,
              body: {
                usage: {
                  rolling: { status: "rate-limited", percent: 99, resetsAt: 4070908800000 },
                  weekly: { status: "ok", limited: true, percent: 99, resetsAt: 4070908800000 },
                  monthly: { status: "ok", percent: 40, resetsAt: 4070908800000 },
                },
              },
            };
          }
          return { status: 404, body: {} };
        },
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account?.usageLimits.windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
        ["go_rolling", 100],
        ["go_weekly", 100],
        ["go_monthly", 40],
      ]);
    }),
  );

  it.effect(
    "falls back to the inference Go usage path only on 404/405 and marks no subscription unsupported",
    () =>
      Effect.gen(function* () {
        const urls: string[] = [];
        const test = fixture({
          accounts: [
            {
              id: "go.json",
              auth_index: "opencode",
              provider: "opencode",
            },
          ],
          upstream: (request) => {
            urls.push(request.url ?? "");
            if (request.url?.endsWith("/zen/go/v1/usage")) return { status: 404, body: {} };
            if (request.url?.endsWith("/inference/go/v1/usage")) {
              return {
                status: 200,
                body: {
                  usage: {
                    rolling: { percent: 1, resetsAt: 4070908800000 },
                    weekly: { percent: 2, resetsAt: 4070908800000 },
                    monthly: { percent: 3, resetsAt: 4070908800000 },
                  },
                },
              };
            }
            return { status: 403, body: {} };
          },
        });
        const {
          accounts: [account],
        } = yield* (yield* test.api).readAccounts(config);
        expect(urls).toEqual([
          "https://opencode.ai/zen/go/v1/usage",
          "https://opencode.ai/console/api/policies/current-budgets",
          "https://opencode.ai/inference/go/v1/usage",
        ]);
        expect(account?.usageLimits.windows.map((window) => window.id)).toEqual([
          "go_rolling",
          "go_weekly",
          "go_monthly",
        ]);
      }),
  );

  it.effect("normalizes CLIProxyAPI plugin quota buckets and plan", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "kimi.json",
            auth_index: "k",
            provider: "Kimi AI",
            supports_quota: true,
            quota_plugin_id: "plugin/kimi",
          },
        ],
        pluginQuota: ({ path, body }) => {
          expect(path).toContain("/plugins/plugin%2Fkimi/quota");
          expect(body).toMatchObject({ auth_index: "k" });
          expect(body?.provider).toBeUndefined();
          return {
            body: {
              subscription: { tier_name: "Pro", plan: "Pro Plan", tier_id: "pro" },
              server_time_offset_ms: 500,
              groups: [
                {
                  display_name: "Kimi",
                  buckets: [
                    {
                      window: "5h",
                      remaining_fraction: 0.25,
                      reset_time: "2099-01-01T00:00:10Z",
                      description: "Session",
                    },
                    { window: "7d", remainingFraction: 0.5, resetTime: 4070908800000 },
                    { window: "5h", remainingFraction: 0.9, resetTime: 4070908800000 },
                    { window: "odd", remainingFraction: 0.4, resetTime: "not-a-date" },
                    { window: "bad", remainingFraction: "not-a-number" },
                    {
                      window: "9999999999999999h",
                      remainingFraction: 0.5,
                      resetTime: 4070908800000,
                    },
                    {
                      window: "9999999999999999d",
                      remainingFraction: 0.5,
                      resetTime: 4070908800000,
                    },
                  ],
                },
              ],
            },
          };
        },
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ id: "kimi.json", driver: "Kimi-AI", plan: "Pro" });
      expect(account?.usageLimits.windows).toMatchObject([
        {
          id: "plugin_1_5h",
          kind: "session",
          label: "Kimi · Session",
          usedPercent: 75,
          windowDurationMins: 300,
          resetsAt: "2099-01-01T00:00:09.500Z",
        },
        {
          id: "plugin_1_5h_2",
          kind: "session",
          usedPercent: expect.closeTo(10, 5),
          windowDurationMins: 300,
          resetsAt: "2098-12-31T23:59:59.500Z",
        },
        {
          id: "plugin_1_7d",
          kind: "weekly",
          usedPercent: 50,
          windowDurationMins: 10080,
          resetsAt: "2098-12-31T23:59:59.500Z",
        },
        {
          id: "plugin_1_9999999999999999d",
          kind: "other",
          label: "Kimi · 9999999999999999d",
          usedPercent: 50,
        },
        {
          id: "plugin_1_9999999999999999h",
          kind: "other",
          label: "Kimi · 9999999999999999h",
          usedPercent: 50,
        },
        {
          id: "plugin_1_odd",
          kind: "other",
          label: "Kimi · odd",
          usedPercent: 60,
        },
      ]);
      expect(account?.usageLimits.windows[3]?.windowDurationMins).toBeUndefined();
      expect(account?.usageLimits.windows[4]?.windowDurationMins).toBeUndefined();
      expect(account?.usageLimits.windows[5]?.resetsAt).toBeUndefined();
      expect(account?.usageLimits.windows[5]?.windowDurationMins).toBeUndefined();
    }),
  );

  it.effect("maps plugin quota failures and reports missing routes as unread providers", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "missing.json",
            auth_index: "missing",
            provider: "route-missing",
            supports_quota: true,
            quota_plugin_id: "p",
          },
          {
            id: "failed.json",
            auth_index: "failed",
            provider: "route-failed",
            supports_quota: true,
            quota_plugin_id: "p",
          },
          {
            id: "empty.json",
            auth_index: "empty",
            provider: "route-empty",
            supports_quota: true,
            quota_plugin_id: "p",
          },
        ],
        pluginQuota: ({ body }) => {
          switch (body?.auth_index) {
            case "missing":
              return { status: 404, body: { error: "do-not-publish-secret" } };
            case "failed":
              return { status: 500, body: { error: "do-not-publish-secret" } };
            default:
              return {
                status: 200,
                body: {
                  subscription: { plan: "Starter" },
                  groups: [{ displayName: "Empty", buckets: [{ window: "5h" }] }],
                },
              };
          }
        },
      });
      const { accounts: result, unreadProviders } = yield* (yield* test.api).readAccounts(config);
      expect(unreadProviders).toEqual(["route-missing"]);
      expect(result.map((account) => account.id)).toEqual(["failed.json", "empty.json"]);
      expect(result.find((account) => account.id === "failed.json")).toMatchObject({
        driver: "route-failed",
        usageLimits: {
          unavailable: {
            reason: "probeFailed",
            message: "The hub answered with HTTP 500.",
          },
        },
      });
      expect(result.find((account) => account.id === "empty.json")).toMatchObject({
        plan: "Starter",
        usageLimits: { unavailable: { reason: "unsupported" } },
      });
      expect(encodeJson(result)).not.toContain("do-not-publish-secret");
    }),
  );

  it.effect("routes a plugin-backed OpenCode Go account through its quota plugin as OpenCode", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "opencode-go.json",
            auth_index: "go",
            provider: "opencode-go",
            supports_quota: true,
            quota_plugin_id: "plugin/opencode-go",
          },
        ],
        pluginQuota: ({ path, body }) => {
          expect(path).toBe("/v8/management/plugins/plugin%2Fopencode-go/quota");
          expect(body).toMatchObject({ auth_index: "go" });
          return {
            body: {
              groups: [
                {
                  displayName: "Go",
                  buckets: [{ window: "5h", remainingFraction: 0.4, resetTime: 4070908800000 }],
                },
              ],
            },
          };
        },
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      expect(account).toMatchObject({ id: "opencode-go.json", driver: "opencode" });
      expect(account?.usageLimits.windows).toMatchObject([
        {
          id: "plugin_1_5h",
          kind: "session",
          label: "Go · 5h",
          providerIds: ["opencode-go"],
          usedPercent: expect.closeTo(60, 5),
        },
      ]);
      expect(test.requests.some((request) => request.path.includes("/requests/api-call"))).toBe(
        false,
      );
    }),
  );

  it.effect("does not probe a v0 account whose quota_probe is null", () =>
    Effect.gen(function* () {
      const test = fixture({
        hubVersion: "v0",
        accounts: [{ id: "legacy.json", auth_index: "l", provider: "legacy", quota_probe: null }],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["legacy"],
      });
      expect(
        test.requests.filter((request) => request.path.endsWith("/v0/management/quota/fetch")),
      ).toHaveLength(0);
    }),
  );

  it.effect("rejects dot-segment quota plugin ids", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "dot.json",
            auth_index: "dot",
            provider: "dot-provider",
            supports_quota: true,
            quota_plugin_id: ".",
          },
          {
            id: "dotdot.json",
            auth_index: "dotdot",
            provider: "dotdot-provider",
            supports_quota: true,
            quota_plugin_id: "..",
          },
        ],
      });
      const api = yield* test.api;
      expect(yield* api.readAccounts(config)).toEqual({
        accounts: [],
        unreadProviders: ["dot-provider", "dotdot-provider"],
      });
      expect(test.requests.some((request) => request.path.includes("/plugins/"))).toBe(false);
    }),
  );

  it.effect("sanitizes plugin provider slugs into provider driver kinds", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "numeric.json",
            auth_index: "n",
            provider: "123 weird!! provider",
            supports_quota: true,
            quota_plugin_id: "p",
          },
          {
            id: "builtin.json",
            auth_index: "b",
            provider: "codex",
          },
        ],
        pluginQuota: () => ({
          body: {
            groups: [
              {
                displayName: "One",
                buckets: [{ window: "session", remainingFraction: 0 }],
              },
            ],
          },
        }),
        upstream: () => ({ status: 200, body: { rate_limit: null } }),
      });
      const { accounts: result } = yield* (yield* test.api).readAccounts(config);
      expect(result.find((account) => account.id === "numeric.json")?.driver).toBe(
        "hub-123-weird-provider",
      );
      expect(result.find((account) => account.id === "builtin.json")?.driver).toBe("codex");
      expect(test.requests.filter((request) => request.path.includes("/plugins/"))).toHaveLength(1);
    }),
  );

  it.effect(
    "scopes a full OpenCode Go plugin group to Go models regardless of its display name",
    () =>
      Effect.gen(function* () {
        const test = fixture({
          accounts: [
            {
              id: "opencode-go.json",
              auth_index: "go",
              provider: "opencode-go",
              supports_quota: true,
              quota_plugin_id: "plugin/opencode-go",
            },
          ],
          pluginQuota: () => ({
            body: {
              groups: [
                {
                  displayName: "OpenCode Go",
                  buckets: [{ window: "5h", remainingFraction: 0, resetTime: 4070908800000 }],
                },
              ],
            },
          }),
        });
        const {
          accounts: [account],
        } = yield* (yield* test.api).readAccounts(config);
        const [window] = account?.usageLimits.windows ?? [];
        expect(window).toMatchObject({
          id: "plugin_1_5h",
          kind: "session",
          usedPercent: 100,
          providerIds: ["opencode-go"],
        });
        expect(window && usageWindowAppliesToModel("opencode", window, null)).toBe(false);
        expect(window && usageWindowAppliesToModel("opencode", window, "opencode/big-pickle")).toBe(
          false,
        );
        expect(window && usageWindowAppliesToModel("opencode", window, "opencode-go/glm-5.3")).toBe(
          true,
        );
      }),
  );

  it.effect("keeps plugin window IDs out of Claude's scoped window prefix", () =>
    Effect.gen(function* () {
      const test = fixture({
        accounts: [
          {
            id: "kimi.json",
            auth_index: "k",
            provider: "Kimi AI",
            supports_quota: true,
            quota_plugin_id: "plugin/kimi",
          },
        ],
        pluginQuota: () => ({
          body: {
            groups: [
              {
                displayName: "Seven day",
                buckets: [{ window: "5h", remainingFraction: 0.5 }],
              },
            ],
          },
        }),
      });
      const {
        accounts: [account],
      } = yield* (yield* test.api).readAccounts(config);
      const [window] = account?.usageLimits.windows ?? [];
      expect(window).toMatchObject({ id: "plugin_1_5h", label: "Seven day · 5h" });
      expect(window && windowLimitsModel(window, null)).toBe(true);
      expect(window && windowLimitsModel(window, "claude-opus-5")).toBe(true);
    }),
  );
});
