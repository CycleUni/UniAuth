# 低負載最佳化：Worker 呼叫、資料庫往返與列數的盤點與計畫（歷史文件，寫於 D1 時期）

> **2026-12-18 狀態註記（歷史文件）：** 這份盤點寫於 UniAuth 還在 Cloudflare D1 的時候；UniAuth 已於 2026-12-16 換成 Neon Postgres（經 Hyperdrive）。**本文提到 UniAuth 的「D1」一律讀作「UniAuth 的資料庫（Postgres）」**，往返次數的算法不變（`runBatch` 一個 BEGIN…COMMIT 算 1 趟，見 [11](11-standing-sync.md) 開頭）；提到 UniBooks／UniCou 的「本地 D1」仍是它們各自的 D1。**不再適用的部分：** D1 依列數計費的算術（§0）改為 Neon 依運算時間與儲存計費；`EXPLAIN` 是在 SQLite 做的（§0「EXPLAIN」），索引結論要用 Postgres 重做；D1 replication／Smart Placement 項目（§4）不適用；cron 已改為每日 `17 3 * * *` 加 `OutboxRetry` alarm（不再是 `*/10`）。逐項的程式位置與行號是當時的，**以現行程式為準**。

> 狀態：**審計與計畫，沒有任何程式變更；§10 的政策題已由 Claude 依使用者的委託（判準：低負載）代為決定，見下方「決定表」，使用者可推翻。** 範圍：UniAuth `api/`、`web/`、`admin/`；UniBooks `server/`（分支 `feat/uniauth-integration`）；UniCou `api/`（同名分支，目前請求路徑上不呼叫 UniAuth，見 §3.9）。
> 目標（使用者）：減少 Cloudflare Worker 呼叫、subrequest、資料庫查詢與往返（`db.batch`、少語句、避免 N+1），**不犧牲正確性與安全**。
> 讀法：每個發現有「位置／現況成本／提案／節省／風險／測試／優先級」。P0＝大且安全，P1＝中等或要改 schema／需政策決定，P2＝小或要先量測。§1 是結論，§9 是分階段計畫（可分給不同 agent，附檔案歸屬），§10 是要使用者決定的政策題。

## 決定表（decided by Claude on 2026-12-11, user may override）

> 使用者把 §10 的政策題與其他開放項目委託給我們，判準是**低負載（最少 Worker 呼叫與 資料庫往返）**。**§5 選項 C（產品本地投影）採用**，完整設計在 [11-standing-sync.md](11-standing-sync.md)；它**取代**選項 A（否定快取、`getStanding` 當 per-request 快取）與每請求 60 秒快取（UniBooks `uniauthStanding.ts`、`staffAuthority.ts`）。
> 題號對照：委託清單的編號與 §10 不完全一致，下表**以內容對應**——Q1–Q4 同 §10；委託的「學校 `/me`」＝§10 Q5；「audit」＝§10 Q7；「`/me` 限流、取樣、`allowed_origins`」＝§10 Q8＋Q6（§10 沒有 Q9）。

| # | 決定 | 一行理由 |
| --- | --- | --- |
| **Q1**（鎖定在產品生效的時限）| 事件遞送時間（Queue 5 秒批次內，**所有 isolate 同時**，因為寫進產品 D1 的使用者列）；事件完全遺失時上限＝下一次 refresh（≤15 分鐘）。產品本地停權維持每請求即時 | 請求路徑 0 RPC；比現況（其他 isolate 要等 60 秒 TTL）更快 |
| **Q2**（新授權延遲）| 同 Q1：事件秒級；登入與 refresh 時強制重驗＝實務上即時 | 同上 |
| **Q3**（條款「過期」能否快取）| **不快取答案**，改為本地比對：使用者已接受版本（鏡像）對現行版本（`ua_state`）。本地判定過期時**先打 1 次 `getStanding` 確認再擋**；接受後走 write-through 回應即時解鎖 | 平常 0 RPC；只有真被擋的使用者才多 1 次；保留「接受後下一個請求即解鎖」的體驗 |
| **Q4**（UniAuth 故障 fail-open／closed）| 請求路徑不受影響（不打 RPC）。只在 refresh 與鏡像過舊時才受影響：**最後一次成功重驗後 6 小時內沿用鏡像、refresh 照常；超過 6 小時拒絕 refresh，使用者需重新登入（員工權限一併歸零）；已知鎖定絕不因失敗而解除** | 與 [02](02-rpc-api.md) 的 `CHECK_GRACE` 一致；「未知」不等於「鎖定」 |
| **Q5（委託稱 Q6）**（學校 e-mail 確認後 `/me` 是否等事件）| `/me` 的學校狀態：使用者**行動當下**用該 RPC 回應裡的快照寫入鏡像（write-through），其餘靠 `school.*` 事件（事件自帶快照，不再回頭打 `getSchoolStatus`）；不再每次 `/me` 呼叫 `getSchoolStatus`，`probeSchoolMirror` 退為只在鏡像過舊時才用 | 無變更時 `/me` 0 RPC、0 寫列 |
| **Q6（委託稱 Q9 之一）**（取樣率、`allowed_origins`）| `observability.head_sampling_rate` 取 **0.25**；`allowed_origins` 移除的生效延遲 **30 秒可接受**（isolate 內 client 記憶 TTL＝30 秒） | 兩者都是低風險的降負載；錯誤改由 Sentry／Analytics 補 |
| **Q7（委託稱 Q8）**（audit 完整度）| 資訊性 audit（`auth.login`、`login_failed`）可用 `waitUntil`（偶爾遺失可接受）；`auth.code_issued`／`auth.code_exchanged` **併成單筆 `auth.login`**（`detail.client` 帶產品）；封鎖、員工授權變更、鎖定／解鎖、條款發布、管理員動作**維持同步**寫入（與動作同一個 batch）；檢視學生證照片等敏感存取維持同步 | 每次 SSO 少 2 筆 audit（約 12 寫列）；安全相關仍原子 |
| **Q8（委託稱 Q9 之一）**（`/me` 限流）| 接受修正雙重中介層：`userLimit` 讀取名義值 **60 次／分鐘**（現況因雙扣實際 30）；文件註明該數值 | 行為變寬鬆但符合原設計意圖 |


## 0. 先說清楚：什麼是量到的、什麼是估的

| 標記 | 意思 |
| --- | --- |
| **【量測】** | 在 vitest-pool-workers（miniflare）下對 D1 `first/all/run/raw`、`batch`、KV `get/put/delete` 裝 spy 實際計數（方法見附錄 A）。 |
| **【讀碼】** | 逐行讀程式數出來的往返數，未跑。 |
| **【EXPLAIN】** | 在本機 sqlite3 3.54 套用 `0001–0010` migration 後 `EXPLAIN QUERY PLAN`。**沒有資料統計**，D1 實際選的索引可能不同；只說明「結構上沒有可用索引」。 |
| **【文件】** | 讀 Cloudflare 官方文件頁（本次實際抓取，見 §0.2）。 |
| **【估】** | 依假設算的，假設寫在旁邊。**沒有任何真實流量數字**；所有「每日」數字都是示範，請用 Analytics／Workers Logs 的真實值重算。 |

量測的限制（誠實聲明）：
- 只計 D1 與 KV。**不含** Rate Limiting binding 呼叫、Durable Object 呼叫、Turnstile `fetch`、Queue `send`。
- 測試用的使用者是**非員工、沒有學校資料**，所以 `getSchoolView` 的 N+1（依學校數增加）沒有顯現；「員工」路徑的 RPC 數靠讀碼。
- UniBooks 一側（`resolveUser`、standing、school mirror）**只用讀碼**，沒有跑；其 RPC 對 UniAuth 的往返數用 UniAuth 側的量測值相乘。
- miniflare 的 D1 沒有網路延遲，所以只能得到**次數**，不能得到毫秒。

### 0.1 計費模型（決定哪些最佳化值得做）

D1 依「**讀／寫的列數**」計費（寫包含索引列），不是依查詢數；查詢數／往返數影響的是延遲與每個 Worker 請求的 subrequest 上限。所以：
- 往返數＝延遲＋上限問題（Paid 1000、Free 50 個 binding／subrequest 呼叫，**未驗證**各 binding 是否都算，標「估」）。
- 列數＝錢。**寫列比讀列貴約 1000 倍**（Paid 公開價：讀 $0.001／百萬列、寫 $1.00／百萬列；KV 讀 $0.50／百萬、寫 $5.00／百萬；DO $0.15／百萬請求；Queues $0.40／百萬操作——**這些價格來自記憶，沒有在本次抓取驗證，動手前請核對**）。
- 所以「少一個索引（少寫列）」常比「少一次全表掃描（多讀列）」划算；§6 會逐項算。

### 0.2 本次實際抓取的官方文件結論【文件】

1. **Service binding／RPC 不另收請求費**：「Calls from one Worker to another via a service binding don't incur extra request fees. A chained call is billed as one request for the initial invocation of Worker A, plus the total CPU time used by both Worker A and Worker B.」（Workers Standard 計價頁）。**所以減少 RPC 省的是被呼叫端的 CPU 時間、資料庫往返與延遲，不是請求數。** 請求數 10M 內含、之後 $0.30／百萬；CPU 30M ms 內含、之後 $0.02／百萬 ms。Workers Logs 自 2026-12-01 起併入 Observability 計價（頁面未列費率，需另查）。
2. **`_headers`**：多條規則命中同一檔案時，同名 header 以**逗號串接**，不是覆蓋；要換值要先 `! Cache-Control`（感嘆號＋空白）剝離，且**剝離必須寫在被覆蓋的規則之後**。→ §7.1。
3. **Durable Object `deleteAll()`**：compatibility date ≥ 2026-02-24 時「`deleteAll()` also deletes any active alarm」。UniAuth 的 compat date 是 `2026-11-01`，所以 `CodeStore.take()` 之後**不會**多一次 alarm 呼叫。（先前懷疑的「每個 code 多一次 alarm 呼叫」**不成立，已撤回**。）

