# 部署與設定清單

上線前逐項核對。每一項註明**設定在哪裡**、**填什麼**、**沒設會怎樣**。指令中的路徑以各專案根目錄為準。實際切換的逐步檢核（備份、staging 驗證、資料對帳、切換順序、停止條件、監控）見 [12-launch-runbook.md](12-launch-runbook.md)。

## 1. 順序

1. 建置託管頁：`cd web && npm ci && npm run build`（產生 `web/dist`，Worker 的 Static Assets 從這裡提供 `/account/*`；沒建置就部署會缺頁面或失敗）。**管理後台**（repo 根的 `admin/`，掛在 `/account/admin`）存在時，改在 repo 根目錄執行 `npm run build`：它先建 `web/`，再建 `admin/`，最後把 `admin/dist` 併進 `web/dist/account/admin`（一個 Worker 只有一個 assets 目錄；`admin/` 還沒有時自動略過，見 [07](07-admin-roles.md) §10）。管理後台是獨立的 Astro 專案（`admin/`，`base: '/account/admin'`）：先 `cd admin && npm ci`；根目錄的 `npm run build` 順序是 `sync:brand`（複製標誌，需要 `git submodule update --init`）→ `web` → `admin` → `merge:admin`。它自己的標頭寫在 `admin/public/_headers`（只有較嚴格的 CSP，絕對路徑 `/account/admin` 與 `/account/admin/*`），併入時附加到 `web/dist/_headers`；`/account/*` 的規則仍然也會套用到這些頁面，所以回應會有兩個 CSP（兩個都被瀏覽器強制執行，較嚴格者生效），其他標頭不重複。舊網址 `/account/admin-terms` 等由 `web/public/_redirects` 301 導向。部署用 `npm run build` 之後在 `api/` 執行 `wrangler deploy`（`--dry-run` 可先檢查）。
2. 建立 Cloudflare 資源並部署 **UniAuth**（`uniauth` Worker）。
3. 套用 UniAuth 的 D1 migration，填好 §3、§4、§5 的設定。
4. 匯入 UniBooks 使用者（[03-unibooks-migration.md](03-unibooks-migration.md)）。
5. 部署兩個產品（它們的 service binding 指向已存在的 `uniauth`），**此時 `AUTH_BACKEND` 仍是 `local`**。
6. 在預備環境驗證後，把產品的 `AUTH_BACKEND` 改成 `uniauth`。

`uniauth` Worker 必須比產品早部署：產品的 `wrangler.jsonc` 有指向它的 service binding，它不存在時產品部署會失敗。

## 2. Cloudflare 資源

首次部署時依名稱自動建立（`wrangler deploy`），需要 `cycleuni.com` 這個 zone 在同一個帳號。

