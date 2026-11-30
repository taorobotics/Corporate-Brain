import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { buildProviderPricing, mountProviderPricing } from "./provider-pricing";

const source = {
  data: [
    {
      model_name: "fixture-chat",
      quota_type: 0,
      model_ratio: 1.5,
      completion_ratio: 4,
      cache_ratio: 0.1,
      cache_creation_5m_ratio: 1.25,
      cache_creation_1h_ratio: 2,
      enable_groups: ["Route-A", "Route-B", "Route-A"],
      available: true,
    },
    {
      model_name: "fixture-image",
      quota_type: 1,
      model_price: 0.2,
      enable_groups: ["Route-A"],
      available: true,
    },
    {
      model_name: "disabled-chat",
      quota_type: 0,
      model_ratio: 1,
      completion_ratio: 2,
      enable_groups: ["Route-A"],
      available: false,
    },
    {
      model_name: "invalid-price",
      quota_type: 1,
      model_price: 0,
      enable_groups: ["Route-A"],
    },
  ],
  group_ratio: { "Route-A": 0.5, "Route-B": 2 },
};

test("buildProviderPricing converts LinoRoute ratios into Hvoy token and call prices", () => {
  const payload = buildProviderPricing(source, {
    usdToCny: 7,
    updatedAt: "2026-11-26T00:00:00Z",
  });
  assert.equal(payload.schema_version, "1.1");
  assert.equal(payload.data.currency, "CNY");
  assert.equal(payload.data.updated_at, "2026-11-26T00:00:00Z");
  assert.deepEqual(
    payload.data.models.map((model) => [
      model.model_name,
      model.group_name,
      model.price_unit,
    ]),
    [
      ["fixture-chat", "Route-A", "per_1m_tokens"],
      ["fixture-chat", "Route-B", "per_1m_tokens"],
      ["fixture-image", "Route-A", "per_call"],
      ["disabled-chat", "Route-A", "per_1m_tokens"],
    ],
  );
  const cheap = payload.data.models[0];
  assert.equal(cheap.input_price, 10.5);
  assert.equal(cheap.output_price, 42);
  assert.equal(cheap.cache_input_price, 1.05);
  assert.equal(cheap.cache_create_price, 13.125);
  assert.equal(cheap.cache_create_price_1h, 21);
  assert.equal(payload.data.models[2].unit_price, 0.7);
  assert.equal(payload.data.models[3].enabled, false);
});

test("mountProviderPricing verifies the optional Hvoy signature and caches source data", async (t) => {
  let calls = 0;
  const secret = "fixture-secret";
  const app = (await import("express")).default();
  mountProviderPricing(app, {
    authSecret: secret,
    usdToCny: 7,
    cacheTtlMs: 60_000,
    sourceFetch: async () => {
      calls++;
      return Response.json(source, {
        headers: { "x-server-time": "1795651200" },
      });
    },
  });
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/provider/pricing`;
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = createHmac("sha256", secret).update(ts).digest("hex");
  const signed = await fetch(base, {
    headers: { "X-Hvoy-Ts": ts, "X-Hvoy-Sign": sign },
  });
  assert.equal(signed.status, 200);
  assert.equal((await signed.json()).success, true);
  assert.equal(calls, 1);
  const cached = await fetch(base, {
    headers: { "X-Hvoy-Ts": ts, "X-Hvoy-Sign": sign },
  });
  assert.equal(cached.status, 200);
  assert.equal(calls, 1);
  const missing = await fetch(base);
  assert.equal(missing.status, 401);
  const staleTs = String(Math.floor(Date.now() / 1000) - 61);
  const staleSign = createHmac("sha256", secret).update(staleTs).digest("hex");
  const stale = await fetch(base, {
    headers: { "X-Hvoy-Ts": staleTs, "X-Hvoy-Sign": staleSign },
  });
  assert.equal(stale.status, 401);
});