**沒有驗證的（文中標「未驗證」）**：Smart Placement 與 service-binding RPC 的交互；Worker 回應上的 `s-maxage` 是否進邊緣快取（一般認知是**不會**，Worker 回應不自動進 CDN 快取，需 Cache API，但本次沒抓文件）；Cache API／KV／D1 呼叫是否都算進 subrequest 上限。

## 1. 結論（Top 10）

| # | 變更 | 位置 | 預估效果（量測值為基準） | 優先 |
| --- | --- | --- | --- | --- |
| 1 | **UniBooks 對「非員工」每個請求都打一次 `getStaffScopes`**（只快取「有權限」的答案，沒權限不快取）。改為「沒權限」也快取 60 秒（只會延後**新授權**，不會延長已撤銷的權限） | UniBooks `staffAuthority.ts:77-88` | 非員工每分鐘每 isolate 從 R 次降到 1 次 RPC；每次 UniAuth 3 次 資料庫往返 | P0 |
| 2 | **把 `checkSession`＋`getStaffScopes`＋學校狀態摘要合成一個 RPC `getStanding`**，UniAuth 內用**一個 `db.batch`**（現況 3＋6 次往返→1 次） | UniAuth `rpc/index.ts`、`sessions.ts`、`staff.ts`、`consents.ts` | 每個 standing 刷新：2 次 Worker 呼叫→1，資料庫往返 9→1 | P0（合併）／P1（協定新增） |
| 3 | `missingConsents` 4 次循序往返→**1 條 SQL** | UniAuth `consents.ts:16-27` | `checkSession` 6→3、`/authorize` 8→5、`exchangeCode` 9→6【量測基準】 | P0 |
| 4 | 每個 RPC 的 `run()` 先查一次 `clients`；再加 `requiredDocuments`、`audiences`、`allowedOrigins`、`loadClient` 各查一次。改為 isolate 內 30–60 秒的 client 記憶，或併進方法的 batch | UniAuth `rpc/index.ts:353-361,374,508` 等 | 每個 RPC 少 1（最多 3）次往返；`exchangeCode` 9→7 | P0 |
| 5 | **`GET /me` 的 `requireSession`＋`userLimit` 跑了兩次**（`.use('/me')` 與 `.use('/me/*')` 都命中 `/me`）：多 1 次 D1 讀、**限流計數雙倍扣**（60／分鐘實際只有 30） | UniAuth `routes/me.ts:59-60` | 【量測】`/me` 5 次往返，預期 4；修正後 4，帳號中心首頁每次載入少 1 次 | P0（含正確性） |
| 6 | 登入成功時**無條件 KV `delete`**（`clearFailures`），即使從未失敗過；已在 `assertNotLockedOut` 讀過計數 | UniAuth `signin.ts:86`、`limits.ts:47-49` | 每次密碼登入少 1 次 KV 寫（$5／百萬，比請求貴 17 倍） | P0 |
| 7 | 登入／授權／換 code 路徑：用 `db.batch` 合併 `last_login_at`＋audit＋session 寫入；audit 非安全關鍵者改 `waitUntil` | UniAuth `signin.ts`、`sessions.ts`、`authorize.ts` | 【量測】登入 4→2、`/authorize` 8→3、`exchangeCode` 9→3；整條 SSO 21→約 8 次往返 | P0 |
| 8 | **UniBooks school mirror 每次 `/me` 都做寫入批次**（`INSERT … ON CONFLICT DO UPDATE` 即使內容相同也算寫列）。加「版本沒變就不寫」 | UniBooks `schoolData.ts:75-154,163-173`、`users.ts:198-203` | 每次 `/me`（3 秒合併）至少 1–3 個寫列＋1 次 RPC（UniAuth 6 次 D1）；改後無變更時 0 寫列、可免 RPC | P1 |
| 9 | 靜態資源：`/account/*` 的 `Cache-Control: no-cache` 連 `/account/_astro/*` 帶雜湊的檔案都套用，每次載入都要重新驗證；`/config` 每個頁面都打一次 Worker（`shell.ts` 只為了填頁尾連結） | `web/public/_headers`、`web/src/scripts/shell.ts:18`、`api/src/routes/config.ts` | 每個頁面少 1 次 Worker 呼叫＋1 次 D1；hashed 檔案可 `immutable` | P0（headers）／P1（config 建置期內嵌） |
| 10 | `audit_events` 有 **4 個二級索引＋PK 自動索引**＝每筆 audit 寫 6 列；一次完整 SSO 寫 3 筆 audit＝約 18 寫列。`ix_audit_action` 沒有任何查詢用到（【EXPLAIN】LIKE 走 `ix_audit_at`）→ 刪掉；`code_issued`／`code_exchanged` 與 `auth.login` 冗餘可合併 | UniAuth `0001_init.sql:192`、`audit.ts`、`authorize.ts:88,119` | 每次 SSO 約少 5–9 寫列（約 25–40%） | P1（需決定審計完整度） |

另：**admin `/admin/me` 重載 grants**（【量測】6 次，4 次重複）、`listTerms` 13 次、`getUserDetail` 10 次循序往返（皆可 `db.batch` 成 1–2 次）——量小但改動小，見 §6。

## 2. 量測結果（UniAuth 側，【量測】，非員工使用者、無學校資料）

| 路徑 | 資料庫往返 | KV | 備註 |
| --- | --- | --- | --- |
| HTTP `POST /auth/login`（密碼） | **4** | get 1、delete 1 | `findLiveByEmail`、`UPDATE last_login_at`、`audit`、`createSession`；外加 Turnstile `fetch` 1 次、限流 binding 2 次、PBKDF2 1 次（未計） |
| HTTP `POST /authorize` | **8** | — | `readSession`、`loadClient`、`requireLiveUser`、`missingConsents`×4、`audit`；外加 DO `put`（含 `setAlarm`） |
| RPC `exchangeCode` | **9** | — | `run()` clients、DO `take`、`findById`、`loadClient`、`touchProduct`、`audit`、`missingConsents`×4 |
| RPC `checkSession`（ok） | **6** | — | `run()`、`findById`、`missingConsents`×4 |
| RPC `getStaffScopes` | **3** | — | `run()`、`loadGrants`×2（先 users、再 staff_roles，**循序**） |
| RPC `getSchoolStatus` | **6** | — | `run()`、`findById`、4 個並行（`user_schools`、`school_verifications`、`student_id_requests`、再讀一次 `users.school_prompted_at`） |
| RPC `getSchoolStatuses`（1 人） | **3** | — | `run()`＋2 並行；每 90 人一組 |
| RPC `getProfiles`（1 人） | 2 | — | |
| RPC `ping` | 0 | — | |
| HTTP `GET /me` | **5** | — | `requireSession` 兩次（見 #5） |
| `GET /me/school` | 6 | — | 另有 `getSchoolView` 對每個出現的學校各 1 次 `getSchool`（**N+1，循序**；本次無學校資料所以沒量到） |
| `/me/passkeys`、`/me/sessions`、`/me/products`、`/me/consents` | 各 2 | — | session＋1 |
| `GET /config` | 1 | — | 每個頁面都打（`shell.ts`） |
| `GET /schools` | 2 | — | `listSchools`＋`schoolsVersion` |
| `GET /.well-known/webauthn` | 1 | — | |
| `GET /admin/me` | **6** | — | `readSession`＋`loadGrants`×2（requireStaff 與 `adminMe` 各一次，各 2 往返）＋users |
| `GET /admin/users?q=` | 4 | — | session 1＋grants 2＋查詢 1 |
| `GET /admin/terms` | **13** | — | 3 份文件各 3 次循序 |
| `GET /admin/users/:id` | **10** | — | 全部循序 |

帳號中心首頁（`home.ts:155-228`）依序打 `/me`、`/me/passkeys`、`/me/sessions`、`/me/school`、`/me/products`＋每頁 `/config`＝**6 次 Worker 呼叫、約 20 次 資料庫往返、全循序**【量測加讀碼】。

一次「密碼登入進 UniBooks（網頁 SSO）」＝login 4＋authorize 8＋exchangeCode 9＝**21 次 資料庫往返、3 次 UniAuth Worker 呼叫（2 次 HTTP＋1 次 RPC）、3 次 DO 呼叫、3 筆 audit**。

## 3. 熱路徑盤點

### 3.1 UniBooks 每個已驗證請求（uniauth 模式）【讀碼，D1 次數引用 §2】

流程：`authMiddleware` → `resolveUser`（`middleware/auth.ts:22-58`）→ 驗 JWT（無 I/O）→ **本地 D1 讀 `users` 1 次**（刻意：停權即時）→ `effectiveStaff`（`:38`）→ `staffAuthorityOf`（`staffAuthority.ts:69-94`）→ `standingOf`（`auth.ts:173`）→ `uniauthStanding`（`uniauthStanding.ts:36-69`）→ 條款閘 `assertTermsAccepted`。

| 情境 | UniBooks 本地 D1 | RPC 次數（每請求） | UniAuth 端 資料庫往返（每次 RPC） |
| --- | --- | --- | --- |
| 匿名（無 token 或 token 壞） | 0 | 0 | — |
| 非員工，standing 快取命中 | 1 | **1（`getStaffScopes`，永遠不命中）** | 3 |
| 非員工，每分鐘每 isolate 第一次 | 1 | 2（`getStaffScopes`＋`checkSession`） | 3＋6＝**9** |
| 員工，兩項皆命中快取 | 1 | 0 | — |
| 員工，每分鐘每 isolate 第一次 | 1 | 2 | 9 |
| optionalAuth（有 token 才算） | 同上 | 同上 | 同上 |
| `/auth/me` 另加 | `refreshSchoolMirrorSoft`（3 秒合併）＋1 次 `SELECT school_prompted_at` | 1（`getSchoolStatus`） | 6（＋UniBooks 本地 `syncSchoolMirror` 批次寫入，語句數＝2×驗證數＋2×宣告數＋2～3） |
| 列表／訂單／訊息等頁（`probeSchoolMirror`，`serialize.ts:94`、`people.ts:102`、`orders/serialize.ts:301`、`region.ts:91,130`） | 1（json_each 比對） | 每 200 個「60 秒內沒探測過」的使用者 1 次 `getSchoolStatuses` | 3（每 90 人加 2） |

