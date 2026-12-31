# UniAuth

CycleUni 帳號：UniBooks 與 UniCou 共用的登入與身分平台。

| 目錄 | 內容 |
| --- | --- |
| [`docs/`](docs) | 設計：[概念與決定](docs/00-concept.md)、[Schema](docs/01-schema.md)、[RPC 與 API](docs/02-rpc-api.md)、[UniBooks 遷移](docs/03-unibooks-migration.md)、[部署設定清單](docs/04-deployment.md)、[上線與切換手冊](docs/12-launch-runbook.md)、[隱私權文字缺口（草稿）](docs/13-privacy-text-gaps.md)、[資料歸屬表（新欄位放哪、哪些不得離開 UniAuth）](docs/14-data-ownership.md)、[帳號邊界（討論稿）](docs/08-account-boundary.md)、[低負載最佳化（審計與計畫）](docs/09-performance.md)、[Standing 鏡像同步（產品請求路徑零 RPC；UniAuth 端已實作，見 §15）](docs/11-standing-sync.md)、[效能變更紀錄](docs/10-perf-changes.md)、[以學校密碼登入](docs/18-school-password.md) |
| [`api/`](api) | Cloudflare Worker（Hono）：HTTP API `cycleuni.com/account/api/*`，以及給產品綁定的 RPC entrypoint |
| [`web/`](web) | 託管登入頁與帳號中心（Astro 靜態輸出，由 Worker 的 Static Assets 提供 `/account/*`）|
| [`admin/`](admin) | 員工管理後台（獨立的 Astro 專案，`base: '/account/admin'`；建置時併進 `web/dist/account/admin`，同一個 Static Assets 目錄）|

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

專案根目錄：

```bash
npm run build      # 複製標誌 → 建 web → 建 admin → 把 admin/dist 併進 web/dist/account/admin
npm run check      # web、admin、api 的檢查（api 測試不需要 web/dist；本機有 api/.dev.vars 時有 4 個測試會因 SITE_ORIGIN 失敗，跑測試前先把它移開）
```

`wrangler dev`（`.claude/launch.json` 的 `uniauth`）只在 `web/dist` 不存在時建置 web；要看管理後台請先在根目錄跑 `npm run build`，之後每次重建都要重新載入頁面。管理後台的第一位平台管理員見 [docs/04-deployment.md](docs/04-deployment.md) §5.2。

第一次 `npm run dev` 會複製 `.dev.vars.example` 為 `.dev.vars`，並對 `DATABASE_URL` 指向的本機 Postgres 套用 migration（`api/scripts/migrate.mjs`）。

### web/ 結構

- `src/pages/account/*.astro`：每個頁面一個檔案，對應網址 `/account`、`/account/login` 等（`build.format: 'file'`，不帶 `.html`）。
- 頁面一覽：`login`、`register`、`forgot-password`、`reset-password`、`verify-email`、`confirm-email`、`verify-school-email`（學校信箱確認連結）、`authorize`、帳號首頁；帳號首頁含唯讀的「學校」區塊（`GET /me/overview` 的 `school`）。舊網址 `/account/admin-terms`、`admin-school-ids`、`admin-school-verifications` 由 `public/_redirects` 301 導到管理後台。
- `src/layouts`、`src/components`：共用版面（品牌列、`lang`、`color-scheme`）與小元件（欄位、訊息區、Turnstile、社群登入按鈕）。
- `src/scripts/*.ts`：各頁的邏輯；`src/lib/*.ts`：API client、Turnstile、Google／Apple、passkey、登入後導向。皆打包成 `/account/_astro/*.js` 外部檔，**不能內嵌**（CSP 沒有 `'unsafe-inline'`）。
- `src/i18n`：`zh-TW.ts`、`zh-HK.ts`、`en.ts` 字典與錯誤碼對照；`test/i18n.test.ts` 在三種語言的 key 不一致時失敗。
- `public/_headers`：CSP 等標頭，建置時複製到 `dist/`。
- `src/styles/tokens.css`：**所有視覺值**（色彩、字型、間距、圓角、陰影）都只在這裡；`base.css`、`components.css` 只讀 token；產品情境（產品標誌、UniCou 的強調色）只在 `product.css`。

### admin/ 結構

- 獨立專案（自己的 `package.json`、lockfile、`tsconfig`、`vitest`），Astro 靜態輸出，無框架 island，無內嵌腳本／樣式。頁面：`index`（儀表板）、`users`、`clients`、`terms`、`settings`、`schools`、`student-ids`、`verifications`、`staff`、`audit`。導覽依 `GET /admin/me` 的權限繪製，沒有權限的項目不存在於 DOM。
- 與 web 共用的方式是**用 import 引用，不複製**（別名 `@web` ＝ `../web/src`）：`tokens.css`／`base.css`／`components.css`（`admin/src/styles/admin.css` 以相對路徑 `@import`）、i18n 核心與語言 runtime、API client、DOM 小工具。管理後台自己的文字在 `admin/src/i18n/*`，由 `extendDictionaries()` 併入 web 的字典（key 重複會直接丟錯）。詳見 [docs/05-web-design.md](docs/05-web-design.md) §15。
- `admin/public/_headers`：只有 CSP（較嚴格：只有 `'self'`），用絕對路徑 `/account/admin/*`，`npm run merge:admin` 附加到 `web/dist/_headers`。

## 部署時的遷移連到哪個資料庫

push `main` 時由 Cloudflare Workers Builds 自動部署，先跑遷移再上線（指令見 [docs/04-deployment.md](docs/04-deployment.md) §2.1）。遷移只看 `DATABASE_URL`，不看 Hyperdrive，所以兩者**必須是同一個 Neon 資料庫 `uniauth`**：

