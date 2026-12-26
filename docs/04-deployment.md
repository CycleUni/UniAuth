# 部署與設定清單

上線前逐項核對。每一項註明**設定在哪裡**、**填什麼**、**沒設會怎樣**。指令中的路徑以各專案根目錄為準。實際切換的逐步檢核（備份、預發佈驗證、資料對帳、切換順序、公開關卡、停止條件、監控）見 [12-launch-runbook.md](12-launch-runbook.md)。

## 1. 順序

1. 建置託管頁：`cd web && npm ci && npm run build`（產生 `web/dist`，Worker 的 Static Assets 從這裡提供 `/account/*`；沒建置就部署會缺頁面或失敗）。**管理後台**（repo 根的 `admin/`，掛在 `/account/admin`）存在時，改在 repo 根目錄執行 `npm run build`：它先建 `web/`，再建 `admin/`，最後把 `admin/dist` 併進 `web/dist/account/admin`（一個 Worker 只有一個 assets 目錄；`admin/` 還沒有時自動略過，見 [07](07-admin-roles.md) §10）。管理後台是獨立的 Astro 專案（`admin/`，`base: '/account/admin'`）：先 `cd admin && npm ci`；根目錄的 `npm run build` 順序是 `sync:brand`（複製標誌，需要 `git submodule update --init`）→ `web` → `admin` → `merge:admin`。它自己的標頭寫在 `admin/public/_headers`（只有較嚴格的 CSP，絕對路徑 `/account/admin` 與 `/account/admin/*`），併入時附加到 `web/dist/_headers`；`/account/*` 的規則仍然也會套用到這些頁面，所以回應會有兩個 CSP（兩個都被瀏覽器強制執行，較嚴格者生效），其他標頭不重複。舊網址 `/account/admin-terms` 等由 `web/public/_redirects` 301 導向。部署用 `npm run build` 之後在 `api/` 執行 `wrangler deploy`（`--dry-run` 可先檢查）。
2. 建立 Cloudflare 資源並部署 **UniAuth**（`uniauth` Worker）。
3. 建好 Neon 資料庫與 Hyperdrive 設定（§2.1），套用 migration（`npm run migrate`），填好 §3、§4、§5 的設定。
4. 匯入 UniBooks 使用者（[03-unibooks-migration.md](03-unibooks-migration.md)）。
5. 部署兩個產品（它們的 service binding 指向已存在的 `uniauth`），**此時 `AUTH_BACKEND` 仍是 `local`、`UA_STANDING` 仍是 `legacy`**：真人使用者繼續用產品自己的登入。
6. 在 UniAuth 本身用測試帳號驗證（§9）、**真實使用者的資料已匯入 UniAuth 並對帳完成**（§4、[12](12-launch-runbook.md) §4）之後，才把產品的 `AUTH_BACKEND` 改成 `uniauth`（§9.2a：這是全域旗標，改了就是所有人切換，有明確的回滾）。

`uniauth` Worker 必須比產品早部署：產品的 `wrangler.jsonc` 有指向它的 service binding，它不存在時產品部署會失敗。

## 2. Cloudflare 資源

首次部署時依名稱自動建立（`wrangler deploy`），需要 `cycleuni.com` 這個 zone 在同一個帳號。資料庫例外：Neon 與 Hyperdrive 要先手動建（§2.1）。

| 資源 | 名稱 | 用途 |
| --- | --- | --- |
| Worker | `uniauth` | 路由 `cycleuni.com/account*`（`*` 前面沒有斜線：Cloudflare 拿整個網址比對，含 `?` 之後的參數，寫成 `/account` 加 `/account/*` 會漏掉 `/account?link=ready`；官方網站因此不能有以 `/account` 開頭的頁面。只有 `/account/api/*` 先進 Worker，其餘為靜態頁）與 `cycleuni.com/.well-known/webauthn`（passkey 的 related origins 清單，Worker 動態產生；同樣列在 `run_worker_first`，不會被靜態資源蓋掉）。`cycleuni.com` 的其他網站不能自己提供這個路徑 |
| Hyperdrive | `uniauth`（binding `UNIAUTH_DB`） | 連到 Neon 的 Postgres（§2.1）。**不會自動建立**：要先 `wrangler hyperdrive create`，id 填進 `wrangler.jsonc`，**一定要關快取** |
| KV | `UNIAUTH_KV` | 登入失敗計數、合併權杖、換綁權杖、信件頻率 |
| Durable Object | `CodeStore` | 授權碼、WebAuthn 挑戰、SSO state（單次使用） |
| R2 | `uniauth-student-ids`（binding `UNIAUTH_STUDENT_IDS`）| 學生證照片（個資）。**私有**：不要綁自訂網域、不要開 r2.dev；只有 Worker 的管理端點讀得到（`/admin/student-id-requests/{id}/image`）。照片在審核決定或取消當下刪除，審核中最久 30 天，每日 cron 另掃孤兒物件（[06](06-school-verification.md) §5）。**首次部署前先建立**：`wrangler r2 bucket create uniauth-student-ids`（其他資源會依名稱自動建立，R2 也會，但私有設定請在建立時確認）；建議在 bucket 設定開啟加密預設（R2 預設即加密）並限制只有這個 Worker 的 API token 可存取 |
| Queue | `uniauth-mail` ＋ `uniauth-mail-dlq` | 寄信，失敗退避重試，最後進 DLQ。DLQ 先建：`wrangler queues create uniauth-mail-dlq` |
| Queue | `uniauth-events-unibooks`、`uniauth-events-unicou` | 事件給產品；**消費端在產品的 Worker**（各自的 `wrangler.jsonc` 已列為 consumer，重試 5 次後進各自的 DLQ：`uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq`） |
| Queue | `uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq` | 上述兩個事件佇列的 DLQ；**必須先建立**，否則綁了 `dead_letter_queue` 的產品 Worker 部署會失敗：`wrangler queues create uniauth-events-unibooks-dlq`、`wrangler queues create uniauth-events-unicou-dlq`（每個帳號一次） |
| Cron | `17 3 * * *` | 每日清理（含學校資料維護：失效驗證滿 90 天清除信箱與學號，06 §5.1）、結算到期的 suspension、重送 outbox 的保險。被佇列拒收的事件平常由 `OutboxRetry` DO 的 alarm 在幾分鐘內重送（1、5、30、120、360 分鐘退避），不靠 cron |

### 2.1 資料庫：Neon Postgres，經 Hyperdrive

資料庫是 Neon 上的 Postgres；Worker 不直接連 Neon，而是經 Cloudflare Hyperdrive（它在 Cloudflare 那端維持連線池，Worker 每個請求開一條連線，幾乎不花時間）。

1. **Neon 專案**：區域選離台灣最近的（建立時看 Neon 的區域清單；有東京就選東京，否則新加坡 `aws-ap-southeast-1`）。Postgres 16 以上。資料庫名 `uniauth`。免費方案的運算時數、儲存與休眠規則以 Neon 現行方案為準；運算閒置後會休眠，休眠後第一個查詢會慢一些（**未驗證**實際數字）。
2. **Hyperdrive 設定（一定要關快取）**：
   ```bash
   wrangler hyperdrive create uniauth --connection-string="postgres://<user>:<password>@<pooler 以外的 Neon host>/uniauth?sslmode=require" --caching-disabled true
   ```
   把回傳的 id 填進 `api/wrangler.jsonc` 的 `hyperdrive[0].id`（取代 `TODO_HYPERDRIVE_ID`）。連線字串用 Neon 的**直連**位址（不要 `-pooler`，Hyperdrive 自己就是連線池）。**為什麼關快取**：Hyperdrive 預設把相同的讀取查詢快取 60 秒，停權、撤銷 session、standing 版本都可能被讀到舊值；程式沒有辦法逐查詢關掉，只能整個設定關。日後若要給唯讀資料（例如學校清單）用快取，另建第二個有快取的 Hyperdrive 設定與 binding，只給那些查詢用。