**關鍵事實**：`staffAuthority.ts:82-88` 只在 `value.isStaff` 時快取；檔頭註解寫「「沒有權限」的答案從不記住，這樣新授權下一個請求就生效」。代價是：**佔使用者 99% 以上的非員工，每個 API 請求都多一次 RPC、UniAuth 多 3 次 資料庫往返**。這是整個系統最大的單一浪費。

示範算術【估；假設 10,000 位日活、每人每天 100 個已驗證請求、每分鐘 R=10 個請求時】：現況約每天 100 萬次 `getStaffScopes` RPC（＝300 萬次 資料庫往返、100 萬次被呼叫端 Worker 呼叫，其 CPU 時間計入帳單，**請求數不另計**）；改為「沒權限也快取 60 秒」後，每使用者每分鐘每 isolate 最多 1 次，約降 90%（R=10 時）；與 `checkSession` 合併後再除以 2。

**與規格的偏離**：`docs/02-rpc-api.md` §3.2 說 `checkSession` 在 refresh 輪替時呼叫；UniBooks 實作成「每請求經 60 秒 isolate 快取」。這是產品端自行加的行為，不是 UniAuth 規格，本計畫要把它正式化成 `getStanding`（§5）並寫回 docs/02。

**事件只清掉「消費那則事件的那個 isolate」**（`uniauthEvents.ts:49-60` 的 `dropStaffCache`／`dropStanding` 是 isolate 記憶體的 `Map.delete`）。其他 isolate 要等 TTL 到期。所以今天「撤銷員工權限／鎖定帳號」的實際延遲＝**最多 60 秒（TTL）**，事件並沒有讓它更快；註解（「事件立即丟掉」）只對一個 isolate 成立。

### 3.2 UniAuth RPC 的共通開銷【量測＋讀碼】

- `run()`（`rpc/index.ts:353-361`）每次 RPC 先 `SELECT 1 FROM clients WHERE id=? AND is_active=1`：**每個 RPC 多 1 次往返**，佔 `getStaffScopes` 的 1/3、`getSchoolStatuses` 的 1/3。
- 其後各方法又各自讀 `clients`：`requiredDocuments`（`:509`）、`audiences`（`:375`）、`allowedOrigins`（`passkeys.ts:97`）、`loadClient`（`authorize.ts:35`，`/authorize` 與 `exchangeCode` 各一次）。
- `findById` 與 `getSchoolStatus` 對 `users` 重複讀（`school-verification.ts:197` 與 `:215`）。
- 沒有 in-flight 合併：同一 isolate 同時 10 個請求在快取過期瞬間會打 10 次 RPC（thundering herd）。

### 3.3 UniAuth 登入／註冊／passkey／授權【量測＋讀碼】

- 密碼登入（`signin.ts:63-95`）：Turnstile `fetch`（必要，外部 subrequest）→ 限流 binding×2（`ipLimit`、`keyLimit`，免費、不碰 D1）→ KV get（鎖定計數）→ D1 讀 → PBKDF2 → **KV delete（無條件）** → D1 `UPDATE last_login_at` → D1 `INSERT audit` → D1 `INSERT auth_sessions`。三個寫入**各自一次往返**，可併成一個 `db.batch`（還能讓 audit 與動作原子）。
- 失敗路徑：`recordFailure` 為 KV get＋put（兩次）、audit 一次。
- 註冊（`accounts.ts:37-84`）：Turnstile、`platform_settings` 讀、限流、`mailCap`（KV get＋put）、PBKDF2、`findLiveByEmail`、`createUser`（INSERT＋再 SELECT）、`voidTokens`、`issueToken`、queue send、`audit`＝約 7 次 D1＋2 次 KV＋1 次 Queue。可併：`createUser` 的 INSERT…RETURNING 省 1 次、`voidTokens`＋`issueToken` 併 batch、audit 併入。**一個 `db.batch` 可把 5 次寫入變 1 次。**
- Passkey：`loginOptions` 1 次 `clients`（僅 RPC 路徑）＋DO put；`signInWithPasskey`：DO take、`passkeys` 讀、`findById`、`UPDATE passkeys`、再 `recordSignIn`（UPDATE＋audit）、`touchProduct`、`missingConsents`×4＋`run()`＝約 12 次 D1。
- `/authorize`（`authorize.ts:59-90`）與 `exchangeCode`（`:100-139`）如 §2；`missingConsents` 與 `loadClient`／`requireLiveUser` 都可合併成 1 次讀（見 #3、#7）。
- DO `CodeStore`：每個 code／challenge 一個 DO（`idFromName(hash)`）；`put` 含 `setAlarm`，`take` 含 `deleteAll`（alarm 一併刪除，見 §0.2-3）。**每次簽發＝1 次 DO 請求，兌換＝1 次**，這是必要的（單次使用需要原子性）；替代方案 D1 條件式 `DELETE … RETURNING` 也原子且少一個 DO 請求，但多一次 D1 寫入（寫列貴），**不建議換**。
- 限流：用 Rate Limiting binding（無 KV／D1／DO 成本，**好**）；KV 計數只用在長視窗（鎖定 15 分鐘、mail 每小時 6 封、每日提交上限），因為 binding 只支援 10／60 秒視窗。KV 寫入 $5／百萬，仍小；唯一可砍的是 #6。

### 3.4 事件（outbox、Queue、cron）【讀碼】

- `publishEvent`（`events.ts:59-75`）：帳號事件先 1 次 D1（`user_products` 收件者），每個收件產品 1 次 `queue.send`；失敗才寫 `event_outbox`。量小（鎖定、刪除、合併、學校、`staff.changed`、`consent.changed`）。**扇出已經是「只送給這個人用過的產品」**，不必改。
- cron `*/10`（`index.ts:15-30`）：每次 `drainOutbox`＝`DELETE`（空時 0 列寫）＋`SELECT`＝2 次 D1／次、每日 144 次。**成本約為零**（不到整體的 0.01%），不建議為此改架構。可小改：把 7 天清理 `DELETE` 只放在每日 cron，10 分鐘 cron 只 `SELECT`；有列才逐筆送時改 `sendBatch`＋單一 `DELETE … WHERE (id,product) IN`（現況每筆 `send`＋`DELETE` 循序，最多 100 筆）。P2。
- 消費端（UniBooks `uniauthEvents.ts:27-44`、UniCou 同型）：**每則訊息 KV get＋put（成功後）**，包含完全不處理的型別（`consent.changed`、`school.changed` 走 `default`/未使用）。處理本身冪等的型別（`staff.changed`、`account.locked`、`school.*` 刷新）其實不需要 eventId 去重；只有 `account.merged`、`account.deleted` 值得。→ 對冪等或忽略的型別**跳過 KV**，省 1 讀＋1 寫（寫 $5／百萬）。P1，小改。
- 批次：UniBooks 消費者 `max_batch_size 10、max_batch_timeout 5`（`wrangler.jsonc:94`），UniCou `max_batch_size 10`（無 timeout，預設 5 秒）。低流量下幾乎每則自成一批＝每則一次消費者 Worker 呼叫。拉長 `max_batch_timeout`（例如 10–15 秒）、`max_batch_size` 到 25–50 可把突發（如條款改版對全產品、學校匯入）併批；代價是鎖定事件延遲最多多一個 timeout（但鎖定另有 standing 保底，見 §5）。UniAuth 自己的 `uniauth-mail` 已是 `max_batch_size 10、max_batch_timeout 0`（郵件要快，合理）。

### 3.5 靜態資產與快取

- **確認只有兩類路徑會喚醒 Worker**：`wrangler.jsonc:23-28` `run_worker_first: ["/account/api/*", "/.well-known/webauthn"]`，其餘（`/account/*` 頁面、`/account/_astro/*`、`/account/admin/*`）由 Static Assets 直接回，**不喚醒 Worker、不計請求**（靜態資產請求免費）。例外是**沒有檔案的網址**（`not_found_handling: "none"`）：由 Worker 回 404 並標 `no-store`。Static Assets 會把 `_headers` 給該路徑的標頭一起套在 404 上，部署換版途中要不到的 `_astro` 檔案因此曾被瀏覽器記成「一年內都找不到」（2026-12-23 正式站實際發生）。（依文件行為與設定讀碼；未實際部署驗證。）
- **問題 A（P0）**：`web/public/_headers` 的 `/account/*` 對**所有**檔案設 `Cache-Control: no-cache`，含帶雜湊的 `/account/_astro/*.js|css`、`woff2`（`dist/account/_astro/` 約 89 KB JS＋字型）。`no-cache` 表示每次載入都條件式重新驗證（304 往返，免費但慢）。文件確認多規則同名 header 會**逗號串接**（§0.2-2），所以直接新增一條 `/account/_astro/*` 寫 `max-age=31536000, immutable` 會變成 `no-cache, max-age=…, immutable`（互相衝突）。正確寫法：把 `/account/*` 的 `Cache-Control` 保留，再於其**後**加

  ```
  /account/_astro/*
    ! Cache-Control
    Cache-Control: public, max-age=31536000, immutable
  ```

  `admin` 建置合併進 `web/dist/_headers`（根目錄 `merge:admin`），要確認附加位置在 web 規則之後；`dist.test`／`verify-dist.mjs` 要加斷言。
