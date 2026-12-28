# 效能變更紀錄（docs/09 的 P0 子集，`api/src` 內）

> 範圍：只動 `api/src` 與 `api/test`。每項是一個獨立 commit（訊息有細節）。往返數由 `api/test/perf-budget.test.ts` 鎖住：每個單獨 await 的查詢算 1（`db`）、`runBatch`（一個 BEGIN…COMMIT）算 1（`batch`）、KV `get/put/delete` 分開計；不含限流 binding、Durable Object、Turnstile、Queue。**界線是上限**：變便宜就在同一個 commit 調低，變貴要在 commit 說明並調高。

## 前後數字（miniflare 量測，非員工、無學校資料的使用者）

| 路徑 | 之前資料庫往返 | 之後資料庫往返 | 之前 KV | 之後 KV | 主要來源 |
| --- | --- | --- | --- | --- | --- |
| `POST /auth/login`（密碼） | 4 | **2**（1 讀＋1 batch） | get 1、delete 1 | get 1、delete **0** | #5、#4 |
| `POST /authorize` | 8 | **4** | — | — | #1、移除 `requireLiveUser` |
| RPC `exchangeCode` | 9 | **3**（clients 守門、users、1 batch） | — | — | #1、#2、visit batch |
| RPC `checkSession`（ok） | 6 | **2**（clients 守門＋1 batch） | — | — | #1、batch |
| `GET /me` | 5 | **4** | — | — | #3 |
| `GET /admin/me` | 6 | **3** | — | — | #6 |
| RPC `getStaffScopes` | 3 | **2** | — | — | #6（`loadGrants` 一個 batch） |
| RPC `getSchoolStatus` | 6 | **2** | — | — | 一個 batch、users 只讀一次 |

「之前」是 docs/09 §2 的值，在 commit `aa4a3a1`（預算測試的基準版）重新量到相同數字。

## 各項

1. **`missingConsents` 一條 SQL**（`services/consents.ts`）。`platform_settings` 的目前版本（無設定列視為 `'0'`）與使用者是否持有該版本一次查完；順序、重複文件、缺列語意與舊迴圈相同（`test/consents-missing.test.ts` 在舊程式上也通過）。另外輸出 `missingConsentsStatement`／`missingFromRows`，讓呼叫端把它放進自己的 batch。
2. **`clients` 列每次 RPC 呼叫只讀一次**（新檔 `services/clients.ts`；`rpc/index.ts` 的 `run()` 把整列交給方法）。`exchangeCode`、`audiences`、`requiredDocuments`、passkey 的 `allowed_origins` 檢查都用這一列。只在**單次呼叫內**共用，**不跨呼叫快取**，所以停用產品或改 `allowed_origins` 對下一次呼叫立即生效（`test/client-memo.test.ts` 鎖住「每次呼叫讀 clients 一次」與停用立即生效）。docs/09 P0-4 的「isolate 內 30–60 秒快取」**沒有做**：那會延後停用與來源移除，是政策題（Q4/Q6）。
3. **`GET /me` 中介層只跑一次**（`routes/me.ts`）。**行為變更：** `/me` 的讀取限流實際為 30／分鐘（每次 `GET /me` 扣兩個），現在是文件寫的 60／分鐘；`PATCH /me` 的寫入限流同樣不再雙扣。`test/me-middleware.test.ts` 在舊程式失敗、新程式通過。
4. **成功登入時沒有失敗計數就不做 KV delete**（`limits.ts`、`signin.ts`、`idsignin.ts` 的 rebind、`profile.ts` 的 `verifyOwnPassword`）。`assertNotLockedOut` 回傳已讀到的計數，只有 `> 0` 才 `clearFailures`，沒有多讀。`resetPassword`（`accounts.ts`）維持無條件 delete：它前面沒有讀，多一次讀的成本不低於 delete。注意：KV 讀可能略舊，另一個邊緣剛寫入的失敗計數可能讓成功登入漏刪，留下 15 分鐘內過期的計數；計數器本來就不是原子的。
5. **登入寫入一個 batch**（`signin.ts`、`sessions.ts`、`audit.ts`、`routes/auth.ts`）。`last_login_at`、`auth.login` audit、`auth_sessions` 新增在同一個 `db.batch`（hosted 路由：密碼、Google、Apple、rebind、passkey、第二因素）；產品 RPC 的登入（沒有 session）把 last_login＋audit 併成一個 batch。**行為變更：** batch 是交易，audit 寫入失敗現在會讓登入失敗，且不留 session、不更新 `last_login_at`（`test/signin-batch.test.ts` 用 trigger 驗證）。audit 保持同步。**未改：** 學校 SSO callback（`services/sso.ts`）仍分步寫入。
6. **`/admin/me` 不重載 grants**（`services/staff.ts`、`routes/admin.ts`），且 `loadGrants` 的兩個循序讀改成一個 `db.batch`（帳號不存活時角色列被忽略，答案相同）。每個 `/admin/*` 請求與 `getStaffScopes`／`checkStaff` 都受益。
7. **其他 P0（只動 `api/src`、無政策決定）：**
   - `recordProductVisit`（`services/authorize.ts`）：`user_products` upsert、登入的 audit（`auth.code_exchanged` 已於 2026-12-28 併入 `auth.login`，docs/09 Q7）、缺少條款查詢同一個 batch；`exchangeCode` 與四個 RPC 登入（`signInWithPassword`、`signInWithPasskey`、`signInWithIdToken`、`rebind`）使用。audit 仍同步、與 visit 同一交易。`test/product-visit.test.ts`。
   - `/authorize` 移除 `requireLiveUser`：`readSession` 在同一請求已 JOIN `users` 要求 `is_active = 1 AND deleted_at IS NULL`。
   - `checkSession`：帳號列與條款檢查一個 batch。
   - `getSchoolStatus`：users 列（存在與 `school_prompted_at`）只讀一次，四個讀取一個 batch。

