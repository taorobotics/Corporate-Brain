import type { Express, Request, Response } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_SOURCE_URL = "https://linoroute.com/api/pricing";
const DEFAULT_GROUP = "linoroute";
const DEFAULT_USD_TO_CNY = 7.2;
const MAX_SOURCE_BYTES = 8 * 1024 * 1024;

type UnknownRecord = Record<string, unknown>;

export type ProviderPriceModel = {
  model_name: string;
  group_name: string;
  price_unit?: "per_1m_tokens" | "per_call" | "per_second";
  input_price?: number;
  output_price?: number | null;
  cache_input_price?: number | null;
  cache_create_price?: number | null;
  cache_create_price_1h?: number | null;
  unit_price?: number;
  enabled?: boolean;
};

export type ProviderPricingPayload = {
  schema_version: "1.1";
  success: true;
  message: "";
  data: {
    currency: "CNY";
    price_unit: "per_1m_tokens";
    site_name: string;
    site_domain: string;
    updated_at: string;
    models: ProviderPriceModel[];
  };
};

export type ProviderPricingBuildOptions = {
  usdToCny?: number;
  siteName?: string;
  siteDomain?: string;
  groupName?: string;
  updatedAt?: string;
};

export type ProviderPricingOptions = ProviderPricingBuildOptions & {
  sourceUrl?: string;
  authSecret?: string;
  cacheTtlMs?: number;
  sourceFetch?: typeof fetch;
};