- **問題 B（P1）**：`web/src/scripts/shell.ts:18` 每個頁面都 `config()` 只為了填頁尾兩個連結（`about.cycleuni`）；`GET /config` 在 `app.ts:30-33` 的全域中介層下預設 `no-store`。每次頁面載入＝1 次 Worker 呼叫＋1 次 D1（`platform_settings LIKE 'terms.%'`）【量測】。選項：(a) `about`、`turnstile_site_key`、`google_client_ids`、`apple_*` 都是 `vars`，建置期內嵌（`ABOUT_*` 是公開常數）→ 頁尾與登入頁不再打 `/config`；`terms` 版本只有 `authorize` 同意步驟需要（動態），改成只在那一步打；(b) 退而求其次，`/config` 設 `Cache-Control: public, max-age=60`（瀏覽器快取）＋ Cache API（`caches.default`）擋掉 D1。(a) 免除 Worker 呼叫、(b) 只省 D1。
- **問題 C（P1）**：`GET /schools`（`config.ts:22-26`）設了 `s-maxage=300`，但這是 Worker 動態回應（`run_worker_first` 命中 `/account/api/*`），一般認知**不會進邊緣快取**（**未驗證**）；實際只有瀏覽器 `max-age=300` 有效。`sso/schools`（`sso.ts:30`）同理。要讓 D1 不被每個冷快取使用者打，需 Cache API（key＝URL＋`schools.version`）；Worker 仍會被喚醒（省 D1，不省呼叫）。要連呼叫都省，只能把學校清單**預先產成靜態檔**（部署時或 `schools.version` 變動時重建）——複雜度高，P2。
- **問題 D（P2）**：`/.well-known/webauthn` 每次 1 Worker＋1 D1（`app.ts:36-39`，`max-age=300` 僅瀏覽器端）。用 Cache API 擋 D1；或建置期由 `clients.allowed_origins` 產靜態檔放進 assets（要把它從 `run_worker_first` 拿掉，且 clients 變動要重新部署——`PATCH /admin/clients` 會與靜態檔失同步，**不建議**）。
- **問題 E（P1）**：帳號中心首頁 6 個循序請求（§2）。新增 `GET /me/overview` 單一請求：一次 `readSession`、一個 `db.batch` 取 user／identities／passkeys／sessions／products／consents／學校（並以 `IN` 一次取學校名稱，順便修 `getSchoolView` 的 N+1）。**6 次 Worker 呼叫＋約 20 次往返→1 次＋2–3 次**。舊端點保留。

### 3.6 管理端路由與查詢【量測＋EXPLAIN】

- `requireStaff`（`middleware/admin.ts:12-25`）：`readSession`（1）＋`loadGrants`（2，users 再 staff_roles，**循序**）。每個 `/admin/*` 請求固定 3 次前置往返；`adminMe`（`staff.ts:165`）又 `loadGrants` 一次（**重複 2 次**）。提案：(1) `loadGrants` 改成 `db.batch([users 旗標, staff_roles])` 或單一 `SELECT … FROM users u LEFT JOIN staff_roles r` 1 次；(2) `adminMe` 使用 `c.get('staff').grants`；(3) 進一步把 `readSession` 與 grants 併成同一批（`staff_roles WHERE user_id=(SELECT user_id FROM auth_sessions WHERE sid_hash=?)`）。`/admin/me` 6→2。
- 「員工權限每次讀 D1、不快取、撤銷立即生效」是 `07-admin-roles.md` 的刻意決定，**保留**；上面只是把往返數降到 1–2，不改語意。
- 列表查詢：`listStudentIdRequests`（`school-review.ts:60-125`）先查頁面再 `COUNT(*)`——兩次查詢；可併成一次 `db.batch`（1 往返），或用 `COUNT(*) OVER()` 視窗函數（本頁有資料時才有效；空頁需另補）。【EXPLAIN】該查詢走 `ix_student_id_requests_queue`，`ORDER BY created_at DESC` 需要 temp B-tree（索引 `(region_code, status, created_at)` 在 `region_code IN(...)` 多值時無法保序）。管理端量小，P2。
- `listSchoolVerifications`（`:339-397`）：【EXPLAIN】選到 `ix_school_verifications_expiry`（部分索引）全掃＋temp B-tree；`region_code` 沒有單獨索引（`region_code, created_at` 複合索引缺）。量小、P2；若審核量成長再加 `(region_code, created_at)`。
- `searchUsers`（`admin.ts:14-46`）：【EXPLAIN】`id = ? OR email LIKE ? OR username LIKE ?` → **全表 SCAN users**（LIKE 在預設 BINARY collation 下不能用索引，加上部分索引需要 `deleted_at IS NULL` 條件）。改成 `UNION ALL` 的三段：`id = ?`、`email >= ? AND email < ?`（前綴範圍，email 已小寫正規化，可用 `ux_users_email` 但要補 `AND deleted_at IS NULL`，已刪除帳號需另一段）、`username` 同理。使用者表大時每次搜尋讀全表＝列數大（**這是唯一會隨使用者數線性成長的互動式查詢**）。P1（若管理員常搜）／P2。
- `getUserDetail`（`:48-73`）10 次循序；`listTerms`（`:293-319`）13 次循序：全部改 `db.batch`＝各 1 次往返。`listTerms` 的 `COUNT(*) users` 與 `user_consents JOIN users` 隨使用者數成長，建議改為快取（`platform_settings` 內存一個每日重算的 `terms.accepted.<doc>`，或只在使用者點開時才算）。P2。
- `queryAudit` 的 `action LIKE 'x%'`：【EXPLAIN】走 `ix_audit_at` 掃描＋排序，`ix_audit_action` 完全沒用到（見 #10）。

### 3.7 cron 與維運【讀碼＋EXPLAIN】

`cleanup`（`invites.ts:50-76`，每日一次，單一 `batch` 15 條，**已是好形狀**）：
- 刪過期未領的帳號（`ids` 子查詢重複 10 次）：【EXPLAIN】規劃器對每個 `DELETE … IN (SELECT …)` 用 `ix_users_invite_expiry` 的 MULTI-INDEX OR，**不是全掃**（在空資料統計下）。保持。
- `DELETE one_time_tokens/auth_sessions/mail_sent/merge_requests WHERE <時間> < ?`：【EXPLAIN】都是**全表 SCAN**（無該欄索引）。**但不要加索引**：以每日一次掃描讀 N 列的成本（讀 $0.001／百萬）對照每筆 INSERT 多一個索引寫列（$1.00／百萬）。以 `auth_sessions`（每次登入 1 筆）算：假設表常駐 100,000 列，掃描每日 10 萬讀列＝每月 300 萬讀列≈$0.003；若每日 10,000 次登入，索引每月多 30 萬寫列≈$0.30。**索引貴約 100 倍，不加。**（【估】；表若長到數千萬列才反過來。）要降讀列：把 `auth_sessions` 的保留期縮短（30 天絕對到期後多留 1 天已很緊），或 `DELETE … WHERE rowid IN (SELECT rowid … LIMIT 5000)` 分批以免大批刪除阻塞。
- `schoolHousekeeping`：`sweepOrphans`（`school-review.ts:565-580`）**每個 R2 物件一次 資料庫查詢（最多 200 次／日），每次 `WHERE image_key = ?`：【EXPLAIN】全表 SCAN `student_id_requests`**＝200×表大小 讀列＋200 次往返。改成：一次 `SELECT image_key FROM student_id_requests WHERE image_key IN (SELECT value FROM json_each(?))`（1 往返、1 次掃描），或加 `ix_student_id_requests_image` 部分索引（`WHERE image_key IS NOT NULL`，只含有圖的列，量很小，寫成本低）。P1（簡單）。
  `remindExpiring`：最多 50 筆，每筆 `sendSchoolNotice`（多次讀）＋`UPDATE`；上限 50 所以有界，P2。
  待處理過期 `UPDATE … WHERE status='pending' AND created_at < ?`：【EXPLAIN】走 `ux_student_id_one_pending`（掃 pending 列），有界。

### 3.8 Worker 設定

- **bundle**【量測】：`wrangler deploy --dry-run` 產物 **1.85 MB 原始／330 KB gzip**；加 `--minify` 後 **1.04 MB／253 KB gzip**（−44%／−23%）。來源大小（`sourcesContent` 長度，**不是壓縮後貢獻**，僅示意）：zod 807 KB、應用程式 335 KB、`@simplewebauthn/server` 216 KB＋`@peculiar/x509` 141 KB＋`asn1js` 134 KB＋`reflect-metadata` 63 KB（皆為 passkey）、hono 60 KB。
  - 提案：`minify: true`（P0，零風險；觀察到的堆疊追蹤靠已啟用的 source map）。
  - 提案：`@simplewebauthn/server` 改**動態 `import()`**，只有 passkey 路徑才載入評估（降低每個冷啟動的評估 CPU；是**估計**，未量啟動 CPU，需 `wrangler check startup` 量測）。P2。
  - zod 4 若改 `zod/mini` 可省數百 KB 來源，但要改所有 schema 寫法，**不建議**，除非量測顯示啟動 CPU 是問題。