3. **Migration**：`cd api && DATABASE_URL='<Neon 直連字串>' npm run migrate`。它依序套用 `src/db/migrations/*.sql`，每個檔案一個交易，記錄在 `schema_migrations`，已套用的跳過。`npm run deploy`（在自己的電腦上）會先檢查 `web/dist` 不比 `web/src`、`admin/src` 舊（`api/scripts/check-web-built.mjs`，否則拒絕，先在 repo 根跑 `npm run build:production`），再跑 `npm run migrate:remote`，讀 `api/.dev.vars.neon` 的 `DATABASE_URL`（Neon 直連字串，不進 repo）；Workers Builds 等沒有這個檔案的環境，改在建置環境變數放 `DATABASE_URL`，部署指令用 `npm run migrate && wrangler deploy`。連線字串只放在執行指令的環境變數，不進 repo、不進 `wrangler.jsonc`。

   **migration 的執行方式與相容規則：**
   - **一次只跑一個**：`api/scripts/migrations.mjs` 整個套用過程持有 `pg_advisory_lock`（同一條連線；呼叫端必須是 `max: 1`，否則拒絕執行），兩個部署或部署加手動 `migrate` 會互相等待，不會同時套同一個檔案。
   - **不得改已套用的檔案**：每個檔案的 SHA-256 存在 `schema_migrations.checksum`，套用後讀回核對；之後檔案內容變了，下一次 `migrate` 直接失敗（要改就新增一個檔案）。有 checksum 之前的舊列在第一次執行時補上（信任當時的檔案內容）。
   - **expand／contract（向下相容）**：`npm run deploy` 與建議的 Workers Builds 指令都是**先 migrate、再 deploy**，所以 migration 套用完、新 Worker 上線之前（以及 `wrangler rollback` 之後），**舊版 Worker 會對著新 schema 跑**。因此每個 migration 必須讓舊版程式照常運作：只新增欄位（可為 NULL 或有預設）、新增表、新增索引（`IF NOT EXISTS`）；**不要在同一次發佈**改名、刪欄位、收緊 CHECK／NOT NULL、改欄位型別。要做這類破壞性改動就拆兩次發佈：先發一版程式不再使用舊欄位（expand 之後），下一次 migration 才刪（contract）。審 migration 的人要回答：「前一版 Worker 對這個 schema 還行嗎？」
   - 事件 outbox 的 `claimed_until`（`0003_outbox_claim.sql`）、清理用索引（`0004_cleanup_indexes.sql`）、使用者清單索引（`0006_users_created_index.sql`）都是這種純新增。`0005_display_name_from_parts.sql` 只改資料（以姓、名重寫 `display_name`，重跑不會再改），舊版 Worker 不受影響；舊的自由顯示名稱不留備份，要找回只能靠 Neon 時間點還原。
4. **本機**：裝 Postgres 16，建 `uniauth_dev`（`createdb uniauth_dev`），`.dev.vars` 的 `DATABASE_URL` 與 `wrangler.jsonc` 的 `localConnectionString` 指向它；`npm run dev` 會先套 migration。測試用另一個資料庫 `uniauth_test`（`TEST_DATABASE_URL`，預設 `postgres://dev:dev@127.0.0.1:5432/uniauth_test`），每次跑測試都會重建。

免費方案的用量：Hyperdrive 免費方案每天約 10 萬次查詢（**以 Cloudflare 現行價目為準**）；`runBatch` 把一組語句併成一次往返，但每個語句仍算一次查詢。

## 3. UniAuth 的變數與密鑰

`vars` 在 `api/wrangler.jsonc`，密鑰用 `wrangler secret put`。

| 名稱 | 種類 | 填什麼 | 沒設會怎樣 |
| --- | --- | --- | --- |
| `ENVIRONMENT` | var | `production`；此值下管理 API 需要 passkey 登入 | 設成其他值會放寬管理員的 passkey 要求 |
| `SITE_ORIGIN` | var | `https://cycleuni.com`；寫進信件連結、也是 CSRF 檢查的來源 | 信件連結錯誤、表單被拒（`errForbiddenOrigin`） |
| `RP_ID` | var | `cycleuni.com`（passkey 綁定的網域，上線後不能改，改了舊 passkey 全部失效） | passkey 無法使用 |
| `TURNSTILE_SITE_KEY` | var | Turnstile 的 site key（見 §5.3） | 目前是 `TODO_…`，託管頁會當作開發模式略過人機驗證；**正式建置用 `npm run build:production`（設 `UNIAUTH_PRODUCTION_BUILD=1`），site key 含 `TODO` 或為空時建置直接失敗**。一般 `npm run build`／`npm run check` 不受影響。Worker 端的 `verifyTurnstile` 一律 fail-closed |
| `TURNSTILE_SECRET` | secret | 對應的 secret | 所有需要人機驗證的請求失敗 |
| `SECRET_KEY` | secret | 至少 32 字元的隨機字串；加密校園 SSO 的 client secret（也是稽核紀錄 IP 雜湊的鹽）。**使用時檢查長度**：短於 32 字元或沒設，儲存與讀取 SSO 密鑰都會明確報錯（fail closed），不影響其他請求 | SSO 設定無法儲存或讀取 |
| `SECRET_KEY_ID` | var | 目前 `SECRET_KEY` 的代號（1–16 字元的字母、數字、`_`、`-`；預設 `k1`），寫進密文 `v2.<代號>.…`；見 §8 | — |
| `SECRET_KEY_PREVIOUS`、`SECRET_KEY_PREVIOUS_ID` | secret／var | 僅輪替期間：上一把金鑰與它的代號；見 §8 | — |
| `MAILJET_API_KEY`、`MAILJET_SECRET_KEY` | secret | Mailjet 金鑰 | 沒設時：`ENVIRONMENT=development` 只把信印在日誌；其他環境佇列處理會丟錯、訊息重試（退避至多 1 小時，共 5 次）後進 `uniauth-mail-dlq`，不會被當成已寄出。**使用者收不到驗證信與重設信**，補上密鑰後重試即可寄出 |
| `MAIL_FROM`、`MAIL_FROM_NAME` | var | `services@cycleuni.com`、`CycleUni`；`cycleuni.com` 要有 SPF／DKIM／DMARC 並在 Mailjet 驗證這個寄件者 | 信件被退回或進垃圾信 |
| `MAIL_SUPPORT` | var | 信件頁尾「有查詢？」顯示的支援信箱，設為 `support@cycleuni.com`（使用者 2026-12-12 決定：支援信箱按產品區分，帳號信件屬於 CycleUni；UniBooks 用 `support@unibooks.app`、UniCou 用 `support@unicou.app`，這兩個不是 var，見下）。空字串、只有空白、未設三者行為相同：整行省略，沒有殘留的「有查詢？」（`test/mail.test.ts`，三種語言）。**信箱本身要先存在並能收信**才上線（[12](12-launch-runbook.md) §7）。制裁沒有 `appealUrl` 時，託管頁顯示的 mailto 由登入所屬的產品決定（`web/src/lib/products.ts` 的 `SUPPORT_EMAILS`，是 `support@<各 About 網址的主機>` 的常數表，`web/test/restriction.test.ts` 會對照 `ABOUT_*` 檢查）；地址不放在任何 URL 的查詢字串 | 無（頁尾少一行） |
| `GOOGLE_CLIENT_IDS` | var | 見 §4，以逗號分隔 | 託管頁沒有 Google 按鈕 |
| `APPLE_SERVICES_ID`、`APPLE_CLIENT_IDS` | var | 見 §4 | 託管頁沒有 Apple 按鈕 |
| `ABOUT_CYCLEUNI`、`ABOUT_UNIBOOKS`、`ABOUT_UNICOU` | var | 各 About 站網址（結尾有 `/`；`ABOUT_CYCLEUNI` 也用在信件頁尾的條款連結，必須是 https）；同意畫面在框架內讀取條款（`?embed`）；CSP 的 `frame-src` 要列出這三個網域（`web/public/_headers`） | 條款對話框空白 |
| 頁面用的公開設定（建置期內嵌） | build | `web/` 建置時從 `api/wrangler.jsonc` 的 `vars` 讀 `TURNSTILE_SITE_KEY`、`GOOGLE_CLIENT_IDS`、`APPLE_CLIENT_IDS`、`APPLE_SERVICES_ID`、`ABOUT_*`，內嵌進頁面腳本，頁面載入不再呼叫 `GET /config`（只有同意步驟為了條款版本仍會呼叫）。改了這些 vars 要重新 `npm run build` 再 `wrangler deploy`；建置環境若以其他方式提供這些值，可用同名環境變數覆蓋（`scripts/public-config.mjs`）。讀不到時頁面退回 `/config`。 | 頁面用到舊的金鑰／連結 |
| `MAILJET_SANDBOX` | var | `1`＝Mailjet 只驗證請求、不實際寄出（`mail/queue.ts`；佇列照常視為已寄）。本機 `.dev.vars.example` 預設 `1`。production 不設（預發佈期間也一樣，信是真的寄，§9.4） | 設成 `1` 的環境收不到任何信 |

## 4. Google 與 Apple 的 client ID

**兩個地方各有一份清單，用途不同，兩邊都要設**：