| 資源 | 名稱 | 用途 |
| --- | --- | --- |
| Worker | `uniauth` | 路由 `cycleuni.com/account/*`（只有 `/account/api/*` 先進 Worker，其餘為靜態頁）與 `cycleuni.com/.well-known/webauthn`（passkey 的 related origins 清單，Worker 動態產生；同樣列在 `run_worker_first`，不會被靜態資源蓋掉）。`cycleuni.com` 的其他網站不能自己提供這個路徑 |
| D1 | `uniauth` | `api/src/db/migrations` 全部套用：`wrangler d1 migrations apply uniauth --remote` |
| KV | `UNIAUTH_KV` | 登入失敗計數、合併權杖、換綁權杖、信件頻率 |
| Durable Object | `CodeStore` | 授權碼、WebAuthn 挑戰、SSO state（單次使用） |
| R2 | `uniauth-student-ids`（binding `UNIAUTH_STUDENT_IDS`）| 學生證照片（個資）。**私有**：不要綁自訂網域、不要開 r2.dev；只有 Worker 的管理端點讀得到（`/admin/student-id-requests/{id}/image`）。照片在審核決定或取消當下刪除，審核中最久 30 天，每日 cron 另掃孤兒物件（[06](06-school-verification.md) §5）。**首次部署前先建立**：`wrangler r2 bucket create uniauth-student-ids`（其他資源會依名稱自動建立，R2 也會，但私有設定請在建立時確認）；建議在 bucket 設定開啟加密預設（R2 預設即加密）並限制只有這個 Worker 的 API token 可存取 |
| Queue | `uniauth-mail` ＋ `uniauth-mail-dlq` | 寄信，失敗退避重試，最後進 DLQ。DLQ 先建：`wrangler queues create uniauth-mail-dlq` |
| Queue | `uniauth-events-unibooks`、`uniauth-events-unicou` | 事件給產品；**消費端在產品的 Worker**（各自的 `wrangler.jsonc` 已列為 consumer，重試 5 次後進各自的 DLQ：`uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq`） |
| Queue | `uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq` | 上述兩個事件佇列的 DLQ；**必須先建立**，否則綁了 `dead_letter_queue` 的產品 Worker 部署會失敗：`wrangler queues create uniauth-events-unibooks-dlq`、`wrangler queues create uniauth-events-unicou-dlq`（每個帳號一次） |
| Cron | `17 3 * * *`、`*/10 * * * *` | 每日清理（含學校資料維護：失效驗證滿 90 天清除信箱與學號，06 §5.1）；每 10 分鐘重送被佇列拒收的事件 |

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
| `MAIL_FROM`、`MAIL_FROM_NAME` | var | `account@cycleuni.com`、`CycleUni`；`cycleuni.com` 要有 SPF／DKIM／DMARC 並在 Mailjet 驗證這個寄件者 | 信件被退回或進垃圾信 |
| `MAIL_SUPPORT` | var | 信件頁尾「有查詢？」顯示的支援信箱；預設空字串＝不顯示（不會自己編一個地址）。空字串、只有空白、未設，三者行為相同：整行省略，沒有殘留的「有查詢？」（`test/mail.test.ts`）。有真的客服信箱再填；要不要設是待決事項，見 [12](12-launch-runbook.md) §7 | 無（頁尾少一行） |
| `GOOGLE_CLIENT_IDS` | var | 見 §4，以逗號分隔 | 託管頁沒有 Google 按鈕 |
| `APPLE_SERVICES_ID`、`APPLE_CLIENT_IDS` | var | 見 §4 | 託管頁沒有 Apple 按鈕 |
| `ABOUT_CYCLEUNI`、`ABOUT_UNIBOOKS`、`ABOUT_UNICOU` | var | 各 About 站網址（結尾有 `/`；`ABOUT_CYCLEUNI` 也用在信件頁尾的條款連結，必須是 https）；同意畫面在框架內讀取條款（`?embed`）；CSP 的 `frame-src` 要列出這三個網域（`web/public/_headers`） | 條款對話框空白 |
| 頁面用的公開設定（建置期內嵌） | build | `web/` 建置時從 `api/wrangler.jsonc` 的 `vars` 讀 `TURNSTILE_SITE_KEY`、`GOOGLE_CLIENT_IDS`、`APPLE_CLIENT_IDS`、`APPLE_SERVICES_ID`、`ABOUT_*`，內嵌進頁面腳本，頁面載入不再呼叫 `GET /config`（只有同意步驟為了條款版本仍會呼叫）。改了這些 vars 要重新 `npm run build` 再 `wrangler deploy`；建置環境若以其他方式提供這些值，可用同名環境變數覆蓋（`scripts/public-config.mjs`）。讀不到時頁面退回 `/config`。 | 頁面用到舊的金鑰／連結 |
| `MAILJET_SANDBOX` | var | `1`＝Mailjet 只驗證請求、不實際寄出（`mail/queue.ts`；佇列照常視為已寄）。本機 `.dev.vars.example` 預設 `1`；**staging 預設 `1`**，見 §9.3。production 不設 | 設成 `1` 的環境收不到任何信 |