function numberValue(value: unknown) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function positive(value: unknown) {
  const parsed = numberValue(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function roundPrice(value: number) {
  return Number(value.toFixed(10));
}

function sourceModels(source: unknown): UnknownRecord[] {
  if (!source || typeof source !== "object") return [];
  const data = (source as UnknownRecord).data;
  return Array.isArray(data)
    ? data.filter(
        (item): item is UnknownRecord =>
          !!item && typeof item === "object" && !Array.isArray(item),
      )
    : [];
}

function groupsFor(
  record: UnknownRecord,
  groupRatios: UnknownRecord,
  fallback: string,
) {
  const groups = Array.isArray(record.enable_groups)
    ? record.enable_groups.filter(
        (group): group is string =>
          typeof group === "string" && group.trim().length > 0,
      )
    : [];
  const unique = [...new Set(groups.map((group) => group.trim()))];
  if (!unique.length) return [{ name: fallback, ratio: 1 }];
  return unique.map((name) => ({
    name,
    // The LinoRoute web client falls back to 1 when a group ratio is absent.
    ratio: positive(groupRatios[name]) ?? 1,
  }));
}

function timestampFrom(value: unknown) {
  const numeric = numberValue(value);
  if (numeric !== undefined) {
    const date = new Date(numeric * 1000);
    if (!Number.isNaN(date.valueOf())) return date.toISOString();
  }
  if (typeof value === "string") {
    const date = new Date(value);
    if (!Number.isNaN(date.valueOf())) return date.toISOString();
  }
  return new Date().toISOString();
}

function modelForGroup(
  record: UnknownRecord,
  groupName: string,
  groupRatio: number,
  usdToCny: number,
): ProviderPriceModel | undefined {
  const modelName =
    typeof record.model_name === "string" ? record.model_name.trim() : "";
  if (!modelName) return undefined;
  const quotaType = numberValue(record.quota_type) ?? 0;
  const enabled = record.available !== false;
  if (quotaType === 0) {
    const modelRatio = positive(record.model_ratio);
    if (modelRatio === undefined) return undefined;
    const input = roundPrice(2 * modelRatio * groupRatio * usdToCny);
    if (!(input > 0)) return undefined;
    const outputRatio = positive(record.completion_ratio);
    const output =
      outputRatio === undefined
        ? null
        : roundPrice(2 * modelRatio * outputRatio * groupRatio * usdToCny);
    const cacheInputRatio = positive(record.cache_ratio);
    const cacheCreateRatio = positive(
      record.cache_create_price_ratio ?? record.cache_creation_ratio,
    );
    const cacheCreate5mRatio = positive(record.cache_creation_5m_ratio);
    const cacheCreate1hRatio = positive(record.cache_creation_1h_ratio);
    return {
      model_name: modelName,
      group_name: groupName,
      price_unit: "per_1m_tokens",
      input_price: input,
      output_price: output,
      cache_input_price:
        cacheInputRatio === undefined
          ? null
          : roundPrice(input * cacheInputRatio),
      cache_create_price:
        cacheCreate5mRatio !== undefined
          ? roundPrice(input * cacheCreate5mRatio)
          : cacheCreateRatio === undefined
            ? null
            : roundPrice(input * cacheCreateRatio),
      cache_create_price_1h:
        cacheCreate1hRatio === undefined
          ? null
          : roundPrice(input * cacheCreate1hRatio),
      enabled,
    };
  }
  // LinoRoute's quota_type=1 records are billed per request. Entries with a
  // zero model_price are intentionally omitted because Hvoy rejects zero unit
  // prices and the source does not expose a usable public price for them.
  if (quotaType === 1) {
    const modelPrice = positive(record.model_price);
    if (modelPrice === undefined) return undefined;
    const unitPrice = roundPrice(modelPrice * groupRatio * usdToCny);
    if (!(unitPrice > 0)) return undefined;
    return {
      model_name: modelName,
      group_name: groupName,
      price_unit: "per_call",
      unit_price: unitPrice,
      enabled,
    };
  }
  return undefined;
}

export function buildProviderPricing(
  source: unknown,
  options: ProviderPricingBuildOptions = {},
): ProviderPricingPayload {
  const usdToCny = positive(options.usdToCny) ?? DEFAULT_USD_TO_CNY;
  const siteName = options.siteName?.trim() || "LinoRoute";
  const siteDomain = options.siteDomain?.trim() || "linoroute.com";
  const fallbackGroup = options.groupName?.trim() || DEFAULT_GROUP;
  const root =
    source && typeof source === "object" ? (source as UnknownRecord) : {};
  const rawRatios = root.group_ratio;
  const groupRatios: UnknownRecord =
    rawRatios && typeof rawRatios === "object" && !Array.isArray(rawRatios)
      ? (rawRatios as UnknownRecord)
      : {};
  const models: ProviderPriceModel[] = [];
  const seen = new Set<string>();
  for (const record of sourceModels(source)) {
    for (const group of groupsFor(record, groupRatios, fallbackGroup)) {
      const item = modelForGroup(record, group.name, group.ratio, usdToCny);
      if (!item) continue;
      const key = `${item.model_name}\u0000${item.group_name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(item);
    }
  }
  return {
    schema_version: "1.1",
    success: true,
    message: "",
    data: {
      currency: "CNY",
      price_unit: "per_1m_tokens",
      site_name: siteName,
      site_domain: siteDomain,
      updated_at: options.updatedAt ?? new Date().toISOString(),
      models,
    },
  };
}

function validSourceUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("价格源必须使用 HTTPS");
  if (!/^(?:www\.)?linoroute\.com$/i.test(url.hostname))
    throw new Error("价格源必须是 linoroute.com");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("价格源不能包含账号、查询参数或片段");
  return url.toString().replace(/\/$/, "");
}

function authorized(req: Request, secret: string) {
  if (!secret) return true;
  const timestamp = req.get("X-Hvoy-Ts");
  const signature = req.get("X-Hvoy-Sign");
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  const seconds = Number(timestamp);
  if (
    !Number.isSafeInteger(seconds) ||
    Math.abs(Date.now() / 1000 - seconds) > 60
  )
    return false;
  const expected = createHmac("sha256", secret).update(timestamp).digest("hex");
  const actual = Buffer.from(signature, "utf8");
  const wanted = Buffer.from(expected, "utf8");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

async function readJson(response: globalThis.Response) {
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_SOURCE_BYTES) throw new Error("价格源响应过大");
  return JSON.parse(Buffer.from(body).toString("utf8")) as unknown;
}

export function mountProviderPricing(
  app: Express,
  options: ProviderPricingOptions = {},
) {
  const sourceUrl = validSourceUrl(
    options.sourceUrl ??
      process.env.LINOROUTE_PRICING_SOURCE_URL ??
      DEFAULT_SOURCE_URL,
  );
  const authSecret =
    options.authSecret ?? process.env.HVOY_PROVIDER_PRICING_SECRET ?? "";
  const usdToCny =
    positive(options.usdToCny) ??
    positive(process.env.LINOROUTE_USD_TO_CNY) ??
    DEFAULT_USD_TO_CNY;
  const cacheTtlMs = Math.max(
    5_000,
    Math.min(options.cacheTtlMs ?? 60_000, 3_600_000),
  );
  const sourceFetch = options.sourceFetch ?? fetch;
  let cached:
    { expiresAt: number; payload: ProviderPricingPayload } | undefined;
  let loading: Promise<ProviderPricingPayload> | undefined;

  async function load() {
    if (cached && cached.expiresAt > Date.now()) return cached.payload;
    if (loading) return loading;
    loading = (async () => {
      const response = await sourceFetch(sourceUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
      });
      if (!response.ok) throw new Error(`价格源 HTTP ${response.status}`);
      const source = await readJson(response);
      const updatedAt = timestampFrom(
        response.headers.get("x-server-time") ?? response.headers.get("date"),
      );
      const payload = buildProviderPricing(source, {
        ...options,
        usdToCny,
        updatedAt,
      });
      if (!payload.data.models.length) throw new Error("价格源没有有效价格");
      cached = { expiresAt: Date.now() + cacheTtlMs, payload };
      return payload;
    })();
    try {
      return await loading;
    } finally {
      loading = undefined;
    }
  }

  app.get("/api/provider/pricing", async (req, res: Response) => {
    if (!authorized(req, authSecret))
      return res.status(401).json({ error: "签名缺失、无效或已过期" });
    try {
      const payload = await load();
      res.setHeader(
        "Cache-Control",
        "public, max-age=60, stale-while-revalidate=300",
      );
      res.type("application/json; charset=utf-8").json(payload);
    } catch {
      res.status(502).json({ error: "价格源暂时不可用" });
    }
  });
}