| 位置 | 誰用 | 怎麼設 |
| --- | --- | --- |
| 環境變數 `GOOGLE_CLIENT_IDS`（逗號分隔） | UniAuth **自己的託管頁**與 `/account/api` 的 HTTP 路由 | `wrangler.jsonc` 的 `vars` |
| 環境變數 `CLIENT_GOOGLE_AUDIENCES`（`產品=id,id;產品=id`） | 產品經 **RPC** 呼叫 `signInWithIdToken` | `wrangler.jsonc` 的 `vars` |

`CLIENT_GOOGLE_AUDIENCES` 是 UniAuth 驗證 Google ID token 時的「允許名單」：token 裡的 `aud`（發給哪個 client ID）不在清單內就拒絕（`auth.errIdTokenInvalid`），清單是空的則回 `auth.errProviderNotConfigured`。目的是避免別人的網站或 App 拿到使用者的 Google token 後冒充登入。Apple 的 `CLIENT_APPLE_AUDIENCES` 同理（Web 用 Services ID，App 用 bundle ID）。

**Google Cloud 主控台要申請的 client ID**

| 用途 | 類型 | 放進 |
| --- | --- | --- |
| UniAuth 託管頁 | Web | `GOOGLE_CLIENT_IDS` |
| UniBooks 網站 | Web（可沿用現有 `168919003162-…`） | `unibooks` 的 `googleAudiences` |
| UniCou 網站與 App | 不需要：都到 CycleUni 的登入頁登入 | 不登記 |

- 一個產品的清單可以放多個 ID（上限 10 個）；不同產品也可以共用同一個 Web ID，不需要每個產品分開。
- 每個 Web ID 要在「已授權的 JavaScript 來源」加上實際使用它的網域（`cycleuni.com`、`unibooks.app`、`unicou.app`，本機測試再加 `http://localhost:8787`）。
- **同一個人會被認成同一個帳號，與用哪個 client ID 無關**：UniAuth 以 Google 的 `sub`（帳號識別碼，不隨 client ID 改變）為準，找不到才用已驗證的 Email 比對。
- 同一個 Google Cloud 專案只有一個同意畫面（應用程式名稱與隱私權連結）。要讓各產品顯示不同名稱得各開專案；跨專案時 `sub` 是否一致我沒有驗證過，建議先確認再決定。
- 同意畫面的隱私權聲明連結請指向 CycleUni 的 `https://cycleuni.com/about/privacy`（UniBooks、UniCou 各自的聲明另列）。

## 5. 容易漏掉的設定

### 5.1 產品登記

`clients` 表只有產品的 id、名稱與條款文件。其餘都是部署設定（`api/wrangler.jsonc` 的 `vars`，程式在 `lib/client-config.ts`），後台與管理 API 只能看；要改就走 PR 並部署。格式都是 `產品=項目,項目;產品=項目`，不合格式的項目會被忽略並記警告，測試會檢查提交的值：

- `CLIENT_REDIRECT_URIS`：登入後可以送回的網址，必須與請求完全相同。只收 https，或 App 自己的 scheme（`com.cycleuni.app:/sso`）；http 只限本機且正式環境不收。
- `CLIENT_GOOGLE_AUDIENCES`、`CLIENT_APPLE_AUDIENCES`：見 §4。
- UniBooks 還在用自己的帳號，所以這些設定裡目前只有 UniCou；切換前要先加上（runbook）。
- `CLIENTS_OFF`：停用的產品（逗號分隔的 id），預設空白。停用後無法登入該產品，它的 RPC 也全部被拒；緊急停用就是填上 id 再部署。
- **允許的來源**只由 `api/wrangler.jsonc` 的 `CLIENT_ORIGINS` 決定（`產品=來源,來源;產品=來源`），改了要走 PR 並部署。要列出產品**頁面的瀏覽器來源**（含 `https://`、不含路徑與結尾斜線）與 Android App 的來源（§10.2）；不合格式的項目會被忽略並記警告，測試會檢查提交的值。它同時決定兩件事：產品 RPC 的 passkey 方法接受哪些 `origin`，以及 `https://cycleuni.com/.well-known/webauthn` 公布哪些來源（只收啟用中產品的 https 來源，最多 5 個不同網域，CDN 快取最長 5 分鐘）。部署後用 `curl https://cycleuni.com/.well-known/webauthn` 確認。
- Passkey 跨來源（Related Origin Requests）的瀏覽器支援：Chrome／Edge 128+、Safari 18+；Firefox 不支援；1Password 等密碼管理器可能不支援 related origins。產品必須用 `PublicKeyCredential.getClientCapabilities()` 檢查 `relatedOrigins`，不支援時隱藏 passkey 或導向 `/account` 託管頁，並保留密碼／Google／Apple 的路徑（見 `02-rpc-api.md` §3.5）。
- 把 `isActive` 設為 `false` 會讓該產品的**所有 RPC 呼叫**立刻被拒（`common.errForbidden`）。

### 5.2 第一位管理員與員工角色

管理 API 與管理後台只給**有員工角色**的帳號（[07](07-admin-roles.md)），**正式環境所有員工都要用 passkey 登入**。第一位平台管理員沒有介面可以授予，用 SQL（救援方式不變，`users.is_platform_admin` 就是 `platform_admin` 角色）：

```bash
psql "$DATABASE_URL" -c "UPDATE users SET is_platform_admin = 1 WHERE email = 'you@example.com'"
```

先在 `/account` 註冊並新增 passkey 或連結 Google／Apple，再執行上面的指令；**正式環境 `ENVIRONMENT=production` 時，只用密碼登入的 session 一進 `/account/admin` 會看到「需要換一種方式登入」的畫面**（API 回 403 `auth.errSecondFactorRequired`），這時改用 passkey、Google 或 Apple 登入再回到 `/account/admin`。本機開發（`ENVIRONMENT=development`）不限登入方式。之後其他人的角色都在管理後台的「員工角色」頁（`POST /admin/staff`）授予與撤銷，並寫稽核；地區審核人員＝`student_id_reviewer`＋`scopeType:'region'`。既有的 UniBooks／UniCou 管理員用遷移工具對應成角色（03〈員工角色〉）；**遷移不會把任何人升成平台管理員**。最後一位平台管理員無法用 API 撤銷。

standing 版本的觸發器（`trg_standing_*`，Postgres 的 plpgsql 觸發函式）在 `0001_init.sql` 裡，跟表一起建立；檢查：`SELECT tgname FROM pg_trigger WHERE tgname LIKE 'trg_standing%'`。

**員工登入方式**：不需要補 SQL。只有密碼的員工角色會休眠，直到新增 passkey 或連結 Google／Apple（[07](07-admin-roles.md) §7.1）。

**變數與 cron：** `UA_STANDING`（`mirror` 預設／`legacy`：舊形狀事件、不送新事件型別，部署期間回退用）；每日 cron 也結算到期的 suspension（登入時本來就即時結算），並刪除結束滿 2 年的制裁列（帳號已刪除者：刪帳與結束較晚者之後 1 年）。

### 5.3 Turnstile 必須共用同一組

UniBooks 與 UniCou 在 `AUTH_BACKEND=uniauth` 時**不自己驗證** Turnstile，而是把網頁取得的 token 原樣交給 UniAuth，UniAuth 用**自己的** `TURNSTILE_SECRET` 驗證。token 是由某個 site key 簽發的，只有同一個 widget 的 secret 驗得過。

所以只能擇一：

- **共用一個 Turnstile widget**：在 Turnstile 後台為這個 widget 加入 `cycleuni.com`、`unibooks.app`、`unicou.app`，三邊的 site key 都用它，UniAuth 的 `TURNSTILE_SECRET` 設為它的 secret。（建議）
- 或維持各自的 widget，但 UniAuth 只認得其中一個 secret，其他產品的 token 會被判失敗——目前程式不支援多個 secret。

沒對上時的症狀：產品的登入、註冊、忘記密碼全部回 `auth.errTurnstileFailed`。

### 5.4 條款版本

首次部署時 `terms.cycleuni`、`terms.unibooks`、`terms.unicou` 都是 `2026-12-01`（migration 內的種子）。正式啟用條款時：

1. 確認各 About 站已部署，網址與 §3 的 `ABOUT_*` 一致。
2. 到 `/account/admin-terms` 為對應文件發布新版本；所有人下次登入都會被要求重新同意，產品會收到 `consent.changed`。

### 5.5 產品端