## 4. Google 與 Apple 的 client ID

**兩個地方各有一份清單，用途不同，兩邊都要設**：

| 位置 | 誰用 | 怎麼設 |
| --- | --- | --- |
| 環境變數 `GOOGLE_CLIENT_IDS`（逗號分隔） | UniAuth **自己的託管頁**與 `/account/api` 的 HTTP 路由 | `wrangler.jsonc` 的 `vars` |
| `clients.google_audiences`（JSON 陣列） | 產品經 **RPC** 呼叫 `signInWithIdToken` | `PATCH /account/api/admin/clients/unibooks`，body `{"googleAudiences":["<id>", …]}` |

`google_audiences` 是 UniAuth 驗證 Google ID token 時的「允許名單」：token 裡的 `aud`（發給哪個 client ID）不在清單內就拒絕（`auth.errIdTokenInvalid`），清單是空的則回 `auth.errProviderNotConfigured`。目的是避免別人的網站或 App 拿到使用者的 Google token 後冒充登入。Apple 的 `apple_audiences` 同理（Web 用 Services ID，App 用 bundle ID）。

**Google Cloud 主控台要申請的 client ID**

| 用途 | 類型 | 放進 |
| --- | --- | --- |
| UniAuth 託管頁 | Web | `GOOGLE_CLIENT_IDS` |
| UniBooks 網站 | Web（可沿用現有 `168919003162-…`） | `unibooks` 的 `googleAudiences` |
| UniCou 網站 | Web | `unicou` 的 `googleAudiences` |
| UniCou iOS、Android App | iOS、Android（需 bundle ID 與簽章指紋） | `unicou` 的 `googleAudiences` |

- 一個產品的清單可以放多個 ID（上限 10 個）；不同產品也可以共用同一個 Web ID，不需要每個產品分開。
- 每個 Web ID 要在「已授權的 JavaScript 來源」加上實際使用它的網域（`cycleuni.com`、`unibooks.app`、UniCou 網域，本機測試再加 `http://localhost:8787`）。
- **同一個人會被認成同一個帳號，與用哪個 client ID 無關**：UniAuth 以 Google 的 `sub`（帳號識別碼，不隨 client ID 改變）為準，找不到才用已驗證的 Email 比對。
- 同一個 Google Cloud 專案只有一個同意畫面（應用程式名稱與隱私權連結）。要讓各產品顯示不同名稱得各開專案；跨專案時 `sub` 是否一致我沒有驗證過，建議先確認再決定。
- 同意畫面的隱私權聲明連結請指向 CycleUni 的 `https://cycleuni.com/about/privacy`（UniBooks、UniCou 各自的聲明另列）。

## 5. 容易漏掉的設定

### 5.1 產品登記（`clients` 表）

用管理 API 為每個產品設定，欄位：`redirectUris`、`allowedOrigins`、`googleAudiences`、`appleAudiences`、`isActive`。

- `redirectUris` 只給「授權碼流程」（`/account/authorize`）用，須與請求逐字相同；UniBooks 目前走 RPC 直接驗證，登入頁不跳轉，這欄不影響它。
- `allowedOrigins` 要列出產品**頁面的瀏覽器來源**（含 `https://`、不含路徑與結尾斜線），例如 `PATCH /account/api/admin/clients/unibooks` body `{"allowedOrigins":["https://unibooks.app"]}`。它同時決定兩件事：產品 RPC 的 passkey 方法接受哪些 `origin`，以及 `https://cycleuni.com/.well-known/webauthn` 公布哪些來源（只收啟用中產品的 https 來源，最多 5 個不同網域，CDN 快取最長 5 分鐘）。部署後用 `curl https://cycleuni.com/.well-known/webauthn` 確認。
- Passkey 跨來源（Related Origin Requests）的瀏覽器支援：Chrome／Edge 128+、Safari 18+；Firefox 不支援；1Password 等密碼管理器可能不支援 related origins。產品必須用 `PublicKeyCredential.getClientCapabilities()` 檢查 `relatedOrigins`，不支援時隱藏 passkey 或導向 `/account` 託管頁，並保留密碼／Google／Apple 的路徑（見 `02-rpc-api.md` §3.5）。
- 把 `isActive` 設為 `false` 會讓該產品的**所有 RPC 呼叫**立刻被拒（`common.errForbidden`）。