## Standing 鏡像（docs/11 的 UniAuth 端，2026-12-11）

| 路徑 | 之前 | 之後 |
| --- | --- | --- |
| 產品請求路徑取得 standing（`checkSession`＋`getStaffScopes`＋`getSchoolStatus`＋條款） | 3-4 次 RPC、各 1 趟資料庫 | `getStanding` 1 次 RPC、**1 趟 `runBatch`**（`perf-budget` 的 `getStanding: c(0,1)`）；消費端改為鏡像後請求路徑零 RPC |
| 登入結果（`exchangeCode`、`signInWith*`） | visit batch 後各產品再問 | `ExchangeResult.standing` 的 standing 語句**併入同一個 visit batch**（往返數不變；預算沒有提高） |
| 寫入類 RPC 的回應 | 只回 `missing` 等 | 附 `standing`（`withStanding`：寫入後多 1 趟 batch 讀快照，S9 的取捨）|
| 事件 | 無快照；產品收到後再問 | `publishEvent` 讀一次快照（1 趟 batch）再依產品過濾；一個動作對所有產品共用一個 eventId |
| `audit_events` | 另有 `ix_audit_action` | 0013 刪除（寫入放大、沒有查詢使用） |

**行為變更：** 平台制裁（ban／suspension／security_lock）在登入當下拒絕並回 `auth.errAccountRestricted`；正式環境員工在有 passkey 前角色休眠；員工不能刪最後一把 passkey；`consent.changed` 多 `publishedAt`；制裁到期不發事件。

**驗證（本機 vitest Workers／Postgres 16，見 [11](11-standing-sync.md) §14）：** 觸發器（plpgsql）含 `UPDATE OF … WHEN`、同表更新皆可用且不遞迴；batch 內後面的語句看得到前面的寫入、失敗整批回滾；Queue 單則 128 KB 上限在本機**無法驗證**（本機佇列接受 200 KB），以 `test/events-standing.test.ts` 量測最大合理 payload（遠小於上限）作替代。