| 產品 | 設定 | 說明 |
| --- | --- | --- |
| UniBooks | `AUTH_BACKEND=uniauth`（`server/wrangler.jsonc` 的 vars） | 預設 `local`；切換前 UniBooks 照舊使用自己的登入 |
| UniCou | 同上 | 同上 |
| 兩者 | service binding：`AUTH`（UniBooks，entrypoint `UniBooksClient`）、`UNICOU_AUTH`（UniCou，entrypoint `UniCouClient`） | `entrypoint` 決定產品身分，不可互換 |
| 兩者 | queue consumer：`uniauth-events-unibooks`／`uniauth-events-unicou` | 事件消費端；用 `eventId` 去重（KV 保存 2 天） |

**員工角色（管理後台權限）**：切換後，產品的管理員／staff／地區範圍以 RPC `getStaffScopes`／`checkStaff` 取得（`unibooks.admin`／`unibooks.staff`；`unicou.admin`／`unicou.school_admin`），並訂閱 `staff.changed` 清快取（[07](07-admin-roles.md) §6）。切換前先用遷移工具把既有管理員匯成角色，否則切換後沒有人是管理員。產品自己的後台仍要自己要求 passkey／二次驗證（RPC 只收 `userId`）。

**切換後仍由產品自己處理**：passkey 登入、信箱變更、`/password/remove`。學校驗證（信箱、學生證、宣告的學校）改由 UniAuth 處理（RPC，見 `06-school-verification.md`），產品保留自己的信任政策。passkey 在 UniBooks 的 RP ID 是 `unibooks.app`，與 UniAuth 的 `cycleuni.com` 不同，所以不會搬進來（匯入工具會列出原本開啟 passkey 二次驗證的人，需通知他們重新新增）。

### 5.6 `/account/admin` 有兩份 CSP（刻意的）

員工後台（`/account/admin/*`）同時符合 web 的 `/account/*` 規則與 admin 自己的規則（`admin/public/_headers`，建置時由 `merge:admin` 附加到 `web/dist/_headers`），Cloudflare 會把兩份 `Content-Security-Policy` 都送出（以 `, ` 連接）。瀏覽器對每一份都會執行，所以這些頁面受**較嚴格的 admin 版本**限制（只連自己的來源、`frame-src 'none'`、沒有第三方 script／style），web 版開給 Google／Apple／Turnstile／Cloudflare Web Analytics 的許可在這裡等於沒有作用。其他頁面（`/account`、`/account/*`）只有一份。`npm run verify:assets` 會檢查：admin 路徑恰好兩份、其中一份的 `script-src`／`style-src`／`connect-src` 只有 `'self'`、`frame-src`／`frame-ancestors` 是 `'none'`、沒有 `unsafe-inline` 或 https 來源；其餘路徑恰好一份。要放寬 admin 就得改 admin 的規則並同步改這個檢查。

### 5.7 Cloudflare Web Analytics

Cloudflare 後台開啟自動加入後，會自己把分析程式放進網頁。`web/public/_headers` 的 `script-src` 只放行 `https://static.cloudflareinsights.com/beacon.min.js/` 這個路徑（`web/scripts/verify-dist.mjs` 會檢查），數據送往本站的 `/cdn-cgi/rum`。它送出頁面路徑、來源網址與載入速度，網址的 query 與 `#` 會先去掉，所以信件連結的 token 不會送出；不使用 Cookie。員工後台維持不放行。要停用就在 Cloudflare 後台關閉。

## 6. 本機驗證 RPC

兩個 Worker 一起跑，service binding 在本機會真的連起來：

```bash
cd UniAuth/api && cp .dev.vars.example .dev.vars
cd ../../UniBooks/server
../../UniAuth/api/node_modules/.bin/wrangler dev -c wrangler.jsonc -c ../../UniAuth/api/wrangler.jsonc \
  --port 8787 --var AUTH_BACKEND:uniauth MAILJET_API_KEY: MAILJET_SECRET_KEY:
```

- 要用 UniAuth 那邊較新的 wrangler：UniBooks 自己安裝的版本太舊，會因 compatibility date 啟動失敗。
- UniAuth 的資料庫是本機 Postgres（§2.1 第 4 點），不在 `.wrangler/state` 裡；先 `cd UniAuth/api && npm run migrate`（`DATABASE_URL` 指向 `uniauth_dev`），否則會出現 `relation "users" does not exist`。
- 把 `MAILJET_*` 清空，避免本機註冊時用 UniBooks `.dev.vars` 裡的真金鑰寄信；UniAuth 沒有金鑰時，信件內容會印在終端機。
- 這種啟動方式不服務 UniAuth 的託管頁（`/account/...`），信裡的連結點不開；託管頁請單獨跑 UniAuth（`wrangler dev`）。
- 無法在本機驗證的：Google 登入（需要真實 token，自動化測試用假憑證）。

## 7. 上線後觀察

- `audit_events` 的登入成功與失敗比例（`auth.login`、`auth.login_failed`）。
- 三個 DLQ（`uniauth-mail-dlq`、`uniauth-events-*-dlq`）有沒有訊息。
- `event_outbox` 有沒有累積（佇列長期拒收的徵兆）：`SELECT COUNT(*) FROM event_outbox`。
- 稽核紀錄保留 365 天、信件編號 7 天、未確認且未登入的註冊 14 天，由每日 cron 清理（與隱私權聲明一致）。
- 學校驗證資料的保留（每日 cron，[06](06-school-verification.md) §5；**隱私權聲明需同步寫明**）：學生證照片＝審核決定或取消當下刪除，審核中最久 30 天；已拒絕／取消的申請列 365 天後刪；已核准的申請列與驗證列保留到帳號刪除（刪帳號時連同學號、校園信箱一併刪除）。`SELECT COUNT(*) FROM student_id_requests WHERE image_key IS NOT NULL AND status != 'pending'` 應該長期為 0（不為 0＝R2 刪除失敗，等待重試）；`wrangler r2 object` 清單與 `student_id_requests.image_key` 的差集即為孤兒（cron 會掃除）。
- 學生證審核佇列：`SELECT COUNT(*) FROM student_id_requests WHERE status = 'pending'`（管理 API 的 `pendingCount` 也有）；沒有審核畫面前請由平台管理員直接呼叫管理 API。

## 8. 輪替 `SECRET_KEY`

密文格式是 `v2.<金鑰代號>.<iv>.<密文>`（代號同時是 AES-GCM 的附加驗證資料）；舊的 `v1.<iv>.<密文>`（沒有代號）仍可解開：先用目前金鑰，再用上一把。

1. 產生新金鑰（至少 32 字元的隨機字串）。
2. 把舊金鑰搬去 `SECRET_KEY_PREVIOUS`、舊代號搬去 `SECRET_KEY_PREVIOUS_ID`：`wrangler secret put SECRET_KEY_PREVIOUS`（貼上舊值）；在 `api/wrangler.jsonc` 的 `vars` 加 `"SECRET_KEY_PREVIOUS_ID": "k1"`。
3. 設新金鑰：`wrangler secret put SECRET_KEY`；把 `SECRET_KEY_ID` 改成新代號（例如 `k2`，必須和上一把不同）。部署。從這一刻起新寫入的密文用新金鑰，舊密文仍可讀。
4. 每日 cron（`resealSchoolSecrets`）會把所有不是目前代號的 `school_sso.client_secret_sealed` 解開再封一次（比對舊值才寫入，管理員同時編輯時以編輯為準；解不開的單筆只記 `[seal]` 錯誤，不擋其他筆）。想立刻做，可手動觸發 daily cron。
5. 確認 `SELECT COUNT(*) FROM school_sso WHERE client_secret_sealed IS NOT NULL AND client_secret_sealed NOT LIKE 'v2.<新代號>.%'` 為 0 之後，才刪除 `SECRET_KEY_PREVIOUS`（`wrangler secret delete SECRET_KEY_PREVIOUS`）與 `SECRET_KEY_PREVIOUS_ID`。
6. 注意：稽核紀錄的 IP 雜湊以 `SECRET_KEY` 為鹽（含日期），輪替後同一個 IP 的雜湊會變，無法與輪替前的紀錄比對；這是預期的。若金鑰遺失而沒有上一把，既有的 SSO client secret 無法復原，需由管理員重新輸入。

## 9. 預發佈（尚未公開）：直接在 production 驗證