### 5.2 第一位管理員與員工角色

管理 API 與管理後台只給**有員工角色**的帳號（[07](07-admin-roles.md)），**正式環境所有員工都要用 passkey 登入**。第一位平台管理員沒有介面可以授予，用 SQL（救援方式不變，`users.is_platform_admin` 就是 `platform_admin` 角色）：

```bash
wrangler d1 execute uniauth --remote --command "UPDATE users SET is_platform_admin = 1 WHERE email = 'you@example.com'"
```

先在 `/account` 註冊並新增一把 passkey，再執行上面的指令；**正式環境 `ENVIRONMENT=production` 時，沒有 passkey 的 session 一進 `/account/admin` 會看到「需要通行密鑰登入」的畫面**（API 回 403 `auth.errSecondFactorRequired`），這時用 passkey 登入（登入頁的「用通行密鑰登入」）再回到 `/account/admin`。本機開發（`ENVIRONMENT=development`）不要求 passkey。之後其他人的角色都在管理後台的「員工角色」頁（`POST /admin/staff`）授予與撤銷，並寫稽核；地區審核人員＝`student_id_reviewer`＋`scopeType:'region'`。既有的 UniBooks／UniCou 管理員用遷移工具對應成角色（03〈員工角色〉）；**遷移不會把任何人升成平台管理員**。最後一位平台管理員無法用 API 撤銷。

部署時 migration `0010`（`staff_roles`）要跟程式一起套用（`npm run deploy` 會先套）；它只新增一張表，既有的 `is_platform_admin` 不動。

**Migration 0011–0013（standing 鏡像）：** 依序 `0011_standing_version`（`users.standing_version` 與 15 個觸發器中的 13 個）、`0012_account_sanctions`（表、回填 `is_active=0` 的帳號為 `security_lock`、其餘觸發器）、`0013_audit_index`（刪 `ix_audit_action`）。**先在 staging 的 D1 套用並跑 `SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_standing%'`（應有 15 個）再上正式**：觸發器在本機 miniflare 與 `wrangler d1 migrations apply --local` 都驗證過，但遠端 D1 沒有驗證。若觸發器在遠端行為異常，新增 migration `DROP TRIGGER`，改用 docs/11 §3.1 的 `bumpStanding` 後備。

**正式環境 passkey 補強（一次性 SQL，migration 不知道環境）：** 已有 passkey 的員工要開啟 `passkey_required`（沒有 passkey 的員工角色會休眠，直到註冊第一把）：

```sql
UPDATE users SET passkey_required = 1, token_version = token_version + 1
WHERE passkey_required = 0
  AND (is_platform_admin = 1 OR id IN (SELECT user_id FROM staff_roles))
  AND id IN (SELECT user_id FROM passkeys);
```

**變數與 cron：** `UA_STANDING`（`mirror` 預設／`legacy`：舊形狀事件、不送新事件型別，部署期間回退用）；`*/10 * * * *` 另外結算到期的 suspension，每日 cron 另外刪除結束滿 2 年的制裁列。

### 5.3 Turnstile 必須共用同一組

UniBooks 與 UniCou 在 `AUTH_BACKEND=uniauth` 時**不自己驗證** Turnstile，而是把網頁取得的 token 原樣交給 UniAuth，UniAuth 用**自己的** `TURNSTILE_SECRET` 驗證。token 是由某個 site key 簽發的，只有同一個 widget 的 secret 驗得過。

