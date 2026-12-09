# UniAuth

CycleUni 帳號：UniBooks 與 UniCou 共用的登入與身分平台。

| 目錄 | 內容 |
| --- | --- |
| [`docs/`](docs) | 設計：[概念與決定](docs/00-concept.md)、[Schema](docs/01-schema.md)、[RPC 與 API](docs/02-rpc-api.md) |
| [`api/`](api) | Cloudflare Worker（Hono）：HTTP API `cycleuni.com/account/api/v1/*`，以及給產品綁定的 RPC entrypoint |
| `web/` | 託管登入頁與帳號中心（尚未建立；Static Assets，`/account/*`）|

## 開發

需要 Node 22 以上。

```bash
cd api && npm install
npm run check      # lint、typecheck、format、測試
npm run dev        # wrangler dev（http://localhost:8787/account/api/v1/health）
```

第一次 `npm run dev` 會複製 `.dev.vars.example` 為 `.dev.vars` 並套用本機 D1 migration。

## 產品如何綁定

在產品的 `wrangler.jsonc`：

```jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]  // UniCou 用 "UniCouClient"
```

`entrypoint` 決定產品身分（見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §2），目前只有 `ping()`，其餘方法依設計文件逐步加入。

## 狀態

骨架階段：Worker 啟動、`/health`、`/config`、schema migration 0001、密碼雜湊（與 UniBooks 位元組相容）、CodeStore Durable Object。登入流程、RPC 方法、學校主檔、遷移工具尚未實作。
