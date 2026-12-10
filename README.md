# UniAuth

CycleUni 帳號：UniBooks 與 UniCou 共用的登入與身分平台。

| 目錄 | 內容 |
| --- | --- |
| [`docs/`](docs) | 設計：[概念與決定](docs/00-concept.md)、[Schema](docs/01-schema.md)、[RPC 與 API](docs/02-rpc-api.md)、[UniBooks 遷移](docs/03-unibooks-migration.md)、[部署設定清單](docs/04-deployment.md) |
| [`api/`](api) | Cloudflare Worker（Hono）：HTTP API `cycleuni.com/account/api/*`，以及給產品綁定的 RPC entrypoint |
| `web/` | 託管登入頁與帳號中心（Static Assets，`/account/*`）|

## 開發

需要 Node 22 以上。

```bash
cd api && npm install
npm run check      # lint、typecheck、format、測試
npm run dev        # wrangler dev（http://localhost:8787/account/api/health）
```

第一次 `npm run dev` 會複製 `.dev.vars.example` 為 `.dev.vars` 並套用本機 D1 migration。

## 產品如何綁定

在產品的 `wrangler.jsonc`：

```jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]  // UniCou 用 "UniCouClient"
```

`entrypoint` 決定產品身分（見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §2），可用的方法見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §13。

## 狀態

後端與託管頁已可用（約 150 個測試）：密碼、Google、Apple 登入與換綁、註冊與 Email 確認、忘記密碼、授權碼流程、帳號狀態檢查、寄信（`account@cycleuni.com`，Mailjet）。細節與未做項目見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §13。

部署前要設定的 secrets：`SECRET_KEY`、`TURNSTILE_SECRET`、`MAILJET_API_KEY`、`MAILJET_SECRET_KEY`；以及 `GOOGLE_CLIENT_IDS`、`APPLE_CLIENT_IDS`、`APPLE_SERVICES_ID`、`TURNSTILE_SITE_KEY`（vars）和 `clients` 表裡兩個產品的 `redirect_uris`、`google_audiences`、`apple_audiences`。