## Postgres 上的第二輪（2026-12-26）

Hyperdrive 按語句計費，`BEGIN`、`COMMIT` 也各算一句，所以這一輪同時數**語句**和**往返**。上面兩張表是當時的數字；現在的上限以 `perf-budget.test.ts` 與 `perf-account.test.ts` 為準。

**連線層**（`db/index.ts`）：
- `runBatch` 只有讀取時合成一句 `SELECT`，只有一句時直接送出，都不開交易；有寫入才是 `BEGIN`＋n＋`COMMIT`。
- 帶參數的語句原本要先問 Postgres 參數型別（多一趟）。現在參數以型別 `unknown` 直接送出，型別仍由 Postgres 從語句推出，結果與錯誤碼不變：每句、每個交易都是**一趟**（原本 2 趟與 9 趟）。`test/db-flights.test.ts` 在資料庫前放一個代理，數實際的來回次數。

| 路徑 | 之前語句 | 之後語句 |
| --- | --- | --- |
| `POST /auth/login`（密碼），測試／正式環境 | 6／8 | **2／2** |
| Google、passkey 登入（網頁，既有帳號） | 8 | **2** |
| `POST /authorize` | 4 | **2** |
| RPC `exchangeCode` | 13 | **2**（第一次使用該產品 3） |
| RPC `signInWithPassword`（正式環境） | 17 | **4** |
| RPC `checkSession`、`getStaffScopes`、`getProfiles`、`listSsoSchools` | 2 | **1** |
| RPC `getTerms`／`acceptConsents`（兩份） | 3／8 | **1／3** |
| `GET /me`／`GET /me/overview` | 4／8–11 | **1／3** |
| 註冊新地址 | 7 | **5** |
| 變更密碼 | 8 | **7**（3 趟） |
| 邀請 100 人 | 400（100 次 RPC） | **6**（`createInvites`，1 次 RPC） |
| 宣告學校 | 16 | **11** |
| `/admin/terms`／`/admin/student-id-requests/{id}` | 12／8 | **3／4** |

- **一句多寫**（`lib/oneWrite.ts`）：登入的各項寫入（`last_login_at`、audit、session、passkey 計數、產品使用紀錄）放在同一句的 CTE，全有或全無。各部分不能寫同一列，也讀不到彼此的寫入。
- **搭 session 的讀取**（`readSessionWith`、`requireSessionWith`）：路由自己要的欄位跟 session 同一句讀出，5 分鐘一次的 `last_seen_at` 更新也在這一句。
- **搭 `clients` 的讀取**（`readWithClient`）：產品的守門列與方法的第一次讀取同一句。仍是**每次呼叫都讀**，不跨呼叫快取。
- **索引**（migration `0011_audit_partial_indexes.sql`、`0012_users_unconfirmed.sql`，一張表一個檔，避免與登入互相死結；等鎖超過 5 秒就失敗，重跑即可）：見 [01](01-schema.md)。

**行為變更：**
- 變更密碼、移除密碼、變更 Email 與撤銷其他 session、audit 是同一個交易：audit 寫不進去就整個不生效（以前密碼已改、稽核遺失）。
- 確認新 Email 時，只有地址重複才回 `users.errEmailTaken`；其他資料庫錯誤是 500。
- 審核通過的多則事件只讀一次快照；中途當掉時可能重送其中幾則（同一個 `eventId`），不會遺失。

## 沒做（等設計或不在範圍）

- audit `waitUntil`：依指示等設計。
- `clients` 跨呼叫（isolate）快取：政策題，見上。
- `changePasswordForProduct`、`unbindSchoolVerification` 仍分步寫入：很少呼叫。
- `wrangler.jsonc`（`minify`）、`web/`、`admin/`：其他 agent。

## 驗證

`api` 下 `npm run check`（lint、typecheck、format:check、vitest）與 `wrangler deploy --dry-run` 皆通過。測試用 `api/.dev.vars` 暫時移開，跑完還原。