所以只能擇一：

- **共用一個 Turnstile widget**：在 Turnstile 後台為這個 widget 加入 `cycleuni.com`、`unibooks.app`、UniCou 網域，三邊的 site key 都用它，UniAuth 的 `TURNSTILE_SECRET` 設為它的 secret。（建議）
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

員工後台（`/account/admin/*`）同時符合 web 的 `/account/*` 規則與 admin 自己的規則（`admin/public/_headers`，建置時由 `merge:admin` 附加到 `web/dist/_headers`），Cloudflare 會把兩份 `Content-Security-Policy` 都送出（以 `, ` 連接）。瀏覽器對每一份都會執行，所以這些頁面受**較嚴格的 admin 版本**限制（只連自己的來源、`frame-src 'none'`、沒有第三方 script／style），web 版開給 Google／Apple／Turnstile 的許可在這裡等於沒有作用。其他頁面（`/account`、`/account/*`）只有一份。`npm run verify:assets` 會檢查：admin 路徑恰好兩份、其中一份的 `script-src`／`style-src`／`connect-src` 只有 `'self'`、`frame-src`／`frame-ancestors` 是 `'none'`、沒有 `unsafe-inline` 或 https 來源；其餘路徑恰好一份。要放寬 admin 就得改 admin 的規則並同步改這個檢查。

## 6. 本機驗證 RPC

兩個 Worker 一起跑，service binding 在本機會真的連起來：

```bash
cd UniAuth/api && cp .dev.vars.example .dev.vars
cd ../../UniBooks/server
../../UniAuth/api/node_modules/.bin/wrangler dev -c wrangler.jsonc -c ../../UniAuth/api/wrangler.jsonc \
  --port 8787 --var AUTH_BACKEND:uniauth MAILJET_API_KEY: MAILJET_SECRET_KEY:
```

- 要用 UniAuth 那邊較新的 wrangler：UniBooks 自己安裝的版本太舊，會因 compatibility date 啟動失敗。
- 兩個 Worker 共用 UniBooks 的 `.wrangler/state`；UniAuth 的資料庫要指定同一個目錄套 migration：`wrangler d1 migrations apply UNIAUTH_DB --local --persist-to <UniBooks/server/.wrangler/state>`，種子資料也一樣，否則會出現 `no such table: users`。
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

## 9. Staging 環境

> 狀態：`api/wrangler.jsonc` 的 `env.staging`、UniBooks `server/wrangler.jsonc` 與 UniCou `api/wrangler.jsonc` 的 `env.staging` 已寫好，**三個的 `wrangler deploy --dry-run --env staging` 都實測通過**（見 §9.4）。**其餘每一個遠端指令（建資源、設密鑰、部署、migration）都沒有實跑過**，下表以「已驗證／未驗證」標明。主機名稱是**佔位**，由使用者確認。

### 9.1 主機名稱方案（決定）與限制

| 角色 | Worker | 主機名稱（佔位，確認後改） | 說明 |
| --- | --- | --- | --- |
| UniAuth | `uniauth-staging` | `https://staging.cycleuni.com` | 路由 `staging.cycleuni.com/account/*` 與 `/.well-known/webauthn`，在既有的 `cycleuni.com` zone；**要先在該 zone 加一筆 proxied（橘雲）的 DNS 記錄**，路由才會生效（常見做法是假的 `AAAA 100::`，**未驗證**）。`RP_ID=staging.cycleuni.com`、`SITE_ORIGIN=https://staging.cycleuni.com` |
| UniBooks | `unibooks-staging` | `https://staging.unibooks.app`（Custom Domain） | 要在 `unibooks.app` zone 下可建立；與 production 的 `unibooks.app` Custom Domain 互不影響 |
| UniCou | `unicou-staging` | `https://unicou-staging.<帳號子網域>.workers.dev` | UniCou 沒有網域，用 workers.dev（`SITE_ORIGIN` 內的 `REPLACE_WITH_WORKERS_SUBDOMAIN` 要換掉） |

