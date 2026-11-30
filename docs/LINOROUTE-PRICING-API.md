# LinoRoute · hvoyAI 价格接口

本项目提供给 hvoyAI 抓取的规范接口：

```text
GET https://pricing.linoroute.com/api/provider/pricing
```

接口响应遵循 hvoyAI Provider Pricing API 1.1。没有设置签名密钥时接口公开可读；生产环境建议设置 `HVOY_PROVIDER_PRICING_SECRET`，然后把相同密钥交给 hvoyAI 站长后台。请求带 `X-Hvoy-Ts`（Unix 秒）和 `X-Hvoy-Sign`（`hex(HMAC-SHA256(secret, X-Hvoy-Ts))`）时，服务会拒绝缺失、错误或超过 60 秒的签名。

## 价格口径

数据源默认为 `https://linoroute.com/api/pricing`。LinoRoute token 模型按其公开页面使用的公式换算：

```text
输入 USD / 1M tokens = 2 × model_ratio × group_ratio
输出 USD / 1M tokens = 输入 × completion_ratio
```

缓存价格继承 LinoRoute 的 `cache_ratio`、`cache_creation_5m_ratio` 和 `cache_creation_1h_ratio`。接口再乘 `LINOROUTE_USD_TO_CNY`（默认 7.2）输出 CNY。按次模型使用 `model_price × group_ratio × LINOROUTE_USD_TO_CNY`；LinoRoute 返回零价格或无法转换的记录会跳过，避免向 hvoyAI 提交无效价格。每个 `model_name + enable_groups[]` 组合会作为一条稳定记录，`group_name` 使用 LinoRoute 的分组名。

汇率不是 LinoRoute 的固定承诺，部署时请按实际充值口径设置 `LINOROUTE_USD_TO_CNY`，改动后重启服务即可。接口对源数据缓存约 60 秒，单次源请求超时 15 秒。

## 服务器配置

在 177.2.18.20 上把 DNS 添加为：

```text
pricing.linoroute.com  A  177.2.18.20
```

服务环境示例（不要把真实密钥提交到 Git）：

```dotenv
NODE_ENV=production
HOST=127.0.0.1
PORT=4310
LINOROUTE_PRICING_SOURCE_URL=https://linoroute.com/api/pricing
LINOROUTE_USD_TO_CNY=7.2
HVOY_PROVIDER_PRICING_SECRET=替换为随机长密钥
```

先按项目部署流程构建并启动服务器包，再为 `pricing.linoroute.com` 配置 HTTPS。Nginx 只代理价格接口，避免把公司后台和账号接口暴露到这个二级域名：

```nginx
server {
    listen 443 ssl http2;
    server_name pricing.linoroute.com;

    # 证书由部署环境管理，例如 certbot 或现有证书自动续期。
    ssl_certificate     /etc/letsencrypt/live/pricing.linoroute.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/pricing.linoroute.com/privkey.pem;

    location = /api/provider/pricing {
        proxy_pass http://127.0.0.1:4310;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }

    location / { return 404; }
}
```

HTTP 入口应只用于 ACME 证书验证或 301 跳转到 HTTPS。反向代理更新后，从公网执行：

```bash
curl --fail --show-error https://pricing.linoroute.com/api/provider/pricing
```

如果启用了签名，用 hvoyAI 测试页或下面的请求检查验签：

```bash
ts=$(date +%s)
sign=$(printf %s "$ts" | openssl dgst -sha256 -hmac "$HVOY_PROVIDER_PRICING_SECRET" -hex | sed 's/^.* //')
curl --fail --show-error \
  -H "X-Hvoy-Ts: $ts" \
  -H "X-Hvoy-Sign: $sign" \
  https://pricing.linoroute.com/api/provider/pricing
```

返回中应看到 `schema_version: "1.1"`、`success: true`、`currency: "CNY"`、非空 `models`，以及 `price_unit` 为 `per_1m_tokens`；按次记录会在单条模型上覆盖为 `per_call`。将最终 URL 提交到 hvoyAI 站长后台工单：

```text
https://pricing.linoroute.com/api/provider/pricing
```

部署完成后若更换域名、汇率或签名密钥，应重新执行公网自测并在工单中更新 URL 或验签信息。接口不会读取公司数据库、员工聊天、模型密钥或内部技能。