- **observability**：三個 Worker 皆 `head_sampling_rate: 1`（UniAuth `wrangler.jsonc:76`、UniCou `:127`；UniBooks `:134` 起另有設定未逐項讀）。Workers Logs 自 2026-12-01 併入 Observability 計價（費率未查）。每個請求一則 invocation log＋所有 `console.*`。提案：`0.1–0.25` 取樣，**但**取樣是 invocation 層級，未取樣的請求其 `console.error` 也不會留下。折衷：以 Sentry／Analytics Engine 收錯誤，Logs 降取樣。**政策題 Q6**。
- **`limits.cpu_ms`**：未設（預設上限很高）。PBKDF2 100k 次是原生 Web Crypto，但仍計 CPU，**實測 CPU 時間未知**。提案：先看 Observability 的 CPU p99，再設保護性上限（例如 1000 ms），防失控請求吃帳單；**不要**設在 PBKDF2 的 p99 之下。P2。
- **Smart Placement**（`placement.mode: "smart"`）：UniAuth 有「HTTP 路徑 4–8 次循序 D1」，若 D1 主庫離使用者很遠，把 Worker 放近 D1 可能降延遲。但：(1) 這是**延遲**不是帳單；(2) **與 service-binding RPC 的交互未驗證**——UniBooks 呼叫 UniAuth RPC 時，被呼叫端若被搬到 D1 附近，可能對每次 RPC 增加一段網路。**建議順序：先把往返數砍掉（本文 #2–#7），再用 Observability 的延遲數據決定要不要開。** P2。
  - **2026-12-28 決定：開，用固定地區 `placement.region: "aws:ap-southeast-1"`**（Neon 在新加坡；Smart 模式需要持續的多地流量才會生效）。依據是正式環境 2026-12-21～28 的數字：台灣進來的 973 個請求，牆鐘時間中位數 231 ms、CPU 6 ms，幾乎都在等網路。上面 (2) 的疑慮已由 Cloudflare 文件釐清：placement 只搬預設進入點的 `fetch()`，RPC、具名進入點與 cron 都不搬，所以產品呼叫 UniAuth 不受影響。換碼（RPC）會多一點：授權碼的 Durable Object 會建在新加坡附近。上線後看回應的 `cf-placement` 標頭與同一個中位數；沒有變快就拿掉這個設定。
- **D1 read replication／Sessions API**（`withSession`）：延遲／分流功能，**不降低計費列數**。安全語意：session 撤銷、`token_version`、鎖定、員工權限這些讀取**不可**讀到過期副本。建議只用在公開唯讀（`/schools`、`/config`、`webauthn` 來源）並要記得 bookmark；授權路徑一律留在主庫。P2，且需先在資料庫開啟 replication（未開啟，未驗證）。

### 3.9 UniCou（`UniCou/api`）

- 目前請求路徑**不呼叫** UniAuth RPC（`wrangler.jsonc:92` 註解「Not used by any route yet」；`middleware/auth.ts` 每請求自己讀 D1 的 role／is_active／token_version）。RPC 只在登入（`signInWithPassword`＝UniAuth 9 次往返、`signInWithIdToken`、`rebind`）與事件／合併／邀請。
- 因此 UniCou 目前**沒有**UniBooks 那種每請求 RPC 浪費；但接上 `AUTH_BACKEND=uniauth` 時，**不要複製 UniBooks 的「每請求 RPC＋isolate 快取」模式**，直接用 §5 選項 C（本地投影）。
- 事件消費者與 UniBooks 相同的 KV 去重（`queues/uniauthEvents.ts`）→ 同樣套 §3.4 的「冪等／忽略型別跳過 KV」。
- UniCou cron `* * * * *`（每分鐘，1440 次／日，`wrangler.jsonc:126`）不在本文範圍（`scheduledActivities`、`liveSweeper`、`scheduledAttendance` 屬 UniCou 自己的最佳化）；順帶一提它是三個專案裡**呼叫次數最大的固定來源**。

## 4. 發現清單（逐項）

格式：位置／現況／提案／節省／風險／測試／優先級。「往返」＝資料庫往返。

### P0-1 非員工每請求一次 `getStaffScopes`（UniBooks）

> **（已被 [11-standing-sync.md](11-standing-sync.md) 取代，不單獨實作）**：以下提案保留作為量測與理由；實際採用選項 C，請求路徑 0 RPC。
- 位置：UniBooks `server/src/services/accounts/staffAuthority.ts:69-94`（`:82` 只在 `isStaff` 才存）。
- 現況：每個非員工已驗證請求 1 次 RPC＝UniAuth 3 往返＋1 次被呼叫端 CPU。
- 提案：也快取「沒權限」，TTL `STAFF_NEG_TTL_MS = 60_000`（短於或等於正向）；`staff.changed`／`account.*` 事件已會 `dropStaffCache`。加 **in-flight 合併**（`Map<userId, Promise>`）避免 thundering herd。UniAuth 不可達時**不要**快取否定（維持 fail-closed 且不凍結）。
- 節省：R 次→1 次／分鐘／isolate／使用者（R=10 時 −90%）。
- 風險：只延後「新授權」（最久 TTL，加上事件可在消費者所在 isolate 立即清）；**不延長任何撤銷**（否定快取不給權力）。註解需改寫（原「下一個請求即生效」的承諾變成「最慢 60 秒」）。→ **Q2**。
- 測試：`staffAuthority` 單元測試：否定命中不呼叫 RPC；事件清除；RPC 失敗不快取；並行 10 個請求只 1 次 RPC。
- 優先：P0。

### P0-2 `getStanding`：一個 RPC、一個 batch（跨 UniAuth／UniBooks）

> **（已採用並擴充，見 [11-standing-sync.md](11-standing-sync.md) §5）**：`getStanding` 的用途從「per-request 快取來源」改為「refresh 重驗＋鏡像過舊兜底」，回應形狀以 11 §4 為準（比此處的草案多 `version`、`restriction`、`staff.dormant`、`terms`、`school`）。
- 位置：UniAuth `rpc/index.ts`（新方法）、`sessions.ts:99-106`、`staff.ts:115-190`、`consents.ts:16-27`；UniBooks `uniauthStanding.ts`、`staffAuthority.ts`、`middleware/auth.ts:173-196`。
- 現況：兩個 RPC（`checkSession` 6 往返、`getStaffScopes` 3 往返）＝2 次 Worker 呼叫、9 往返；新授權／鎖定分別快取。
- 提案：UniAuth 新增 `getStanding({userId})` → `{ status, tokenVersion, consentsOutdated, staff: {roles, permissions}, schoolRev, user? }`，內部：一個 `db.batch([users 列＋clients 啟用(join)、staff_roles、terms 版本 JOIN user_consents])`＝**1 往返**。UniBooks 一個快取、一次 RPC 取代兩個。`checkSession`、`getStaffScopes` 保留（refresh 對帳與管理後台用；向後相容）。
- 節省：每次 standing 刷新 2 呼叫→1、9 往返→1（−89%）；與 P0-1 疊加。
- 風險：新增 RPC 方法（協定面）；兩個來源合一後 TTL 同步（員工權限撤銷 60 秒、鎖定 60 秒、同一刻刷新）；需與兩個產品同步升級（舊方法留著可漸進）。
- 測試：UniAuth RPC 測試（ok／locked／deleted／not_found／consents 過期／員工範圍；與舊方法答案逐欄等價的 property 測試）；往返數用附錄 A 的 spy 斷言 `≤ 1`。
- 優先：P0（合併查詢＋讓 `checkSession` 自己的 6→3 先上）；P1（新 RPC 協定）。

### P0-3 `missingConsents` 一條 SQL
- 位置：`consents.ts:16-27`，被 `sessions.ts:104`、`authorize.ts:69,137`、`rpc/index.ts:370,504` 用。
- 現況：每份文件 2 次循序往返×2 份文件＝4。
- 提案：
  ```sql
  SELECT s.key, s.value, c.version IS NOT NULL AS accepted
  FROM platform_settings s
  LEFT JOIN user_consents c ON c.user_id = ?1 AND c.document = substr(s.key, 7) AND c.version = s.value
  WHERE s.key IN ('terms.cycleuni', ?2)
  ```
  （缺 key 時視為版本 `'0'`，保留既有語意。）另 `acceptConsent` 的 `currentVersion` 保持單讀。
- 節省：−3 往返／次；`/authorize` 8→5、`exchangeCode` 9→6、`checkSession` 6→3。無陳舊性（不加快取）。
- 風險：極低；注意 `row?.value ?? '0'` 的預設值語意要保留。
- 測試：既有 `consents-rpc.test.ts`、`authorize.test.ts` 加往返數斷言；加「文件版本不存在」案例。
- 優先：P0。

### P0-4 `clients` 讀取記憶
- 位置：`rpc/index.ts:353-361`（`run`）、`:375`（audiences）、`:509`（requiredDocuments）、`passkeys.ts:97-102`、`authorize.ts:34-40`。
- 提案：`getClient(env, id)` 以 isolate Map＋30–60 秒 TTL，一次載入 `{is_active, consent_document, allowed_origins, google/apple_audiences}`；`patchClient`（`admin.ts:173`）後清本 isolate。`redirect_uris` **不放進快取**（`authorize` 是人互動的低頻路徑，保持即時讀；且與 `authorize` 其他讀取併 batch，見 P0-5）。
- 節省：每個 RPC −1 往返（`getStaffScopes` 3→2、`getSchoolStatuses` 3→2；`exchangeCode` 9→7→與 P0-3 疊加後 4）。
- 風險：停用某產品（`is_active=0`）、或移除 `allowed_origins` 的來源，在**其他 isolate** 最久延遲 TTL 才生效。停用產品是罕見的管理動作；`allowed_origins` 移除是安全相關（passkey 來源），TTL 取 30 秒。→ **Q4/Q6 一併列**。
- 測試：單元測試 TTL／清除；既有 `rpc.test.ts`、`passkeys-ror.test.ts` 重跑；新增「patchClient 後同 isolate 立即生效」。
- 優先：P0。