為什麼不能用 localhost 或 workers.dev 給 UniAuth：passkey 的 RP ID 必須是頁面主機的可註冊網域後綴，而 Related Origin Requests（ROR）要求 RP 的 `/.well-known/webauthn` 在該 RP ID 的真實 HTTPS 主機上。所以 UniAuth 的 staging 一定要在你擁有的網域下。**選子網域 `staging.cycleuni.com`（不是 `cycleuni.com`）的後果**：staging 的 passkey 與 production 的**完全分開**（RP ID 不同；這是想要的，staging 不會污染 production 的憑證），但也代表 **production 的 `RP_ID=cycleuni.com` 本身在 staging 驗不到**：第一次在 production 註冊 passkey 時才是它的首次實測（runbook §5 步驟 2 的平台管理員登入）。

**Staging 不能證明的事**（要在 production 用測試帳號、或另備真實設定來做）：
- **真的 Turnstile widget**：staging 用 Cloudflare 公開的測試金鑰（見 §9.3），永遠通過，驗不到「兩個產品與 UniAuth 共用同一個 widget」（§5.3）。要驗它，要為 staging 主機另建一個真的 widget（hostname 含 `staging.cycleuni.com`、`staging.unibooks.app`、UniCou staging 網域），並把三邊的 site key／secret 換掉；否則留到 production 步驟做。
- **`RP_ID=cycleuni.com`**（見上）與 production 的 `/.well-known/webauthn` 內容。
- **Google／Apple 登入**：要有 staging 專用的 OAuth client（授權來源含 staging 主機），`GOOGLE_CLIENT_IDS`／`APPLE_*` 在 staging 預設空＝關閉；沒設就只能測密碼與 passkey。Apple 的 Services ID 還要 Return URL 與網域驗證，**未驗證**。
- **ROR 對 workers.dev 的 UniCou**：UniCou 的員工登入走託管頁重新導向，不靠 ROR（UniCou docs/06 §13），所以不影響；但 `workers.dev` 在 ROR 的標籤計算上的行為**未驗證**。
- **真實流量下的效能、DNS 與 SPF／DKIM 在 staging 主機上的行為**（寄件者仍是 `account@cycleuni.com`，所以 SPF／DKIM／DMARC 的檢查**可以**在 staging 做，但要把 `MAILJET_SANDBOX` 暫時改 `0`，§9.3）。
- UniCou 的 Flutter Web 建置只讀 production 的 `vars`（`app/tool/defines.dart`），**staging 站台的公開值（Turnstile site key 等）仍是 production 的**，沒有改動；UniBooks 的前端建置已有 `--staging`（`client/scripts/set-env.js`）。

### 9.2 資源名稱

wrangler **不會**把 bindings 與 vars 繼承到 environment，所以 `env.staging` 把每一個都重寫一次，名稱一律加 `-staging`（`scripts/verify-assets.mjs` 與 UniCou `test/security/launch.test.ts` 會檢查「沒有任何 staging 資源與 production 同名」、ratelimit 的 `namespace_id` 不重複）。