> **更新（2026-12-27）：** UniCou 與 UniAuth 共用一套 staging 已部署，只有 Cloudflare Access 名單上的人能進入（名單在 `CycleUni/Cloudflare-Infra` 的 `staging_access.tf`）。所有分支共用、不隨分支增加（Worker `uniauth-staging`，`staging.cycleuni.com`）；做法見 UniCou 的 `docs/staging.md`。以下是在那之前的決定，production 的 `wrangler.jsonc` 仍然沒有 `env` 區塊。
>
> **決定（使用者）：沒有 staging 環境。** 產品公開之前，部署與驗證都直接在 production 的網址與資源上進行，用測試帳號。三個 `wrangler.jsonc` 都**沒有** `env` 區塊（UniCou 的 launch 測試檢查這一點），`wrangler deploy` 不需要 `--env`。
>
> 狀態：三個專案的 `wrangler deploy --dry-run` 都實測通過（2026-12-12，§9.6）。**其餘每一個遠端指令（建資源、設密鑰、部署、migration、export／import）都沒有實跑過**，§9.6 以「已驗證／未驗證」標明。
>
> **決定（使用者 2026-12-12，M5）：真人要保護。** UniBooks（`unibooks.app`）已經有真人使用者（UniCou 見下），所以**不能**為了預發佈驗證把產品的 `AUTH_BACKEND` 設成 `uniauth`。產品對真人維持原本的本地登入（`AUTH_BACKEND=local`、`UA_STANDING=legacy`），直到他們的資料用遷移工具匯入 UniAuth 並驗證完成，才切換（§9.2a）。預發佈驗證只用測試帳號，並且**只在 UniAuth 本身**（託管頁、後台、郵件、passkey）與本機的雙 Worker 環境做，不動產品的旗標。細節由 Claude 擬定，使用者決定了原則。UniCou：`docs/03` 的假設是「UniCou 沒有資料，不遷移」，**沒有** UniCou 使用者匯入工具（只有員工角色）。要在切換前確認 UniCou production 的 `SELECT COUNT(*) FROM users` 是不是只有員工與測試資料；若有真人使用者，UniCou 留在 `local`，直到有使用者遷移工具並驗證（**未實作**）。

### 9.1 網址與資源

| 角色 | 網址 | 資源 |
| --- | --- | --- |
| UniAuth | `https://cycleuni.com/account`（`RP_ID=cycleuni.com`） | `uniauth` Worker、Neon 資料庫 `uniauth`（經 Hyperdrive）、R2 `uniauth-student-ids`、三個 queue 與各自的 DLQ（§2） |
| UniBooks | `https://unibooks.app` | `server/wrangler.jsonc` 原有的資源，原有的 `AUTH` service binding（指向 `uniauth`） |
| UniCou | `https://unicou.app`（網站與 API 同一個 origin；UniCou `api/wrangler.jsonc` 的 `SITE_ORIGIN` 與 `routes` 的 Custom Domain） | `api/wrangler.jsonc` 原有的資源，原有的 `UNICOU_AUTH` service binding |

這些資源**是真的**：資料庫、R2、密鑰、佇列、Analytics 都是將來公開後要繼續用的那一份，沒有「測完整個丟掉」的副本。這是下面兩張表的出發點。

### 9.2 尚未公開才成立的自由，與仍然要保護的東西

**UniAuth 本身目前沒有真人（真實資料要等匯入），下列事可以直接在 UniAuth 的 production 資源上做（只限用測試帳號；一旦匯入真實使用者，破壞性項目即不再允許，見 [12](12-launch-runbook.md) §8）。這些事都不涉及產品的旗標：**

| 可以做 | 條件 |
| --- | --- |
| 用測試帳號走註冊、登入、改密碼、passkey、合併、制裁、學生證審核、刪帳 | 只用 §9.3 的測試帳號；信箱必須是你自己控制的 |
| 破壞性演練：暫時移除 `MAILJET_API_KEY` 看郵件重試與 DLQ、讓某個 events queue 沒有 consumer 看 `event_outbox`、`SECRET_KEY` 輪替演練、`wrangler rollback`、一次性 passkey SQL 的實跑 | 做完立即恢復（補回密鑰、恢復 consumer、刪除 `SECRET_KEY_PREVIOUS`），並記進切換紀錄；先做 §9.4 的備份 |
| 改 UniAuth 自己的 `UA_STANDING`、`ENVIRONMENT` 相關行為並重新部署，反覆切換 | UniAuth 的回滾旗標每次都實際試一遍。**不包含產品的 `AUTH_BACKEND`／`UA_STANDING`**：那是真人在用的 Worker（§9.2a） |
| 在 UniAuth 後台建立與改動制裁、員工角色 | 公開前要清理（§9.7） |
| 對 production 打壓測（k6 等） | 只在關卡之前；會消耗真的 rate-limit 與用量，先看帳單與配額；**未驗證** |

**即使還沒公開，這些仍是真的，必須照常保護：**

| 一定要做 | 做法 | 為什麼 |
| --- | --- | --- |
| **每次對 Neon 套 migration 之前**：先開一個 Neon branch 當還原點（**只在庫裡有真人資料之後才需要**；產品尚未上線、沒有真人資料時略過，使用者 2026-12-12） | Neon 主控台或 `neonctl branches create --name before-<UTC 時間>`；另可 `pg_dump "$DATABASE_URL" > backup-<UTC 時間>.sql`（含個資，存在受控位置）。免費方案的時間點還原只有短時間，**以 Neon 現行方案為準**。**未驗證**，第一次先照 runbook §1 試 | migration 沒有反向；這是將來的正式資料庫 |
| **UniBooks 真實資料匯入的演練在 Neon branch（副本）上做，不在 live 資料庫上** | 見下方「副本演練」 | 匯入會寫入大量真實個資，並做合併與匿名化，寫錯的回復成本很高；live 資料庫只做最後一次正式匯入 |
| 密鑰只用 `wrangler secret put` 互動貼入，不進 repo、不進指令列參數、不貼進聊天 | 同 §3 | production 密鑰就是將來的密鑰 |
| 學生證 R2 bucket 維持私有 | §2：不綁網域、不開 r2.dev | 即使只有測試照片，bucket 設定公開之後不會自己變回私有 |
| 測試用的信件是**真的會寄出去** | 測試帳號的信箱必須是你自己的；不要拿別人的地址「試試看」 | production 不設 `MAILJET_SANDBOX`（§9.4） |
| `RP_ID=cycleuni.com` 一旦有真人註冊 passkey 就不能改 | 預發佈期間測試帳號的 passkey 可以丟棄；**公開之後不行**，所以 `RP_ID` 在關卡前就要定案且不再改 | 改了所有 passkey 失效 |

**副本演練（UniBooks 資料匯入與 migration 演練）：** 從 production 的 Neon 資料庫開一個 branch（寫入時才複製，不影響 production），所有演練只在 branch 上跑。branch 沒有綁任何 Worker 或 Hyperdrive，所以不會寄信、不會發事件，只有用它的連線字串的 `psql` 碰得到。

```
# 全部 未驗證（第一次逐步確認輸出）
neonctl branches create --name rehearsal                       # 或在 Neon 主控台建立
export COPY_URL='<rehearsal branch 的直連字串>'                 # 一定是 branch 的，不是 production 的
DATABASE_URL="$COPY_URL" npm run migrate                       # 若要演練新 migration
psql "$COPY_URL" -1 -f import.sql                              # UniBooks 匯入（runbook §4）
# 讀取 UniBooks 來源資料只用 SELECT：wrangler d1 execute <unibooks-db> --remote --json --command "SELECT * FROM users" > users.json
# 演練完：
neonctl branches delete rehearsal
rm users.json import.sql      # 含個資，不進 git，用完就刪
```

注意：branch 與匯出檔含**真實個資**（若 production 此時只有測試資料就只有測試資料；第一次匯入真實 UniBooks 使用者時才有）；用完刪除。

### 9.2a 產品的旗標與真人：安全的驗證與切換方式

**事實（讀程式，不是推測）：** `AUTH_BACKEND` 是每個產品 Worker 的**全域變數**，每個請求都讀 `env.AUTH_BACKEND === 'uniauth'`（UniBooks `server/src/services/accounts/standingMode.ts` 的 `uniauthEnabled`；`routes/accounts.ts` 的 `/login`、`/register` 等都依它分支。UniCou `api/src/services/accounts/` 與 `middleware/auth.ts` 同理）。**沒有**依使用者、依請求或「只對測試帳號」的開關（沒有實作）。設成 `uniauth` 的當下：

- **每一個人**的密碼登入、註冊、忘記密碼、改密碼都改走 UniAuth。還沒在 UniAuth 的真人**登不進去**；新註冊只進 UniAuth。
- 所以「預發佈先把旗標開給大家，再用測試帳號驗證」對有真人的產品**不成立**。

**所以這樣做（最低風險）：**