### P0-5 登入／授權／換 code 的寫入併 batch
- 位置：`signin.ts:35-43,47-56`、`sessions.ts:37-54`、`routes/auth.ts:74-82`、`authorize.ts:59-90,100-139`、`audit.ts`。
- 提案：
  - 登入：`passwordSignIn` 只讀＋驗證；`startSession` 一個 `db.batch([UPDATE last_login_at, INSERT audit, INSERT auth_sessions])`。登入 4→2（`findLiveByEmail`＋batch）。
  - `/authorize`：`readSession`（1，已 JOIN users）＋一個 batch：`clients`（redirect_uris／is_active／consent_document）、使用者存活旗標（已由 `readSession` 的 JOIN 知道，可省）、terms／consents（P0-3 的 SQL）；之後 DO put；audit `waitUntil`。8→3。
  - `exchangeCode`：DO take → batch（`users` 列、`clients`（P0-4）、`touchProduct` upsert、audit、terms SQL）＝1 次。9→3（含 DO 另計）。
  - audit 分級：**安全關鍵**（鎖定／解鎖／授權變更／條款發布／管理員動作）與其動作同一個 batch（原子）；**資訊性**（`auth.login`、`code_issued`、`code_exchanged`、`login_failed`）用 `executionCtx.waitUntil`（Hono 的 `c.executionCtx`、RPC 的 `this.ctx`）。
- 節省：整條 SSO 21→約 8 往返；延遲更明顯（序列往返是主要延遲）。D1 寫列不變（除 #10）。
- 風險：batch 內任一語句失敗會整批回滾——對登入是優點（不留半套）。`waitUntil` 的 audit 在 isolate 被回收時可能遺失（資訊性事件可接受；→ **Q7**）。`readSession` 的 `UPDATE last_seen_at` 每 5 分鐘一次，可併入同一批。
- 測試：`signin.test.ts`、`authorize.test.ts`、`session.test.ts`；斷言往返數（附錄 A）；加「audit 寫入失敗不影響登入」與「batch 失敗不留半個 session」。
- 優先：P0。

### P0-6 `/me` 雙重中介層（正確性＋成本）
- 位置：`routes/me.ts:59-60`。Hono 的 `/me/*` 也命中 `/me`，所以 `requireSession`、`userLimit` 對 `GET /me` 各跑兩次。
- 現況【量測】：`/me` 5 次往返（預期 4），**且 `userLimit` 對這條路徑雙倍扣**（讀取 60／分鐘實際只有 30）。
- 提案：只留 `.use('/me/*', …)` 並確認 `/me` 被涵蓋（Hono 行為見測試），或把 `/me` 單獨註冊後從 `/me/*` 排除；擇一，加測試鎖住「單次執行」。
- 節省：每次 `/me` −1 往返、−1 限流呼叫，帳號中心首頁每次載入。
- 風險：低；注意修好後限流實際上限變成名義上的 60，**行為變寬鬆**，確認可接受。
- 測試：`me.test.ts` 加「`GET /me` 的 `readSession` 只執行一次」（用 D1 spy）、「第 31 次讀取不被誤擋」。
- 優先：P0。

### P0-7 `clearFailures` 無條件 KV delete
- 位置：`signin.ts:86`、`limits.ts:37-49`。
- 提案：`assertNotLockedOut` 回傳讀到的計數；成功登入時僅在 `count > 0` 才 `delete`。`resetPassword`（`accounts.ts:147`）同理（那裡需要讀一次，可只在存在時 delete；或維持，因為頻率極低）。
- 節省：每次密碼登入 −1 次 KV 寫入。
- 風險：無（讀寫之間的競態僅導致多留一個即將過期的計數，與現況「KV 非原子」相同）。
- 測試：`limits.test.ts`、`signin.test.ts`：無失敗記錄時登入不呼叫 KV delete；有失敗記錄時會刪。
- 優先：P0。

### P0-8 `minify: true`
- 位置：`api/wrangler.jsonc`（UniBooks、UniCou 同理，需各自驗證其測試與 Sentry source map）。
- 節省【量測】：UniAuth 1.85 MB→1.04 MB（gzip 330→253 KB）。載入／評估成本降低（冷啟動 CPU 的實際毫秒未量）。
- 風險：低；觀察到的錯誤堆疊依賴 source map（已因 observability 啟用而上傳）。
- 測試：`npm run check`；部署到預覽環境跑冒煙測試。
- 優先：P0。

### P0-9 `_headers`：帶雜湊資源 `immutable`
見 §3.5 問題 A。位置 `web/public/_headers`（及 admin 合併規則）；節省：每個頁面載入少數個條件式驗證往返（免費，但是延遲）；風險：detach 順序寫反會無效（**文件明說**），要有 `verify-dist` 斷言。測試：`web/scripts/verify-dist.mjs` 加對 `_headers` 內容的檢查；`wrangler dev` 用 `curl -I` 實測回應 header（**實測只列在測試策略，沒有跑過**）。優先 P0。

### P1-1 UniBooks school mirror：版本沒變就不寫、不打 RPC

> **（`school_rev` 併入 `users.standing_version`，見 [11-standing-sync.md](11-standing-sync.md) S10；不另建 `school_rev` 欄位與 migration）**：下方提案 1 的「`school_rev`」一律讀作 `standing_version`，其餘（寫入閘門、`ON CONFLICT … WHERE` 不變不寫、`PROBE_TTL` 放寬或移除）由 11 §7.1 實作。
- 位置：UniBooks `schoolData.ts:75-154,163-173,186-281`、`users.ts:198-203`、`queues/uniauthEvents.ts:80-90`。
- 現況：每次 `/me`（3 秒合併）→ `getSchoolStatus` RPC（UniAuth 6 往返）→ `syncSchoolMirror` 批次：每個驗證 1–2 句、每個宣告 1 句、另 2–3 句（`NOT IN`、`prompted`），其中 `INSERT … ON CONFLICT DO UPDATE` **即使內容相同也算寫列**（含索引列）；再多一次 `SELECT school_prompted_at`（`users.ts:203`）。`probeSchoolMirror` 另外每 60 秒（每使用者每 isolate）打一次 `getSchoolStatuses`＋本地一次 `json_each` 比對。
- 提案：
  1. UniAuth 在 `getStanding` 與 `getSchoolStatuses` 回 `schoolRev`（單調：使用者學校資料任何寫入皆 `school_rev = school_rev + 1`，需 migration 加 `users.school_rev`；或以現有 `max(updated_at)` 近似）。UniBooks 把 `school_rev` 存在本地 `users`（已是每請求讀的那一列，**免費**），**相同就不呼叫 `getSchoolStatus`、不寫**。
  2. `/me` 的「立即看到在 UniAuth 頁面確認的學校 e-mail」需求（`schoolData.ts:160` 註解）→ 事件已覆蓋（`school.verified` 等），再加前端 `?fresh=1` 提示時才強制 RPC。→ **Q5**。
  3. 就算保留現行同步，在 `ON CONFLICT … DO UPDATE SET … WHERE <欄位 IS NOT excluded.欄位 …>` 加條件，讓未變更的列**不寫**。
  4. `PROBE_TTL_MS` 60 秒→5–10 分鐘（事件是主要路徑，probe 只是漏事件的保險）。
  5. 刪 `users.ts:203` 的額外 `SELECT`：`syncSchoolMirror` 已知 `promptedAt`，回傳它。
- 節省：無變更時每次 `/me` −1 RPC（−6 UniAuth 往返）、−(≥1) 寫列；列表頁 probe RPC 頻率 ÷5–10。
- 風險：schema 變更（兩邊）；若漏一個 bump 寫入點會造成「看不到更新」——所以要有「`school_rev` 在所有寫入點都遞增」的測試（可列舉 `school-verification.ts`、`school-review.ts`、`merge.ts`、`profile.ts` 的刪帳號）。
- 測試：UniBooks 的 `school*.test`；UniAuth 加 rev 遞增測試；附錄 A 計數。
- 優先：P1。

### P1-2 事件消費者：冪等／忽略型別跳過 KV 去重
見 §3.4。位置：UniBooks `queues/uniauthEvents.ts:27-44`、UniCou `queues/uniauthEvents.ts`。節省：每則事件 −1 KV 讀、−1 KV 寫（寫 $5／百萬）。風險：`staff.changed`、`account.locked`、`school.*` 本就冪等；`account.deleted`／`merged` 保留去重。測試：既有事件測試 + 「consent.changed 不碰 KV」。優先 P1（小）。

### P1-3 `audit_events` 索引與冗餘 audit

> **migration 編號改為 0013_audit_index（歷史名稱，已併入 `0001_init.sql`）**（`0011` 已留給 `standing_version`、`0012` 留給處分，見 [11](11-standing-sync.md) S12；舊文寫 `0011` 與 T13 的 `0012` 都撞號，以此處與 11 為準）。審計完整度已決定（決定表 Q7）。
見 #10。位置：新 migration `0011`：`DROP INDEX ix_audit_action`（【EXPLAIN】無查詢使用；`queryAudit` 的 `action LIKE` 走 `ix_audit_at`）。合併 `auth.code_issued`／`auth.code_exchanged`／`auth.login`：SSO 一次寫 3 筆（每筆 1 列＋PK 自動索引＋4 個二級索引＝6 寫列，刪索引後 5）→ 若只留 `auth.login`（`detail.client` 帶產品）＝1 筆。**（合併已於 2026-12-28 完成：只寫 `auth.login`，產品在 `client_id` 欄。）** → **審計完整度屬政策題（Q7）**：隱私文件寫「audit 保留 365 天」，內容範圍沒有規定到這個細度，但管理員看「這個人何時授權給哪個產品」可能有價值。節省：每次 SSO 約 18→5～14 寫列。風險：索引刪除可逆；移除 audit 種類要使用者同意。優先 P1。

### P1-4 `/me/overview` 單一請求與 `getSchoolView` N+1
見 §3.5-E。位置：`routes/me.ts`、`profile.ts:93`、`school-verification.ts:227-243`、`web/src/scripts/home.ts:155-228`。`getSchoolView` 對每個學校 id 循序 `getSchool`（N+1）→ 一次 `WHERE id IN (...)`。優先 P1。

### P1-5 `/config`、`/schools` 建置期內嵌／Cache API
見 §3.5 B、C。優先 P1。