| 資源 | UniAuth | UniBooks | UniCou |
| --- | --- | --- | --- |
| Worker | `uniauth-staging` | `unibooks-staging` | `unicou-staging` |
| D1 | `uniauth-staging` | `unibooks-staging`、`unibooks-ads-staging` | `unicou-staging` |
| R2 | `uniauth-student-ids-staging` | `unibooks-assets-staging`、`unibooks-private-staging` | `unicou-files-staging`、`unicou-exports-staging` |
| KV、Durable Object | 隨首次部署依名稱建立（Worker 名稱不同，所以是獨立的） | 同左 | 同左 |
| Queue（要先建 DLQ） | `uniauth-mail-staging` ＋ `uniauth-mail-dlq-staging`；`uniauth-events-unibooks-staging`、`uniauth-events-unicou-staging`、`uniauth-events-unibooks-dlq-staging`、`uniauth-events-unicou-dlq-staging` | `unibooks-email-staging`、`unibooks-push-staging`（消費 UniAuth 的 `uniauth-events-unibooks-staging`） | `unicou-push-staging`、`unicou-export-staging`、`unicou-push-dlq-staging`、`unicou-export-dlq-staging`（消費 `uniauth-events-unicou-staging`） |
| Service binding | — | `AUTH` → `uniauth-staging`（`UniBooksClient`） | `UNICOU_AUTH` → `uniauth-staging`（`UniCouClient`） |
| Rate limit `namespace_id` | 3101–3106 | 1101–1109 | 2101–2109 |
| Analytics Engine | — | `unibooks_ad_events_staging`、`unibooks_activity_staging` | `unicou_api_staging`、`unicou_live_staging`、`unicou_activity_staging` |

`isbnnet-resolver`（UniBooks 的 ISBN 解析 Worker）是無狀態的，staging 與 production 共用。

### 9.3 變數與密鑰政策