1. **真人留在 `local`**，旗標不動，直到下面第 4 步。
2. **UniAuth 本身的驗證**（用 §9.3 的測試帳號，不需要產品旗標）：託管頁註冊／登入／passkey／Turnstile／真郵件／後台、員工 passkey 規則、`/.well-known/webauthn`。這覆蓋 [12](12-launch-runbook.md) §3.3、§3.4 與 §3.1 的大部分。
3. **產品 ↔ UniAuth 的接線驗證**不碰 production：用 §6 的本機雙 Worker（`--var AUTH_BACKEND:uniauth`，本機 Postgres，`MAILJET_*` 清空）加各產品自己的自動化測試；匯入先在本機與 Neon 副本 branch 演練（`docs/03`、[12](12-launch-runbook.md) §4），用匿名化或副本資料。產品側 RPC 的 production 冒煙（[12](12-launch-runbook.md) §3.2）**移到第 4 步的切換窗口**。
4. **切換是一次有條件的全體切換，不是測試**：只有在 (a) 真實資料已匯入 production UniAuth 且 §4 對帳通過、(b) 第 2、3 步通過、(c) 切換前不久用最新匯出重做增量匯入（`docs/03`；UniBooks 的「維護模式」**程式裡沒有實作**，要嘗試凍結寫入只能用公告與選低流量時段，或接受短窗口的差異）之後，才切一個產品（UniBooks 為主）。切完**立刻**用你自己的真實帳號與一個測試帳號走登入、登出、忘記密碼，並看 `audit_events` 的 `auth.login`／`auth.login_failed`、產品 5xx。
5. **明確的回滾**（窗口長度見 [08](08-account-boundary.md) B7：切換日起 30 天；產品尚未上線、沒有真人時窗口為 0 天，這一步與下面的代價都不適用）：任何一項異常，把該產品的 `AUTH_BACKEND` 改回 `local`（`UA_STANDING` 維持 `legacy`）並重新部署；本地的 `users`、密碼雜湊、`users.role`、`staff_managed_regions` 原樣保留。**代價：** 切換後到回滾之間，在 UniAuth 發生的註冊與改密碼不會回到產品本地（[12](12-launch-runbook.md) §1 表）；回滾後從 UniAuth 的 `audit_events`（`auth.register`、密碼變更類）列出這些人，通知他們用「忘記密碼」重設，或手動補進本地。窗口越短、流量越低，這一步越小。
6. UniCou 另受上面「UniCou」那句限制：沒有使用者匯入工具，有真人就不切。

**可選、未實作的替代：** 在產品程式加「測試帳號允許清單」，讓清單內的人走 UniAuth、其他人走本地。這要改產品兩種登入路徑並存的程式（UniBooks／UniCou 的 repo，本專案不改），而且每個請求都要分辨走哪條，風險比「資料先匯入、窗口切換、可回滾」高，**不建議**。另一種是為產品另外部署一個指向資料庫副本的預覽 Worker；這在三個 `wrangler.jsonc` 都沒有 `env` 區塊、使用者決定不設 staging 的前提下是新的基礎設施，且 `workers.dev` 位址不可登記進 `allowedOrigins`（§9.5），所以也不採用。

### 9.3 測試帳號的標記與清理（M6，使用者 2026-12-12 決定，細節由 Claude 擬定）

**原則：** 有真人之後，**不能**用時間或「看起來像測試」去刪資料。測試帳號由**明確標記**辨認，清理只刪**屬於這些帳號（以使用者 id）**的列，包括它們的審計列；其他人的審計紀錄一列都不動。

**標記（不需要任何程式碼或 migration）：**

- **電子郵件：不做任何標記（使用者 2026-12-12 決定：測試帳號只靠 id 清單辨認，不用保留網域／子網域，也不用信箱樣式）**。測試帳號用任何你收得到信的信箱註冊（例如你自己信箱的別名），**信箱本身不是刪除依據**，也沒有要在 DNS／Email Routing 額外設定的東西。UniAuth 的 `users.email` 只存小寫，且唯一。
- **社群登入的測試帳號**：信箱是你自己的真實信箱，與其他測試帳號一樣只靠 id 清單。每建一個測試帳號（任何方式），**立刻**把 `users.id` 抄進切換紀錄的「測試帳號 id 清單」。
- **測試帳號 id 清單是唯一的刪除依據（決定 M6，2026-12-12，使用者決定）**：清單只由「建立當下手動登記」而來，不由信箱樣式、網域、顯示名稱、建立時間查出來。刪除用**字面的 id 清單**，不在刪除當下重新用任何樣式查。**漏登記的帳號就不會被清**（會留到你手動發現），這是刻意的取捨：寧可留一個測試帳號，也不誤刪真人。
- **顯示名稱**：以 `[TEST]` 開頭（只是方便人眼辨認，**不作為刪除依據**）。
- **員工角色**：只授予測試帳號，或授予你**本人真實帳號**（不帶標記，不被清掉）。測試員工帳號的角色隨帳號一起刪。
- **測試用的 client 設定**：為了測試加的 `redirectUris`（`localhost`、`127.0.0.1`、`workers.dev` 等）記進切換紀錄，切換前移除（§9.7）。
- **R2 物件**：測試用的學生證照片只能由測試帳號上傳；清理時以 `student_id_requests.image_key` 與 id 清單列出。
- **產品端**：產品庫裡測試帳號以 UniAuth 的使用者 id 出現（需要產品旗標為 `uniauth` 才會有；真人未切換前通常沒有）；清理時用同一份 id 清單到產品端依 id 刪。
- **紀錄**：切換紀錄開「測試資料清單」：序號範圍、**測試帳號 id 清單**、建立過的 client 變更、上傳過照片的帳號、做過的破壞性演練與是否已恢復。

**需要程式碼的地方（都沒有實作，也都不是必要）：** (a) `users` 加 `is_test` 欄位（要 migration 與註冊路徑；id 清單已足夠，不採用）；(b) 註冊時依信箱樣式擋或標記（不做：會重新引入「樣式」這個依據）。

### 9.4 production 的設定（預發佈期間與公開後相同）

| 項目 | 值 | 說明 |
| --- | --- | --- |
| `ENVIRONMENT` | `production` | 員工登入規則照 production 強制（[07](07-admin-roles.md) §7.1）：只有密碼的員工休眠、`/account/admin` 不接受只用密碼的 session、不能移除最後一種密碼以外的登入方式。實作在 `api/src/lib/environment.ts` 的 `staffSignInEnforced()`（只有 `production` 為真；`development`、`test` 為假），所有檢查都經過它；測試：`api/test/staff-passkey.test.ts`。**本機與測試無法驗證這些規則的真實行為，預發佈驗證因為跑在 production 上，所以驗得到** |
| `RP_ID` / `SITE_ORIGIN` | `cycleuni.com` / `https://cycleuni.com` | 預發佈期間第一次在 production 註冊 passkey 就是 `RP_ID=cycleuni.com` 的首次實測 |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` | **真的 widget** 的金鑰（§5.3） | 三邊（UniAuth、UniBooks、UniCou）共用同一組；`npm run build:production` 在 site key 是 `TODO` 或空時會失敗。**不使用** Cloudflare 的測試金鑰 |
| `MAILJET_SANDBOX` | **不設** | 信件是真的。預發佈期間一樣：只對你自己控制的信箱註冊與重設密碼 |
| `GOOGLE_CLIENT_IDS`、`APPLE_*` | 真的 client ID（§4） | 用真的 Google／Apple 帳號驗證；這些是你自己的測試帳號，同樣在清理清單上 |
| `MAIL_SUPPORT` | `support@cycleuni.com`（測試設定 `api/vitest.config.ts` 與 `wrangler.jsonc` 一致；信箱要先能收信） | |
| `UA_STANDING` | UniAuth `mirror`；兩個產品**維持 `legacy`**，直到 runbook §5 步驟 6–8 通過才一次一個產品切 `mirror`（切換前不改）。UniAuth 自己的值依 runbook | |
| `AUTH_BACKEND` | 兩個產品**維持 `local`**（真人在用），直到真實資料匯入 UniAuth、對帳通過，才依 §9.2a 切換，並保留改回 `local` 的回滾 | 全域旗標，切了就是所有人 |

### 9.5 現在驗得到的，與仍然驗不到的

**因為用的是真的網址與真的金鑰，下列都可以在預發佈期間用測試帳號驗證**（各項步驟在 runbook §3）：

- `RP_ID=cycleuni.com` 的 passkey 註冊與登入、production 的 `/.well-known/webauthn` 內容、從 `unibooks.app` 的 related origin 登入（ROR）。
- **真的 Turnstile widget**，以及「三邊共用同一個 widget」（§5.3）：在託管頁與產品網域各做一次。
- **真的 Google／Apple 登入**（Apple 的 Services ID、Return URL 與網域驗證仍要事先在 Apple 後台設好，**未驗證**）。
- **真的郵件**：連結是 `https://cycleuni.com/...`，`spf=pass`、`dkim=pass`、`dmarc=pass`，寄到 Gmail、Outlook、校園信箱。
- 員工 passkey 規則、`/account/admin` 的兩份 CSP、託管頁、service binding、佇列與 cron，全在真的環境上。