### P1-6 `sweepOrphans` N+1＋全表掃描、`searchUsers` 全表掃描
見 §3.6、§3.7。優先 P1。

### P1-7 UniBooks 本地投影（零 RPC 路徑）
見 §5 選項 C 與 [11-standing-sync.md](11-standing-sync.md)（**已採用**）。優先 P1（政策已決定）。

### P2（小或先量測）
- `loadGrants` 兩次循序→1 次（`staff.ts:115-134`）；`adminMe` 重用 `c.get('staff')`；`getUserDetail`／`listTerms`／`listStudentIdRequests` 改 `db.batch`；`getSchoolStatus` 免第二次讀 `users`。
- `drainOutbox`：`DELETE` 只在每日 cron、`sendBatch`＋單一 `DELETE … IN`。
- `@simplewebauthn/server` 動態 import；量測啟動 CPU。
- `limits.cpu_ms`、`head_sampling_rate`、Smart Placement、D1 replication：先量再決定。
- 郵件佇列：每封成功寄出 1 次 `mail_sent` 寫入（`mail/queue.ts:71-77`）＋重試時 1 次讀。這是防重寄的帳務，**保留**（寄信成本遠大於它）；`max_batch_size 10`／`max_batch_timeout 0` 對郵件合理。
- `/.well-known/webauthn`、`/sso/schools` 的 Cache API。
- UniBooks 本地 `resolveUser` 的 `users` 讀：每請求 1 次，**刻意即時**（停權立即生效）。若要降，可加 5–10 秒 isolate 微快取，代價＝本地停權延遲同秒數；**不建議**，除非流量真的要求（→ Q1）。

## 5. UniBooks「standing」資料流：選項與陳舊性

目標：非員工與員工的每個已驗證請求，盡量不打 UniAuth。以下「陳舊性」＝事件遺失或延遲時，**多久之後**請求才會反映變化。

| 選項 | 每請求 RPC | 鎖定生效延遲 | 員工撤銷延遲 | 新授權延遲 | 條款改版延遲 | 實作量 |
| --- | --- | --- | --- | --- | --- | --- |
| **0 現況** | 非員工 1＋（每分鐘 1 次 `checkSession`）；員工 0（命中時） | ≤60 秒（每 isolate；事件只清單一 isolate） | ≤60 秒 | **即時**（否定不快取） | 即時（「過期」不快取） | — |
| **A** 否定快取＋`getStanding` 合併＋in-flight 合併（P0-1/2） | 每使用者每 isolate 每分鐘 ≤1（含全部） | ≤60 秒 | ≤60 秒 | ≤60 秒 | ≤60 秒（「過期」建議仍不快取→即時） | 小 |
| **B** A＋Cache API（每 colo 共享，key＝`standing:<product>:<userId>`，TTL 30–60 秒） | ÷（同 colo 內 isolate 數） | ≤TTL | ≤TTL | ≤TTL | ≤TTL | 小；Cache API 呼叫是否算 subrequest 未驗證 |
| **C 本地投影**（建議） | **0**（穩態）；背景重驗 1 次／使用者／TTL（`waitUntil`，stale-while-revalidate），**所有 isolate 共用一份**（存在 D1） | 事件遞送時間（Queue `max_batch_timeout` 5 秒＋處理）；事件遺失時 ≤背景重驗 TTL（建議 5 分鐘） | 同上 | 同上（或登入／refresh 時強制重驗＝即時） | 事件或 refresh | 中：UniBooks `users` 加 `uniauth_standing`、`staff_json`、`standing_checked_at` 欄；事件消費者寫入；`resolveUser` 已讀的那一列直接帶出，**免費** |
| **D** access token 帶簽章的 standing claim | 0 | ≤token 壽命（15 分鐘）＋需另加撤銷表 | ≤15 分鐘 | ≤15 分鐘 | ≤15 分鐘 | 中；**不建議單獨用**（撤銷延遲拉長 15 倍），除非縮短到 5 分鐘（refresh 次數×3） |

為什麼不用 KV：KV 最終一致（跨區傳播至多約 60 秒，且 `get` 的 `cacheTtl` 最小 60 秒）、每請求 1 次 KV 讀（$0.50／百萬，不比 RPC 的 CPU 便宜多少）、而且要讓產品直接讀 UniAuth 的 KV 命名空間，破壞「產品只透過 RPC 取得 UniAuth 狀態」的邊界。**不建議。**

選項 C 的關鍵優點（也是採納它的理由）：目前事件只清掉**消費訊息的那個 isolate** 的記憶體；改成事件**寫進 D1 同一列**之後，**所有 isolate 同時生效**，撤銷延遲從「TTL（60 秒）」變成「Queue 遞送時間（數秒）」，**比現況更快**且 RPC 更少。失敗模式：事件遺失（Queue 會重試 5 次＋DLQ；UniAuth 側 outbox cron 最多 7 天補送）→ 以「背景重驗 TTL」為下限。fail-open／fail-closed：背景重驗失敗時**保留上一個已知的鎖定／員工狀態**（不降級也不升級），這比現況（RPC 失敗＝員工權限歸零、鎖定放行）更一致。

建議路線：**先做 A（P0，數天，零 schema），再做 C（P1，需 Q1–Q4 答案）**；D、B 不做。

> **（已決定，見頂部決定表）直接做 C，跳過 A**：A 的否定快取與 `getStanding` 當 per-request 快取是 C 的過渡品，且仍每分鐘每 isolate 打一次 RPC；C 的請求路徑是 0 RPC。完整設計（含亂序處理、`standing_version`、事件快照、遷移與回滾）在 [11-standing-sync.md](11-standing-sync.md)。因此 T5、T8 與 P0-1 不做，見 §9 與 §4 的標註。

## 6. 索引與 D1 列數：什麼值得、什麼不值得

| 項目 | 【EXPLAIN】 | 動作 | 理由 |
| --- | --- | --- | --- |
| `audit_events.ix_audit_action` | 沒有任何查詢使用 | **刪** | 每筆 audit 少 1 寫列 |
| `student_id_requests.image_key` | `sweepOrphans` 全掃 | **加部分索引 `WHERE image_key IS NOT NULL`**，或改單一 `json_each` 查詢 | 索引只含有圖的列，量小 |
| `one_time_tokens.expires_at`、`auth_sessions.expires_at`、`mail_sent.sent_at`、`merge_requests.updated_at` | 每日清理全掃 | **不加** | 索引寫成本 ≫ 每日掃描讀成本（§3.7 算術） |
| `users`（`searchUsers`） | 全掃 | 改查詢（前綴範圍＋UNION），**不加索引** | 沿用 `ux_users_email`／`ux_users_username` |
| `school_verifications(region_code, created_at)` | 走 `ix_school_verifications_expiry` 全掃＋temp B-tree | 暫不加（量小） | 審核量成長再看 |
| `event_outbox` | `ORDER BY created_at` 掃描＋排序 | 不加 | 表通常為空 |
| `getSchoolStatus`、`getSchoolStatuses`、`loadGrants`、`readSession`、`findLiveByEmail`、`user_products` 收件者 | 皆走索引 | — | 已良好 |

另：`audit_events`、`auth_sessions` 的 `TEXT PRIMARY KEY` 會產生獨立自動索引（每次 INSERT 多 1 寫列）；改成 `WITHOUT ROWID` 要重建表，**不值得**（P3）。

## 7. 其他位置的小發現

- `getSchoolStatus` 第 4 個查詢（`:215`）重讀 `users`（只為 `school_prompted_at`）：把該欄加進 `COLUMNS` 或與 `findById` 合併（−1）。
- `getSchoolStatuses` 每 90 人 2 個查詢並行：已合理。
- `rpc/index.ts:499-503` `acceptConsents` 先讀使用者存活再迴圈 `acceptConsent`（每份文件 `currentVersion`＋`INSERT`，最多 3 份）：可併 batch（P2）。
- 事件 `staff.changed` 在 `grantRole`／`revokeGrant` 之後才發，已是最少扇出。

## 8. 測試策略（共通）

1. **往返數回歸測試**：把附錄 A 的 spy 做成 `api/test/helpers.ts` 的 `countD1(fn)`，在各優化任務的測試中斷言**上限**（例如 `expect(d1).toBeLessThanOrEqual(3)`）。這讓日後有人加一個查詢會立即失敗。
2. **等價性**：`getStanding` 與舊的 `checkSession`／`getStaffScopes` 做逐欄比較（同一份 fixture）。
3. **安全不退化**：既有 `hardening.test.ts`、`staff.test.ts`、`session.test.ts`、`events.test.ts` 必須全綠；新增「鎖定後 N 秒內被拒」的時間測試（用 fake timers 推進 TTL）。
4. **UniBooks 端**：以假的 `env.AUTH` 計 RPC 次數（`vi.fn`），斷言「第二個請求不再呼叫」「事件清除後下一個請求呼叫一次」「RPC 丟例外不快取」。
5. **靜態資源**：`wrangler dev` 起來後 `curl -I /account/_astro/<hash>.js` 檢查 header（未跑）。

## 9. 分階段實作計畫（可分給不同 agent；列出檔案歸屬避免重疊）

**階段 1（P0，彼此獨立，可平行）**