| 項目 | staging 的值 | 說明 |
| --- | --- | --- |
| `ENVIRONMENT` | `staging` | **會強制員工 passkey 規則，與 production 相同**：沒有 passkey 的員工休眠、`/account/admin` 需要 passkey session、不能刪最後一把 passkey、授予角色時自動 `passkey_required`。實作在 `api/src/lib/environment.ts` 的 `staffPasskeyEnforced()`（`production` 與 `staging` 為真；`development`、`test` 為假），所有檢查都經過它，不會有人在某處寫成 `=== 'production'` 而讓 staging 悄悄放寬。測試：`test/staff-passkey.test.ts`、`test/admin.test.ts`。其他用到 `ENVIRONMENT` 的地方（信件缺金鑰時只在 `development` 印日誌）staging 與 production 一致 |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` | `1x00000000000000000000AA` / `1x0000000000000000000000000000000AA` | Cloudflare **公開文件的測試金鑰**（永遠通過、不出現真挑戰），可以放進 repo；不是機密。兩個產品 staging 用同一組，所以 token 轉交 UniAuth 驗證的流程可以測，但**測不到真 widget**。Secret 仍要用 `wrangler secret put … --env staging` 設，不寫進任何檔案 |
| `MAILJET_SANDBOX` | `1`（預設） | **只要這個資料庫裡有真實使用者（例如 production 的副本）或任何不是你自己的信箱，就必須保持 `1`**，否則忘記密碼、驗證信會寄給真人。程式本來就支援（`mail/queue.ts` 對 Mailjet 送 `SandboxMode`），**沒有另外加「收件人白名單」功能**。要做信件冒煙測試（runbook §3.4）：只用你自己的測試帳號，把 var 改 `0` 重新部署，測完改回 `1` 再部署 |
| `MAIL_FROM_NAME` | `CycleUni (staging)` | 收到的信一眼看得出是 staging；寄件地址仍是 `account@cycleuni.com`（已在 Mailjet 驗證） |
| `MAIL_SUPPORT` | 空 | 同 production |
| `GOOGLE_CLIENT_IDS`、`APPLE_*` | 空（關閉） | 要測再填 staging 專用的 client id（§9.1） |
| `ABOUT_*` | production 的 About 網址 | 條款／隱私頁只是在 frame 裡顯示；託管頁 CSP 的 `frame-src` 允許這些網址 |
| `UA_STANDING` | UniAuth `mirror`；兩個產品 `legacy` | 與 runbook §3.2 一致：先在 legacy 看 mismatch，再切 mirror |
| `AUTH_BACKEND` | 兩個產品 `uniauth` | staging 的目的就是驗證這個後端 |

### 9.4 指令

**已驗證**（2026-12-12 實際跑過；輸出摘要見 [12](12-launch-runbook.md) §2）：

```
cd api && npx wrangler deploy --dry-run --env staging      # UniAuth：列出 -staging 的所有 binding，2 條 route，無錯誤
cd api && npx wrangler deploy --dry-run                    # production：binding 與先前完全相同（只多一則「未指定環境」警告，見下）
cd UniBooks/server && npx wrangler deploy --dry-run --env staging
cd UniCou/api && npx wrangler deploy --dry-run --env staging
npm run build:staging   # repo 根：用 env.staging 的 vars 建置託管頁（UNIAUTH_BUILD_ENV=staging + UNIAUTH_PRODUCTION_BUILD=1），Turnstile 測試金鑰被內嵌、verify:assets 通過
```

加了 `env` 之後，沒有 `--env` 的 `wrangler deploy`（production）會多印一則警告「Multiple environments are defined…」，**不影響部署內容**；想消除可用 `wrangler deploy --env=""`（空字串＝最上層設定）。`npm run deploy`／`deploy:first` 沒改。

**未驗證**（標準 wrangler 指令，沒有實跑；第一次執行請逐步確認輸出）：

```
# 1. DNS（Dashboard）：cycleuni.com zone 加 proxied 記錄 staging（佔位，見 §9.1）
# 2. 先建 DLQ 與佇列（每個一次）
wrangler queues create uniauth-mail-dlq-staging
wrangler queues create uniauth-events-unibooks-dlq-staging
wrangler queues create uniauth-events-unicou-dlq-staging
wrangler queues create unicou-push-dlq-staging
wrangler queues create unicou-export-dlq-staging
# （主佇列隨首次部署建立；若部署時抱怨找不到，再 wrangler queues create <名稱>）
# 3. R2（UniAuth 的學生證 bucket 必須私有：不綁網域、不開 r2.dev，runbook §2）
wrangler r2 bucket create uniauth-student-ids-staging
# 4. UniAuth（repo 根先 build:staging，再）
cd api && npm run deploy:first:staging      # = wrangler deploy --env staging && wrangler d1 migrations apply UNIAUTH_DB --remote --env staging
# 之後：  npm run deploy:staging            # 先 migrate 再 deploy
# 5. 密鑰（逐個貼入；不要用參數帶值）
wrangler secret put SECRET_KEY --env staging
wrangler secret put TURNSTILE_SECRET --env staging          # 貼測試 secret
wrangler secret put MAILJET_API_KEY --env staging
wrangler secret put MAILJET_SECRET_KEY --env staging
# 6. UniBooks（UniAuth staging 要先存在）
cd UniBooks/server && npm run deploy:first:staging          # 內含 client 的 build:staging（--staging）；GA 另設 NG_APP_GA_MEASUREMENT_ID=（空值）以免送進 production 的 GA（未驗證）
wrangler secret put SECRET_KEY --env staging                # 及該產品其他需要的密鑰（UniBooks／UniCou 各自的清單）
# 7. UniCou
cd UniCou/api && npm run deploy:first:staging
```

`d1 migrations apply` 以 binding 名稱（`UNIAUTH_DB`）加 `--env staging` 找到 `uniauth-staging` 這個資料庫；D1／KV／R2 沿用 production 的做法，不寫 id、由 wrangler 首次部署時依名稱建立。若你的 wrangler 版本不會自動建立，先 `wrangler d1 create uniauth-staging` 等，再把 id 填進 `env.staging`（用明顯的佔位如 `REPLACE_WITH_STAGING_D1_ID` 標記尚未填的欄位，填入後才提交）。

登記 staging 的產品 client：staging 的 D1 是空的，`clients` 要照 §5.1 與 runbook §2 登記，`allowedOrigins` 與 `redirectUris` 用 §9.1 的 **staging 主機**（`https://staging.unibooks.app`、UniCou 的 workers.dev），**不要抄 production 的**；`/.well-known/webauthn` 才會列出 staging 的產品來源。