**仍然驗不到（要在公開後觀察，或不能靠測試帳號證明）：**

- **真實流量下的效能**與 `getStanding` 呼叫量（09、11 §12 的節省數字是估算）。
- **產品端走 UniAuth 的 production 行為**：旗標不能只對測試帳號開（§9.2a），所以這一塊的 production 冒煙只能在切換窗口做，並以回滾兜底。
- **真實 UniBooks 資料的匯入結果**：演練在 Neon 副本 branch 上（§9.2），正式匯入只有一次，沒有第二次預演機會；差異靠 runbook §4 的筆數對帳抓。
- **`legacy` 模式的 mismatch 觀察**需要真實請求量（`UA_STANDING_SAMPLE` 約 1% 取樣），測試帳號的流量不足以代表。
- **不同瀏覽器與裝置的長尾**（Safari 18+、Chrome 128+、Firefox、實體金鑰能測；密碼管理器長尾測不完）。
- **`wrangler rollback`** 與 **Time Travel 還原**：預發佈期間可以演練（§9.2），但對「有真人資料」的庫的還原行為仍是未驗證。
- **UniCou 的 `workers.dev` 位址**：不要寫進 `CLIENT_ORIGINS`（`workers.dev` 在 related origins 的標籤計算上的行為**未驗證**，且同帳號的 `*.workers.dev` 是同 site，見 UniCou SDD R-20）；正式來源是 `https://unicou.app`。UniCou 的員工登入走託管頁重新導向，不靠 ROR。
- UniCou 的 Flutter Web 建置只讀 production 的 `vars`（`app/tool/defines.dart`），沒有其他環境可建；UniBooks 的前端建置 `client/scripts/set-env.js` 只有 production 一種設定。

### 9.6 指令

**已驗證**（2026-12-12 實際跑過，輸出沒有錯誤）：

```
cd api && npx wrangler deploy --dry-run                    # UniAuth：列出 production 的全部 binding 與 vars，無 env 區塊
cd UniBooks/server && npx wrangler deploy --dry-run
cd UniCou/api && npx wrangler deploy --dry-run
```

三個專案的 `wrangler.jsonc` 沒有 `env` 區塊，輸出裡只有 production 的 binding。

**未驗證**（標準 wrangler 指令，沒有實跑；第一次執行請逐步確認輸出）：

```
# 1. 先建 DLQ（每個帳號一次；§2）
wrangler queues create uniauth-mail-dlq
wrangler queues create uniauth-events-unibooks-dlq
wrangler queues create uniauth-events-unicou-dlq
wrangler queues create unicou-push-dlq
wrangler queues create unicou-export-dlq
# （主佇列隨首次部署建立；若部署時抱怨找不到，再 wrangler queues create <名稱>）
# 2. R2（學生證 bucket 必須私有，runbook §2）
wrangler r2 bucket create uniauth-student-ids
# 3. UniAuth（repo 根先 build:production，再）
cd api && DATABASE_URL='<Neon 直連字串>' npm run deploy   # = npm run migrate && wrangler deploy（Neon 與 Hyperdrive 要先照 §2.1 建好）
# 4. 密鑰（逐個貼入；不要用參數帶值）
wrangler secret put SECRET_KEY
wrangler secret put TURNSTILE_SECRET
wrangler secret put MAILJET_API_KEY
wrangler secret put MAILJET_SECRET_KEY
# 5. 產品（UniAuth 要先存在）：各自的 deploy（各產品文件），以及它們各自需要的密鑰
```

Migration 直接連 Neon（`DATABASE_URL`），不經 Hyperdrive；KV／R2 不寫 id，由 wrangler 首次部署時依名稱建立，Hyperdrive 的 id 要自己填（§2.1）。登記 production 的產品 client：照 §5.1 與 runbook §2，`redirectUris` 用 production 網址，測試用的額外項目（localhost 等）要記進清單並在公開前移除。

### 9.7 測試資料清理（reset）：只刪測試帳號 id 的資料，不以時間刪

**時機：** 測試完成後、隨時（可在匯入真實使用者**之前或之後**，因為只靠 id，不會碰到真人）。**備份與副本演練只在「庫裡已有真人資料」時才需要**（使用者 2026-12-12：產品尚未上線、資料庫沒有真人資料，此時直接清即可，不是上線阻擋項）；有真人資料之後，先做 §9.2 的 Neon branch 還原點，並先在 §9.2 的副本 branch 上整套跑過（下面的 SQL 與刪除順序都**未驗證**：外鍵是強制的，順序錯會失敗；standing 觸發器在刪除時會動 `standing_version`，通常無害）。**不使用「關卡時間」、不刪「早於某時間」的列**：真人匯入之後，那會刪掉真人的稽核紀錄（舊方案的錯誤，M6）。

**第 1 步：取得測試帳號 id 清單（切換紀錄裡手動登記的那份），人工逐筆看過，存成 `test-ids.txt`（一行一個 id）。清單不從信箱樣式或時間產生。**

```
SELECT id, email, display_name, is_platform_admin FROM users WHERE id IN <T>;   -- 只用來人工核對清單裡每個 id 是否確為測試帳號（<T> 是切換紀錄裡手動登記的 id 清單）
```

護欄（三項都要過，否則停止）：(1) 清單**不含**任何 `is_platform_admin = 1` 的列、也不含你本人的真實帳號；(2) 清單與切換紀錄的「測試帳號 id 清單」一致；(3) 清單與真人匯入檔沒有交集：`grep -F -f test-ids.txt import.sql` 必須沒有輸出（`import.sql` 帶有被匯入的 id；匯入檔另外存在受控位置，用完刪除）。把清單轉成 SQL 的字面清單，下面以 `<T>`（例如 `('id1','id2',…)`）代表。

**第 2 步：先列出要刪的 R2 物件，再刪資料庫的列。**

```
SELECT image_key FROM student_id_requests WHERE image_key IS NOT NULL AND user_id IN <T>;
-- 逐個：wrangler r2 object delete uniauth-student-ids/<key> --remote   （未驗證；也可到 Dashboard 刪）
-- 檢查：有沒有「一方是測試、另一方是真人」的合併：
SELECT * FROM merge_requests WHERE (from_user_id IN <T> AND to_user_id NOT IN <T>) OR (to_user_id IN <T> AND from_user_id NOT IN <T>);   -- 預期 0 列，否則人工處理，不要刪
```

**第 3 步：依序刪（子表在前，`users` 最後；全部用字面清單 `<T>`）：**

`account_sanctions`、`user_consents`、`user_products`、`user_identities`、`passkeys`、`auth_sessions`、`one_time_tokens`、`user_schools`、`school_verifications`、`student_id_requests`、`staff_roles`（皆 `DELETE FROM <表> WHERE user_id IN <T>`）；`merge_requests`（`from_user_id IN <T> OR to_user_id IN <T>`）；**審計列**：

```
DELETE FROM audit_events WHERE actor_id IN <T> OR target_id IN <T>;
```

最後 `DELETE FROM users WHERE id IN <T>`。審計列的規則：**只刪行動者或對象是測試帳號的列**；真人的列、系統列、匿名的失敗登入（`actor_id IS NULL`）一律保留，即使是在測試期間產生的（它們不屬於任何測試帳號，無法安全辨認，且 365 天後會被 `cleanup` 自動清掉）。若是你（真實管理員）對測試帳號做的設定動作，`target_id` 是測試帳號，所以會被刪；你對真人做的不會。`detail_json` 內提到測試帳號 id 的其他列是殘留，可接受。

其他不屬於特定使用者、但帶著預發佈痕跡的資料：

