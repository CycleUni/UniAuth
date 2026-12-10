# UniAuth

CycleUni 帳號：UniBooks 與 UniCou 共用的登入與身分平台。

| 目錄 | 內容 |
| --- | --- |
| [`docs/`](docs) | 設計：[概念與決定](docs/00-concept.md)、[Schema](docs/01-schema.md)、[RPC 與 API](docs/02-rpc-api.md)、[UniBooks 遷移](docs/03-unibooks-migration.md)、[部署設定清單](docs/04-deployment.md) |
| [`api/`](api) | Cloudflare Worker（Hono）：HTTP API `cycleuni.com/account/api/*`，以及給產品綁定的 RPC entrypoint |
| [`web/`](web) | 託管登入頁與帳號中心（Astro 靜態輸出，由 Worker 的 Static Assets 提供 `/account/*`）|

## 開發

需要 Node 22 以上。

```bash
cd api && npm install
npm run check      # lint、typecheck、format、測試
npm run dev        # wrangler dev（http://localhost:8787/account/api/health）
```

託管頁在 `web/`（Astro，TypeScript，無 UI 框架），**部署或 `wrangler dev` 前要先建置**，輸出到 `web/dist`（`api/wrangler.jsonc` 的 `assets.directory`）：

```bash
cd web && npm ci
npm run check      # astro check、i18n 測試、建置、檢查 dist 沒有內嵌腳本／樣式（符合 CSP）
npm run build      # 只建置
```

專案根目錄的 `npm run check` 依序跑 web 與 api 的檢查。api 的測試不需要 `web/dist`。

第一次 `npm run dev` 會複製 `.dev.vars.example` 為 `.dev.vars` 並套用本機 D1 migration。

### web/ 結構

- `src/pages/account/*.astro`：每個頁面一個檔案，對應網址 `/account`、`/account/login` 等（`build.format: 'file'`，不帶 `.html`）。
- 頁面一覽：`login`、`register`、`forgot-password`、`reset-password`、`verify-email`、`confirm-email`、`verify-school-email`（學校信箱確認連結）、`authorize`、帳號首頁；管理員：`admin-terms`（條款版本）、`admin-school-ids`（學生證審核）、`admin-school-verifications`（學校驗證與撤銷）。
- `src/layouts`、`src/components`：共用版面（品牌列、`lang`、`color-scheme`）與小元件（欄位、訊息區、Turnstile、社群登入按鈕、管理員頁籤）。
- `src/scripts/*.ts`：各頁的邏輯；`src/lib/*.ts`：API client、Turnstile、Google／Apple、passkey、登入後導向。皆打包成 `/account/_astro/*.js` 外部檔，**不能內嵌**（CSP 沒有 `'unsafe-inline'`）。
- `src/i18n`：`zh-TW.ts`、`zh-HK.ts`、`en.ts` 字典與錯誤碼對照；`test/i18n.test.ts` 在三種語言的 key 不一致時失敗。
- `public/_headers`：CSP 等標頭，建置時複製到 `dist/`。

## 產品如何綁定

在產品的 `wrangler.jsonc`：

```jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]  // UniCou 用 "UniCouClient"
```

`entrypoint` 決定產品身分（見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §2），可用的方法見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §13。

## 狀態

後端與託管頁已可用（約 150 個測試）：密碼、Google、Apple 登入與換綁、註冊與 Email 確認、忘記密碼、授權碼流程、帳號狀態檢查、寄信（`account@cycleuni.com`，Mailjet）。細節與未做項目見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §13。

部署前要設定的 secrets：`SECRET_KEY`、`TURNSTILE_SECRET`、`MAILJET_API_KEY`、`MAILJET_SECRET_KEY`；以及 `GOOGLE_CLIENT_IDS`、`APPLE_CLIENT_IDS`、`APPLE_SERVICES_ID`、`TURNSTILE_SITE_KEY`（vars）和 `clients` 表裡兩個產品的 `redirect_uris`、`google_audiences`、`apple_audiences`。