| 任務 | 內容 | 檔案（獨占） |
| --- | --- | --- |
| T1 | `missingConsents` 單一 SQL（P0-3）＋`getSchoolStatus` 免重讀 users | UniAuth `api/src/services/consents.ts`、`services/school-verification.ts`（僅 `getSchoolStatus`）；對應測試 |
| T2 | `getClient` isolate 記憶（P0-4） | UniAuth `api/src/rpc/index.ts`（`run`、`audiences`、`requiredDocuments`）、`services/passkeys.ts`（`allowedOrigins`）、`services/admin.ts`（`patchClient` 清快取）；新檔 `services/clients.ts` |
| T3 | 登入／授權／換 code 併 batch、audit 分級（P0-5）＋`clearFailures` 條件式（P0-7） | UniAuth `services/signin.ts`、`sessions.ts`、`authorize.ts`、`audit.ts`、`limits.ts`、`routes/auth.ts`；**與 T1 相依 `missingConsents` 新簽章**，建議 T1 先合併 |
| T4 | `/me` 雙重中介層修正（P0-6）＋`/admin/me` 重載 grants＋`loadGrants` 1 往返 | UniAuth `routes/me.ts`、`middleware/admin.ts`、`services/staff.ts`（`loadGrants`、`adminMe`） |
| ~~T5~~ | ~~UniBooks 否定快取＋in-flight 合併（P0-1）~~ **不做，被 [11](11-standing-sync.md) 取代** | — |
| T6 | 靜態資源 `_headers`、`minify`（P0-8/9） | `web/public/_headers`、`web/scripts/verify-dist.mjs`、`admin` 合併腳本（根 `package.json` 的 `merge:admin`）、三個 `wrangler.jsonc` 的 `minify` |

**階段 2（P0/P1，依賴階段 1）**

| 任務 | 內容 | 檔案 |
| --- | --- | --- |
| T7 | `getStanding` RPC（P0-2）＋`docs/02-rpc-api.md` 更新 **（已併入 [11](11-standing-sync.md) 的 U1／U3）** | UniAuth `rpc/index.ts`（新方法）、`rpc/types.ts`、`services/standing.ts`（新）、`docs/02-rpc-api.md`；**與 T2/T3 的 `rpc/index.ts` 修改有衝突，須在 T2 合併後開始** |
| T8 | UniBooks 改用 `getStanding`（A）＋事件消費者跳過 KV（P1-2） **（改為 [11](11-standing-sync.md) 的 B1–B3；UniCou 部分為 C1–C3）** | UniBooks `uniauthStanding.ts`、`staffAuthority.ts`、`middleware/auth.ts`、`queues/uniauthEvents.ts`；UniCou `queues/uniauthEvents.ts` |
| T9 | audit：刪 `ix_audit_action` migration **0013**、合併冗餘 audit（P1-3，Q7 已決定） | UniAuth `db/migrations/0013_*.sql`、`services/audit.ts`、`authorize.ts`（與 T3 衝突，T3 先） |
| T10 | `/me/overview`、`getSchoolView` N+1、`web` 首頁改 1 請求（P1-4） | UniAuth `routes/me.ts`、`profile.ts`、`services/school-verification.ts`（`getSchoolView`）、`web/src/scripts/home.ts`；**與 T4 同檔 `routes/me.ts`，T4 先** |
| T11 | `/config` 建置期內嵌／Cache API，`/schools`（P1-5） | `web/src/scripts/shell.ts`、`web/src/lib/api.ts`、`web/astro.config.mjs`／Layout、UniAuth `routes/config.ts`、`routes/sso.ts` |
| T12 | `sweepOrphans`、`searchUsers`、admin batch（P1-6） | UniAuth `services/school-review.ts`（`sweepOrphans`）、`services/admin.ts`（`searchUsers`、`getUserDetail`、`listTerms`；與 T2 同檔，T2 先）、`routes/admin.ts` |

**階段 3（P1，需政策決定與 schema）**

| 任務 | 內容 | 檔案 |
| --- | --- | --- |
| ~~T13~~ | ~~UniAuth `school_rev`~~ **併入 `standing_version`（[11](11-standing-sync.md) U1，用 trigger，不必逐一修改寫入點）** | — |
| T14 | UniBooks 本地投影（選項 C）＋mirror「沒變不寫」（P1-1 後半、P1-7） **（即 [11](11-standing-sync.md) B1–B3，migration `0015_ua_standing`）** | UniBooks `server/src/db/migrations/*`、`services/accounts/schoolData.ts`、`staffAuthority.ts`、`uniauthStanding.ts`、`queues/uniauthEvents.ts`、`middleware/auth.ts`、`users.ts` |
| T15 | UniCou 接 UniAuth 時採用 C（不複製每請求 RPC） **（即 [11](11-standing-sync.md) C1–C3，migration `0003_ua_standing`）** | UniCou（等其 `AUTH_BACKEND` 切換任務） |

**階段 4（P2，量測後再決定）**：`@simplewebauthn` 動態 import、`limits.cpu_ms`、observability 取樣、Smart Placement、D1 replication、outbox cron 小調、`/.well-known/webauthn` Cache API。

衝突警示：`rpc/index.ts`（T2、T3 的 `run`／`audiences`，T7）、`routes/me.ts`（T4、T10）、`services/admin.ts`（T2、T12）、`authorize.ts`（T3、T9）。同一時間只讓一個 agent 持有。

## 10. 要使用者決定的政策題（陳舊性 vs 成本）

> **已由 Claude 代為決定（2026-12-11，使用者可推翻）**，答案見頂部決定表；以下為原題目與選項，保留供推翻時參考。

1. **Q1 鎖定帳號多久內必須在產品生效？** 現況實際 ≤60 秒（isolate 快取）。選項 A 維持 60 秒；選項 C 變成事件遞送時間（數秒）、事件遺失時 ≤5 分鐘（可調）。UniBooks 的本地 `is_banned` 已刪（C7：改為 UniAuth ban 處分，走 60 秒／事件路徑）；仍有產品本地停權的 UniCou 維持**即時**（每請求讀本地 D1），除非另行決定。
2. **Q2 新授權員工權限可以延後多久？** 現況即時（但代價是每請求一次 RPC）。建議 ≤60 秒（登入／refresh 時強制重驗＝即時，所以實際人感受不到）。
3. **Q3 「條款過期」的答案可以快取嗎？** 現況**不快取**（接受條款後下一個請求即解鎖，這個體驗很重要）。建議維持不快取「過期」、只快取「ok」（本計畫預設如此）；「ok」可延後 ≤TTL 才發現新條款。
4. **Q4 UniAuth 故障時 fail-open 還是 fail-closed？** 已決定（2026-12-14）：fail open 上限 6 小時（與 `docs/02` 的 `CHECK_GRACE` 一致），超過即拒絕 refresh、需重新登入；UniCou、UniBooks 皆如此實作。
5. **Q5 在 UniAuth 頁面確認學校 e-mail 後，UniBooks `/me` 是否可以等事件（數秒）而不是同步再問 UniAuth？** 可改成「事件為主、`?fresh=1` 為輔」。
6. **Q6 可觀測性取樣率與 `allowed_origins` 移除的生效延遲**（0.1–0.25 取樣？30 秒 client 快取可接受？）。
7. **Q7 audit 完整度**：資訊性 audit 可否 `waitUntil`（偶爾遺失）？`code_issued`／`code_exchanged` 是否可併入單筆 `auth.login`？
8. **Q8 是否接受「`/me` 限流實際放寬為名義值」**（修 P0-6 的副作用）。

## 11. 未量測／假設（請當作待驗證）

- 沒有真實流量，所有每日／每月數字是示範；
- UniBooks 側未實測，只用讀碼；
- 跨 Worker RPC 的 CPU、延遲（毫秒）、冷啟動、PBKDF2 的 CPU 毫秒皆未量；
- D1 價格、KV 價格、Queues、DO 價格來自記憶；Workers 請求／CPU 價格與 service-binding 計費來自本次抓取的官方頁（§0.2）；
- Cache API／KV／D1 是否都算 subrequest 上限、Smart Placement 與 RPC 的交互、Worker 回應的 `s-maxage` 是否進邊緣快取、D1 replication 狀態皆**未驗證**；
- `EXPLAIN` 在空資料、無統計的本機 sqlite 上做，D1 真正的查詢計畫可能不同；
- UniBooks 的 `observability` 設定（`wrangler.jsonc:134` 起）與其他 cron（每 6 小時、每 30 分鐘、每日）的成本沒有逐項審計。

## 附錄 A：量測方法（可重現）

暫時性測試檔（不提交，量完即刪），放在 `api/test/` 下用 `npx vitest run <檔名>` 執行（vitest-pool-workers，輸出需用 `throw new Error(結果)` 才會顯示在終端）：

```ts
import { env } from 'cloudflare:workers';
const db = env.UNIAUTH_DB as any;
const stmt = Object.getPrototypeOf(db.prepare('SELECT 1'));
let n = { d1: 0, batch: 0, kvGet: 0, kvPut: 0, kvDel: 0 };
for (const m of ['first', 'all', 'run', 'raw']) {
  const orig = stmt[m];
  stmt[m] = function (...a: unknown[]) { n.d1++; return orig.apply(this, a); }; // 每次 = 1 次往返
}
const ob = Object.getPrototypeOf(db).batch;
Object.getPrototypeOf(db).batch = function (...a: unknown[]) { n.batch++; return ob.apply(this, a); }; // batch = 1 次往返
const kv = env.UNIAUTH_KV as any;
for (const [m, k] of [['get', 'kvGet'], ['put', 'kvPut'], ['delete', 'kvDel']] as const) {
  const o = kv[m].bind(kv); kv[m] = (...a: unknown[]) => { (n as any)[k]++; return o(...a); };
}
// 每個情境前歸零計數、之後記錄：login → POST /authorize → books().exchangeCode / checkSession /
// getStaffScopes / getSchoolStatus / getSchoolStatuses → GET /me、/me/*、/config、/schools、/admin/*
```

情境用 `test/helpers.ts` 的 `seedUser`、`login`、`registerRedirect`、`acceptAll`、`pkce`、`books()`；員工情境以 `UPDATE users SET is_platform_admin = 1`。bundle 量測：`npx wrangler deploy --dry-run [--minify] --outdir <目錄>`，再看 `index.js`（及 gzip 大小）。`EXPLAIN`：`for f in src/db/migrations/*.sql; do sqlite3 x.db < $f; done` 後 `EXPLAIN QUERY PLAN <SQL>`。