| 資料 | 動作 |
| --- | --- |
| `mail_sent`（只有信件編號，7 天內自行清除） | **不刪**，等它自己清除（真人匯入後信件仍在去重） |
| `event_outbox` | 不要整表刪。先確認 `SELECT COUNT(*) FROM event_outbox` 在 cron 之後為 0；不為 0 就等它排空（匯入真人之後裡面可能是真的事件）；三個 DLQ 深度為 0（DLQ 若只有測試訊息再清空） |
| `CLIENT_REDIRECT_URIS` | 只保留 production 的正式項目（沒有 localhost、127.0.0.1、`workers.dev` 測試項目、測試用的 https 網址） |
| KV（`UNIAUTH_KV`）與 Durable Object `CodeStore` | 都是短效資料（計數、單次授權碼與挑戰），自行過期，不用清 |
| 你的測試裝置上的 passkey | 資料庫刪了之後，手機、瀏覽器、安全金鑰上的這些 passkey 變成無效，手動移除，免得公開後登入畫面出現無用選項 |
| 產品端（UniBooks、UniCou） | 以第 1 步的 id 清單，刪測試使用者與其相關資料（刊登、訊息、檔案、R2 物件）、測試用的 `ua_standing` 鏡像列、產品佇列的殘留訊息。**依各產品文件逐表確認，未驗證；產品庫沒有「測試」標記，只有 id**。產品旗標在真人切換前沒有開過，通常沒有這些列 |

**第 4 步：驗證。** `SELECT COUNT(*) FROM users WHERE id IN <T>` 與 `SELECT COUNT(*) FROM audit_events WHERE actor_id IN <T> OR target_id IN <T>` 為 0；`users`、`staff_roles`、`user_products` 的筆數等於「匯入的真人數＋你自己的管理員」（對照匯入報告）；`audit_events` 的總筆數只減少你預期的測試列數（刪除前後各記一次 `COUNT(*)`，差值＝第 3 步 `DELETE` 回報的列數）；沒有孤兒：`SELECT COUNT(*) FROM passkeys WHERE user_id NOT IN (SELECT id FROM users)` 等同類查詢為 0；完成後再開一個 Neon branch 當紀錄點。

**需要的程式碼：** 沒有（純 SQL 與紀錄）。若想少一點手工，可寫一支腳本把 `test-ids.txt` 轉成上面的 SQL，**未實作**，也不是必要。

### 9.8 公開關卡

預發佈的自由到哪裡結束、由什麼條件決定，定義在 [12](12-launch-runbook.md) §8「公開上線關卡」。一句話：關卡之後 production 有真人資料，不再有破壞性演練、不再新增測試帳號；已存在的測試帳號只用 §9.7 的 id 清單清理，從不用時間或猜測去刪。

## 10. `cycleuni.com/.well-known` 的歸屬（共用網域）

`cycleuni.com` 根網域不是 UniAuth 獨佔：之後會有另一個專案（官方網站）擁有網域其餘部分。所以 UniAuth 的 Worker **不宣告 `/.well-known/*` 萬用字元**，只用明確路由（`api/wrangler.jsonc` 的 `routes`，`scripts/verify-assets.mjs` 會檢查「恰好這五條、沒有萬用字元」）。Cloudflare 的路由比對是最長（最具體）pattern 優先，所以這五條明確路由永遠勝過官方網站那邊可能宣告的 `cycleuni.com/*`；反過來，官方網站**不得**宣告 `/.well-known/*` 或下表之外的 UniAuth 路徑覆蓋，也不得自己提供這五個檔案。

| 路徑 | 類型 | 內容與來源 | 負責 |
| --- | --- | --- | --- |
| `/.well-known/webauthn` | 動態（Worker，`run_worker_first`） | Related Origin Requests；來自啟用中產品的 `CLIENT_ORIGINS`（`services/wellknown.ts`），CDN 快取 5 分鐘 | UniAuth |
| `/.well-known/web-identity` | 動態（Worker，`run_worker_first`） | FedCM：指向 UniAuth 的設定檔（[02](02-rpc-api.md) §4.5） | UniAuth |
| `/.well-known/assetlinks.json` | 靜態（Static Assets，**不**經 Worker） | Chrome「seamless credential sharing」：`web/site-affiliations.json` 的 `sites` 於建置時由 `web/scripts/well-known.mjs` 寫成 `dist/.well-known/assetlinks.json`；`Content-Type: application/json`、`Cache-Control: public, max-age=3600`（`web/public/_headers`） | UniAuth |
| `/.well-known/apple-app-site-association` | 靜態（Static Assets） | iOS App 可使用 `cycleuni.com` 的通行密鑰與密碼（`webcredentials`）：`web/site-affiliations.json` 的 `iosApps`，同一支腳本產生；標頭同上。Apple 由自己的 CDN 取檔，更新最慢約一天才到裝置 | UniAuth |
| `/.well-known/change-password` | 靜態重新導向（`web/public/_redirects`） | `302` → `/account`（帳號設定頁，內含密碼區）。只轉址、沒有表單 | UniAuth |

其他 well-known 檔案（`acme-challenge`、`pki-validation`、`security.txt` 等）屬於誰就由誰提供，由那一方加**自己的明確路由**，不得改成萬用字元；規則是「明確路由勝過萬用字元」。**注意：** `assetlinks.json` 與 `apple-app-site-association` 也是 App Links／Universal Links 用的檔案；日後官網要用，必須併進 UniAuth 的這兩個檔案（改 `site-affiliations.json` 與 `well-known.mjs`），不能由官方網站另提供一份。

### 10.1 兩邊都要宣告

Credential sharing 要雙向：`cycleuni.com` 列出產品網域，**每個產品網域也要在自己的 `/.well-known/assetlinks.json` 列出 `cycleuni.com`**（本 repo 不改其他專案，以下是它們該提供的內容）。

- **unibooks.app**（UniBooks 專案提供，`/.well-known/assetlinks.json`，`Content-Type: application/json`）：

```json
[
  {
    "relation": ["delegate_permission/common.get_login_creds"],
    "target": { "namespace": "web", "site": "https://cycleuni.com" }
  }
]
```

- **unicou.app**（UniCou 專案提供，`/.well-known/assetlinks.json`，`Content-Type: application/json`；內容與上面完全相同）：

```json
[
  {
    "relation": ["delegate_permission/common.get_login_creds"],
    "target": { "namespace": "web", "site": "https://cycleuni.com" }
  }
]
```

  `https://unicou.app` 已列在 `web/site-affiliations.json`；它同時必須在 `CLIENT_ORIGINS` 的 `unicou`，否則 `/.well-known/webauthn` 不會列出。
- 這份清單與 `CLIENT_ORIGINS` 是兩個檔案；`web/test/well-known.test.ts` 檢查 `CLIENT_ORIGINS` 的網站都在清單內、Android 憑證兩邊完全相同。新增產品網域時兩處都要改。

### 10.2 產品的手機 App（通行密鑰）

App 以 `cycleuni.com` 為 RP ID 執行 WebAuthn，作業系統要在網域上看到這個 App 才允許。

- **iOS**：`iosApps` 填 `<Team ID>.<bundle id>`（UniCou：已填）；App 端要有 `webcredentials:cycleuni.com`，Apple Developer 的 App ID 要開 Associated Domains。`clientDataJSON.origin` 是 `https://cycleuni.com`，不必登記來源。
- **Android**：需要簽章憑證的 SHA-256 指紋（Play Console → 應用程式完整性 → 應用程式簽署金鑰；自行安裝的版本用的是另一把金鑰，指紋不同）。兩處都要填：
  1. `web/site-affiliations.json` 的 `androidApps[].sha256`，格式照 Play Console（`AB:CD:…`）。空的就不會列入檔案，Android 上不會出現通行密鑰。
  2. `api/wrangler.jsonc` 的 `CLIENT_ORIGINS`，該產品加上 `android:apk-key-hash:<指紋的 base64url>`，換算：`echo 'AB:CD:…' | tr -d ':' | xxd -r -p | base64 | tr '+/' '-_' | tr -d '='`。
  - UniCou 在 Play 有三張憑證：目前的傳統金鑰（`6E:FC:…`，也是 Play 的 Digital Asset Links 範例列的那一張），以及「Copy all certificate fingerprints」多列的兩張（後量子金鑰與 2026-12-17 換下的舊金鑰）。不同 Android 版本可能看到不同的一張，所以三張都登記。對應的來源：
    - `android:apk-key-hash:bvzWYVGyKkFg1rz6ALT7HyakTKxLmxivOEOmzzTt_Wk`
    - `android:apk-key-hash:SxiqUXJEucrn6RsXnsEzGnz2Fy_by0iVy--Y6L2gVfY`
    - `android:apk-key-hash:K-pj-ecQSGlCY8HTUmU9QZpQT0Et9TZhmvg1KtEkRRU`

### 10.3 本機與路由驗證

`wrangler dev` 與 `wrangler deploy --dry-run` 確認過：`.well-known`（點開頭的目錄）會被當作靜態資產上傳與提供（dry-run 的資產清單多了 `.well-known/assetlinks.json`，並列出三條明確路由「Will match assets」）。本機只模擬路由；真正的網域比對要在 production 驗證（docs/12 §3.3）。