| 用途 | 連線設定在哪裡 |
| --- | --- |
| Workers Builds 自動部署時的遷移 | Cloudflare → Worker `uniauth` → Settings → Build 的建置變數 `DATABASE_URL` |
| 本機 `npm run deploy`／`npm run migrate:remote`（在 `api/`） | `api/.dev.vars.neon` 的 `DATABASE_URL`（不進版控） |
| 線上 Worker 讀寫資料 | Hyperdrive 設定（`api/wrangler.jsonc` 的 `UNIAUTH_DB`） |

- `DATABASE_URL` 用 Neon 的**直連**字串（主機名稱不含 `-pooler`），結尾的庫名是 `/uniauth`。UniAuth 與 UniCou 是兩個不同的 Neon 專案，主機名稱不同，不能互用。
- 填到別的資料庫時，部署 log 照樣顯示 `applied …` 而且部署成功，但正式資料庫沒有變動（2026-12 發生過，當時填成 `/neondb`）。`neondb` 已在 2026-12-22 刪除，再填成它會讓遷移連線失敗、部署中止；不要重建它。
- 有新遷移的部署完成後，在 `uniauth` 庫查 `SELECT name, applied_at FROM schema_migrations ORDER BY name`，確認新檔案在裡面。`/health` 只表示 Worker 有回應，不檢查遷移。

## 產品如何綁定

在產品的 `wrangler.jsonc`：

```jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]  // UniCou 用 "UniCouClient"
```

`entrypoint` 決定產品身分（見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §2），可用的方法見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §13。

## 設定管理員

管理員帳號都沒有介面可以授予第一位，要用 SQL（用 Neon 的**直連**連線字串，不要用 Hyperdrive）。每一步都要先在對應網站用 CycleUni 帳號登入一次，帳號才會存在資料庫裡。

### UniAuth 的第一位平台管理員

1. 在 `https://cycleuni.com/account` 註冊、確認 Email，並新增**至少一把** passkey（正式環境所有員工都要用 passkey 登入，沒有 passkey 的 session 進不了管理後台）。
2. 對 UniAuth 的資料庫執行：

   ```bash
   psql "$DATABASE_URL" -c "UPDATE users SET is_platform_admin = 1 WHERE email = 'you@example.com'"
   ```

3. 之後的員工由管理後台（`/account/admin` 的「員工」）授予。細節見 [docs/04-deployment.md](docs/04-deployment.md) §5.2。

### UniCou 的超級管理員

UniCou 的管理員有三層（`users.admin_scope`）：`super`（超級管理員）、`platform`（平台管理員）、`school`（校方）。只有超級管理員能授予或收回平台管理員，也只有他們能改全站預設節次表。第一位超級管理員同樣要用 SQL：

1. 在 `https://unicou.app` 以 CycleUni 帳號登入一次（UniCou 在登入時才建立自己的帳號列；Email 要先在 UniAuth 確認過）。
2. 對 **UniCou 的資料庫**（Neon 的 `unicou`，不是 UniAuth 的）執行：

   ```bash
   psql "$DATABASE_URL" -c "UPDATE users SET role = 'admin', admin_scope = 'super', updated_at = (extract(epoch FROM now()) * 1000)::bigint WHERE email = 'you@example.com'"
   ```

3. 登出再登入一次（角色在登入時讀取），後台在 `https://unicou.app/admin/login/`。之後的平台管理員、校方管理員由超級管理員在後台的「使用者」頁授予。
4. 全部管理員都新增好至少兩把 passkey、確認進得了後台後，把 UniCou `wrangler.jsonc` 的 `ADMIN_PASSKEY_REQUIRED` 從 `"0"` 改成 `"1"`（順序與緊急解除見 UniCou 的 `docs/runbook-launch.md` §10）。

## 狀態

後端與託管頁已可用（約 150 個測試）：密碼、Google、Apple 登入與換綁、註冊與 Email 確認、忘記密碼、授權碼流程、帳號狀態檢查、寄信（`services@cycleuni.com`，Mailjet）。細節與未做項目見 [docs/02-rpc-api.md](docs/02-rpc-api.md) §13。

部署前要設定的 secrets：`SECRET_KEY`、`TURNSTILE_SECRET`、`MAILJET_API_KEY`、`MAILJET_SECRET_KEY`；以及 `GOOGLE_CLIENT_IDS`、`APPLE_CLIENT_IDS`、`APPLE_SERVICES_ID`、`TURNSTILE_SITE_KEY`與兩個產品的 `CLIENT_REDIRECT_URIS`、`CLIENT_GOOGLE_AUDIENCES`、`CLIENT_APPLE_AUDIENCES`、`CLIENT_ORIGINS`（vars）。

## 品牌素材（子模組）

CycleUni 的標誌放在獨立儲存庫 [CycleUni/CycleUni-logo](https://github.com/CycleUni/CycleUni-logo)，以 git 子模組掛在 `vendor/cycleuni-logo`。網站只用其中四個檔案（淺色與深色的字樣標誌、圖示），由 `scripts/sync-brand.mjs` 在 `npm run build`、`npm run check` 前複製到 `web/public/account/brand/cycleuni` 與 `admin/public/brand/cycleuni`；這些複製品不進版控，要改標誌請到標誌儲存庫改，再更新子模組指標。

```bash
git clone --recurse-submodules <此儲存庫>         # 新複製
git submodule update --init vendor/cycleuni-logo   # 已複製但沒有子模組內容時（CI、部署工作也要）
git -C vendor/cycleuni-logo pull origin main       # 取得標誌的新版本，之後 commit 子模組指標
```
