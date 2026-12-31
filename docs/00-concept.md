# UniAuth 構想（CycleUni 帳號）

> 狀態：構想稿，尚未開發。依據 UniBooks（已上線）與 UniCou（當時尚未部署遠端資料庫）的現有程式與 SDD §22.15 整理。

## 1. 目標與範圍

- 一個 **CycleUni 帳號**，登入 UniBooks 與 UniCou（日後可擴充更多 Uni* 產品）。
- UniAuth 只管**身分與登入**：帳號、登入方式（密碼、Google、Apple、Passkey、校園 SSO）、工作階段驗證、稽核。
- 各產品自己的資料（課程內角色、通知偏好、課程、訂單）**留在各產品**；管理角色在 UniAuth（07），以 CycleUni `user_id` 關聯。

## 2. 架構：Service Binding RPC

「Worker 綁定」採 **Service Binding + `WorkerEntrypoint` RPC**，與 UniBooks 現有的 `ISBNNET` 相同做法。

```
UniBooks Worker ──binding AUTH──┐
                                ├─► UniAuth Worker（唯一擁有 Neon Postgres（經 Hyperdrive `UNIAUTH_DB`））
UniCou  Worker ──binding AUTH──┘        ├─ RPC：WorkerEntrypoint（給各產品後端）
                                        └─ HTTP：cycleuni.com/account（登入頁）、cycleuni.com/account/api/*（Hono API）
```

- **網域與路徑（已決定）**：Worker 以 Workers Route `cycleuni.com/account*` 掛在根網域下；頁面在 `/account/…`，API 一律在 `/account/api/*`（前端 Static Assets 與 API 同源，與 UniBooks／UniCou 的單一 Worker 做法一致，只有 `/account/api/*` 先跑 Worker）。
- **後端框架（已決定）**：Hono（與兩個產品相同），RPC 的 `WorkerEntrypoint` 與 HTTP 路由共用同一組 service 層。

- UniAuth 獨佔自己的資料庫（Neon Postgres，經 Hyperdrive）、KV、DO（限流、challenge）、Queue（寄信）。
- 各產品**不**直接連 UniAuth 的資料庫（也不拿它的連線字串）：共用資料庫會讓 schema 與 migration 的擁有權糾纏。
- RPC 只在登入、換票、refresh 時呼叫，**不在每個請求上呼叫**。

## 3. 登入流程

### 3.1 網頁（跨網域，不能共用 cookie）

`unibooks.app` 與 `unicou.app` 是不同 site，所以不靠共用 cookie 做 SSO。

1. 產品把使用者導向 `cycleuni.com/account/authorize?client_id=…&redirect_uri=…&code_challenge=…`（authorization code + **PKCE**）。
2. UniAuth 在自己的網域顯示登入頁（所有登入方式只在這裡實作一份），成功後帶 `code` 導回產品。
3. 產品後端經 service binding 呼叫 `AUTH.exchangeCode(code, verifier)`，取得 `{user, identity, auth_time}`。
4. 產品**發自己的本地 session**（沿用各自的 refresh-token 資料表與 cookie）。
5. 已在 UniAuth 登入的使用者，到第二個產品時 UniAuth 直接回 code，不再輸入密碼（SSO 效果）。

### 3.2 Native（UniCou Flutter）

- App 保留原生 Google／Apple SDK，把 ID token 送到 UniCou API。
- UniCou API 呼叫 `AUTH.signInWithIdToken({provider, credential, nonce, client})`。
- UniAuth 依 **每個 client 的 allowed `aud` 清單**驗證（UniBooks 與 UniCou 的 Google client id 不同，Apple 的 bundle id／Services ID 也不同）。

### 3.3 帳號狀態如何傳到各產品

- 各產品在 **refresh token 輪替時**呼叫 `AUTH.checkSession(userId, sessionVersion)`，取得 `is_active／deleted／token_version`。
- **平台層制裁**（安全鎖定、停權 ban、期限停權 suspension）存在 UniAuth（`account_sanctions`，決定 C0），登入當下就拒絕，並以 `account.locked`／`sanction.*`／`account.unlocked` 事件加上 `getStanding` 快照通知各產品；**產品內的停權**（只在某產品生效的停權，例如 UniCou 的 `is_banned`）仍留在各產品，不經 UniAuth；UniBooks 的 `is_banned` 已決定刪除（08 B5／C7），匯入時轉成 UniAuth 的 `ban` 處分。刪除、改密碼最多延遲一個 access token TTL 生效，**不需要 UniAuth 反向呼叫產品**。
- 產品用 `getStanding` 一次取得帳號狀態、員工角色、學校狀態、同意狀態與 `standing_version`（詳見 [11](11-standing-sync.md)）。
- 需要立即生效的操作（高風險）再另外呼叫 RPC。

## 4. 沿用現有設計（不重新發明）

| 面向 | 來源 | 做法 |
| --- | --- | --- |
| 登入方式 | UniCou SDD §22.15 | `user_identities` PK(`provider`, `subject`)，每帳號每家最多一個 |
| 綁定衝突 | 同上 | 回 409 + `rebind_token`（10 分鐘），須用既有登入方式證明才換綁；不能只憑 Email（防回收信箱接管） |
| 帳號合併 | 同上 | `merge_token`；合併時 UniAuth 合併身分，**各產品另有合併事件**搬自己的資料（新增，現有設計只處理單一產品） |
| Session 模型 | UniBooks | refresh token family 輪替、重放偵測、grace window |
| Nonce | UniCou §22.15 | Google／Apple 一律帶 nonce |
| 防列舉 | UniCou | 不存在帳號也做 dummy hash；統一錯誤回應 |
| Turnstile、限流 | 兩者 | 照舊，限流 namespace 另編 `3001` 起 |
| Passkey | 兩者 | `@simplewebauthn/server`；見 §7 的 RP ID 問題 |
| 校園 SSO | UniCou §22.20 | **遷到 UniAuth（已決定）**，見 §5.2 |

## 5. 資料欄位對照

| 欄位 | UniBooks `users` | UniCou `users` | 歸屬 | 備註 |
| --- | --- | --- | --- | --- |
| id | `id` TEXT | `id` TEXT | **UniAuth** | 沿用既有 id（見 §6）|
| email | `email` 小寫 unique | `email` 小寫 | **UniAuth** | 部分唯一（`deleted_at IS NULL`）|
| email 驗證 | 無明確欄位 | `email_verified_at` | **UniAuth** | UniBooks 以註冊信／Google 驗證，匯入時補值 |
| 密碼 | `password_hash` | `password_hash`、`password_params` | **UniAuth** | UniBooks 為 `pbkdf2_sha256$100000$salt$hash`；UniCou 的格式需另行比對再決定統一格式 |
| 顯示名稱 | `name`、`first_name`、`last_name` | `display_name`（1–50）| **UniAuth** | 來源是 `family_name／given_name`；`display_name` 由兩者組成（規則見 [01](01-schema.md) §2.1），兩者都空時才用其他名稱 |
| 頭像 | `avatar_url`、`show_avatar` | 無 | **UniAuth** `avatar_url` 與誰看得到（`show_avatar`：本人／好友／所有人）；UniBooks 自己的 `show_avatar` 仍是產品偏好 | |
| 語系 | `site_language`、`email_language` | `locale`（zh-TW／en）| **UniAuth** `locale`；產品可覆寫 | |
| 登入方式 | `google_id` | `user_identities` | **UniAuth** `user_identities` | UniBooks 的 `google_id` 轉成 identity 列 |
| Passkey | `passkeys`、`passkey_2fa` | `user_passkeys`、`session_second_factors` | **UniAuth** | 合併兩張表欄位（`device_type`、`backed_up`、`aaguid`）|
| Session | `refresh_tokens` | `refresh_tokens`、`token_version` | **產品各自一份** + UniAuth 的 `token_version` | 產品發本地 session |
| 一次性 token | `one_time_tokens` | `one_time_tokens` | **UniAuth** | 重設密碼、改 Email、驗證 |
| 停用／封鎖 | `is_banned`、`ban_reason`、`is_active` | `is_banned`、`is_active` | **平台層在 UniAuth，產品內停權留在產品（決定 C0）；UniBooks 的 `is_banned` 轉成 UniAuth `ban` 處分後刪欄（C7）** | UniAuth 的 `account_sanctions` 存跨產品的安全鎖定／停權／期限停權（`is_active=0` 是「沒有任何制裁在生效」的具體化旗標）；只在單一產品生效的停權（UniCou `is_banned`）仍由該產品自己存 |
| 刪除 | `deleted_at`（匿名化）| `deleted_at` | **UniAuth** 為主，產品收到事件後匿名化自己的資料 | |
| 最後登入 | `last_login_at` | 無 | **UniAuth** | |
| 使用者名稱 | 無 | `username`（`@handle`）| **UniAuth（已決定，全域唯一）** | 規則沿用 UniCou：3–20 字元、`a–z 0–9 _ .`、小寫、部分唯一索引、保留字清單（`RESERVED_USERNAMES` 加入 `account`、`cycleuni` 等）。見 §5.1 |
| 服務條款同意 | 無 | `user_consents` | **UniAuth 存，文件分層** | `user_consents(user_id, document, version, accepted_at)`；`document` ＝ `cycleuni`（帳號層）、`unibooks`、`unicou`。見 §9 |
| 角色 | `role`：user／staff／admin | `role`：student／ta／teacher／admin；`admin_scope` | **產品各自**（`product_members`）| **已改**（[07-admin-roles.md](07-admin-roles.md)）：**管理角色（admin／staff／學校管理員、地區範圍）的資料搬進 UniAuth**（`staff_roles`），產品用 RPC `getStaffScopes`／`checkStaff` 取得並自己執行；課程內角色（teacher／ta／student）仍在 UniCou |
| 學校 | `user_schools`、`schools`、`region_verifications`、`student_id_verifications` | `school_id`、`schools` | **UniAuth**：學校主檔（§5.3）＋學校驗證三組資料（宣告學校、信箱驗證、學生證驗證，已決定搬入，見 [06-school-verification.md](06-school-verification.md)）；交易信任政策留 UniBooks | UniCou 的 `school_id` 指向主檔 id |
| 通知偏好 | `notify_*` | `notify_prefs_json` | **產品各自** | |
| 推播裝置 | `push_devices` | `device_tokens` | **產品各自** | |
| 地區／顯示偏好 | `site_region`、`school_prompted_at`、`last_seen_*` | `periods_json`、`timetable_visibility` 等 | **產品各自** | |
| 時間格式 | ISO 文字 | epoch 整數 | **UniAuth 統一為 epoch 秒或毫秒（擇一）** | 匯入時轉換 |

### 5.1 全域使用者名稱

- 存在 UniAuth `users.username`，各產品**不存**，需要時以 `AUTH.getProfiles(userIds)` 取得（顯示名稱、username、頭像），並在產品端短暫快取。
- 公開個人頁 `/@username` 仍由各產品自己提供（內容是產品資料）；UniAuth 只提供 `AUTH.resolveUsername(name)`。帳號中心 `/account` 負責設定與更換。
- **UniBooks 沒有 username**：遷移後不回填，首次需要時（例如分享個人頁、好友功能）引導設定；未設定前產品照用 `display_name`。
- 更換名稱的限制與釋出規則沿用 UniCou：刪除或被合併的帳號釋出名稱；建議加「更換冷卻期」避免被搶註與冒名（待定）。

### 5.2 校園登入遷到 UniAuth

- **搬到 UniAuth**：`school_sso`（OIDC 設定、`client_secret_sealed`）、`sso_flows`、`sso_handoffs` 的邏輯；`user_identities` 的 `sso` provider；登入頁的學校選擇與 Email 網域比對。UniCou §22.20 的流程改由 UniAuth 的 `/account` 執行，產品只收 authorization code。
- **留在產品**：學校的課表節次（UniCou `schools.periods_json`）、選課名冊與同步（`school_roster_sources／syncs`，屬課程資料）、UniBooks 的交易信任政策（`requires_verification` 等，見下表）。學校信箱驗證與學生證驗證已搬到 UniAuth（[06-school-verification.md](06-school-verification.md)）。
- **學校主檔**：已決定合併為 UniAuth 持有的共用主檔（§5.3），SSO 設定以 `school_id` 掛在主檔上；登入結果帶回 `school_claims`（學校、學號、身分別，若 IdP 提供）。
- **密碼登入的定位改變**：UniCou 原本把帳密當作「校園 SSO 的暫代」，校園 SSO 到位後改為一般登入方式之一（已決定長期保留）；`POST /me/identities/sso` 的「以帳密暫代 SSO」邏輯移除，`sso` identity 改為真正的 IdP `sub`。登入頁與註冊頁依輸入的 Email 網域自己找出學校（密碼只在本站欄位、學校密碼只在學校頁面輸入）；已登入的人也可在帳號頁連結校園帳號（[02](02-rpc-api.md) §6.3）。
- **管理**：校園 SSO 設定頁在 UniAuth 管理後台：學校管理員可改自己學校的，影響信任對象的欄位要平台管理員核准（[07](07-admin-roles.md) §15），`client_secret` 以 UniAuth 自己的密鑰加密保存。
- **待驗證**：各校 IdP 的 `redirect_uri` 要登記為 `https://cycleuni.com/account/api/sso/callback`；現有 UniCou 的校方登記若已送出需改。

### 5.3 共用學校主檔（已決定：合併）

UniAuth 持有**唯一的學校主檔**，取代 UniBooks `schools` 與 UniCou `schools` 的共同部分；SSO 設定直接掛在主檔上（§5.2 的 `sso_schools` 改為 `school_sso`，以 `school_id` 關聯，不再另存學校名稱與網域）。

| 層 | 欄位 | 來源 |
| --- | --- | --- |
| **主檔（UniAuth `schools`）** | `id`、`region_code`、`code`、`name`（英文正式名）、`translations`（`{"zh-TW":{"name":…}}`）、`email_domains`（含主網域、學生信箱網域、哪些是 Google Workspace）、`city_code`、`is_active`、`created_at／updated_at` | UniBooks `schools` 的共同欄位；資料來源用 SchoolList（`schools.TW/HK.json`）匯入 |
| **UniBooks 擴充（留 UniBooks）** | `requires_verification`、`allows_student_id_verification`、`student_email_domain` 偏好、`school_requests` | 交易信任政策，屬產品。`user_schools`、`region_verifications`、`student_id_verifications` **已改由 UniAuth 持有**（[06-school-verification.md](06-school-verification.md)）|
| **UniCou 擴充（留 UniCou）** | `periods_json`（節次表）、roster 來源與同步、`users.school_id`（改為指向主檔 id） | 課務資料，屬產品 |

- **ID（已決定）**：主檔用穩定的 TEXT id，格式 `<region>-<code>`，如 `TW-NTU`、`HK-HKU`，匯入後不可改（`code` 在同地區內本來就唯一，與 UniBooks 現有限制一致）。UniBooks 現有整數 `schools.id` 已被 `user_schools`、訂單等外鍵使用，**保留為本地別名**：UniBooks 擴充表多一欄 `auth_school_id`，內部外鍵暫不改寫，待穩定後再評估換成主檔 id。UniCou 尚未上線，直接採用主檔 id。
- **讀取方式**：產品以 `AUTH.listSchools({region})`／`getSchool(id)`／`matchByEmail(email)` 取用，結果放各產品 KV 快取（學校異動頻率低，TTL 長，主檔更新時以版本號 `?v=` 失效，沿用 UniBooks 的 `lib/cache.ts` 模式）。
- **管理**：新增／改學校、匯入 SchoolList、啟停用，都在 UniAuth 管理後台；產品後台只管自己的擴充欄位。UniBooks 現有的學校匯入與編輯頁改為只編輯擴充欄位。
- **單筆編輯（B3 修訂）**：原決定「主檔只能批次匯入」改為**批次匯入與單筆編輯並存**。單筆（`POST /admin/schools`、`PUT /admin/schools/{id}`，`schools.write`）與匯入共用同一個寫入器，所以 `schools.version`、`school.changed` 事件、`school_domains` 的維護完全一致，產品鏡像不會漏；每次異動另寫一筆稽核。`region`、`code`、主網域一經建立不可改（它們組成 id），學校**不刪除**，只以 `is_active` 停用。
- **UniBooks 遷移**：以 `region_code + code` 比對，把現有學校匯入主檔並寫入 `auth_school_id`；`email_domain` 是全域唯一，匯入時檢查衝突。`cities` 同理放主檔（地區與縣市），`regions／currencies／languages` 仍屬 UniBooks 的交易設定，不搬。
- **風險**：學校主檔成為兩個產品的共同依賴，`AUTH` RPC 失敗時要能用 KV 快取撐住；schema 變動須向下相容（只增欄位、不改語意）。

UniAuth 另增資料表：`clients`（產品、redirect URI、allowed aud）、`auth_codes`（單次、短效、綁 PKCE）、`user_products`（使用者曾開通哪些產品與時間）、`audit_events`。

## 6. 上線與遷移順序

UniBooks 已上線；UniCou 當時**從未部署過遠端資料庫**（UniBooks、UniCou 自己的資料庫仍是各自的 D1；UniAuth 的是 Neon Postgres）。

1. **UniCou 先採用**：直接用 CycleUni id 當 `users.id`，沒有資料要遷移。
2. **UniBooks 後遷移**：
   - 匯入既有使用者到 UniAuth，**保留原本的 `users.id`**，所有外鍵（訂單、聊天、刊登）不必改寫。
   - Google `sub` 直接搬成 `google` identity，不變。
   - 密碼雜湊以**原格式**帶入，驗證時依前綴辨識，下次登入成功再升級（lazy rehash）。
   - 同 Email 在兩個產品各有帳號的情況：UniCou 尚未上線所以不會發生；日後新產品若遇到，走 §4 的合併流程。
3. 切換期間 UniBooks 先**雙讀**（本地 `users` 為備援），確認後移除本地登入欄位。

## 7. 限制與風險

- **Passkey 綁 RP ID**：UniAuth 的 RP ID 為 `cycleuni.com`；UniBooks 現有 passkey 是 `unibooks.app`，換過去後無法使用。選項：(a) 規劃重新註冊（站內提示，密碼／Google 登入照常，因為已決定保留密碼）；(b) 評估 WebAuthn Related Origin Requests 的瀏覽器支援度。需先看使用者實際裝置分布。
- **根網域同源風險**：`cycleuni.com/account` 與根網域其他頁面（官網等）同 origin，任何一頁的 XSS 都能碰到帳號頁。需要：嚴格 CSP、帳號頁不載入第三方腳本、官網內容與帳號 Worker 分開部署但審查同等嚴格。
- **Cookie 限制**：`__Host-` 前綴要求 `Path=/`，不適用於 `/account`。UniAuth 的 SSO cookie 改用 `__Secure-` 前綴、`Path=/account`、`HttpOnly`、`SameSite=Lax`、不設 `Domain`。
- **路由優先順序**：`cycleuni.com/*` 若另有 Worker 或靜態站，`/account*` 的 route 必須更具體並優先（UniBooks 的 `/about`、`/event` 已是這種做法）。
- **寄信**：UniBooks 的重設密碼、改 Email 需要信件；UniCou 目前不寄信。UniAuth 要自己擁有郵件 Queue（Mailjet），寄信網域用 `cycleuni.com`，需設定 SPF／DKIM／DMARC。
- **Apple `sub` 綁開發者團隊**：Apple 登入須從一開始就註冊在同一個 CycleUni 開發者團隊下，之後換團隊會改變 `sub`。
- **Google／Apple 網頁設定跟著 auth 網域**：Google「已授權的 JavaScript 來源」填 `https://cycleuni.com`（來源不含路徑）；Apple Return URL 填 `https://cycleuni.com/account/…`；原產品網域的設定保留到遷移結束。
- **單點故障**：登入與 refresh 都依賴 UniAuth。refresh 時若 RPC 失敗，建議**暫時沿用上次已知狀態**（fail-open 僅限短時間）並記錄，而不是把全站登出。
- **Cookie／redirect 安全**：`redirect_uri` 精確比對；`state` 綁瀏覽器；code 單次、60 秒；PKCE 必填。
- **同帳號 workers.dev 風險**：UniCou SDD R-20 已記載，auth 網域用自訂網域，不依賴 workers.dev。

## 8. 開發階段（建議）

| 階段 | 內容 |
| --- | --- |
| P0 | repo 骨架（Hono + Postgres（Drizzle，經 Hyperdrive）+ `WorkerEntrypoint`）、schema、`clients`、密碼與 Google／Apple 登入、`exchangeCode`、`checkSession`、稽核 |
| P1 | 託管登入頁（Web）、PKCE 流程、UniCou 串接（本機以 Service Binding 對接）、rebind／merge |
| P2 | Passkey、一次性 token 與寄信 Queue、帳號中心（登入方式、裝置、刪除帳號）|
| P3 | UniBooks 遷移工具（匯入、雙讀、切換）、監控與回滾方案 |
| P1.5 | 學校主檔（匯入 SchoolList、`listSchools／matchByEmail`、快取版本號）；UniCou 先採用，UniBooks 於 P3 對應 `auth_school_id` |
| P3.5 | 校園 SSO（OIDC、`school_sso`、school_claims）從 UniCou 設計搬入，UniCou 改走 UniAuth |
| P4 | 管理後台（帳號查詢、稽核、校園 SSO 設定、username 管理）|

## 9. 待決定事項

已決定：
- **網域**：`cycleuni.com/account`，API 在 `/account/api/*`；後端 Hono。
- **停權**：平台層制裁（`account_sanctions`：security_lock／ban／suspension）存在 UniAuth；只在單一產品生效的停權仍在各產品（決定 C0，取代早先「UniAuth 不存停權」的決定）。
- **密碼登入**：長期保留（UniCou 的「校園 SSO 暫代」定位需改寫）。

建議、待確認：
- **服務條款與隱私權政策：建議「分層」，不是單一全域一份。** UniAuth 一份 CycleUni 帳號條款與隱私權政策（說明帳號資料由 UniAuth 處理、登入方式、跨產品共用的範圍），另外 UniBooks（二手書交易）與 UniCou（課堂點名、成績）各自保留自己的條款，因為內容與法律責任差很多，也會各自改版。同意紀錄統一存在 UniAuth（`document` 欄位區分），產品登入時以 RPC 查「必須同意的文件與版本」，缺哪份就只要求補哪份。這樣新增產品只需補一份產品條款，不會讓所有人重新同意全部。

已決定（本輪）：
- **`username` 全域唯一**，存在 UniAuth（§5.1）。
- **校園登入遷到 UniAuth**（§5.2）。

已決定：
- **學校主檔合併**，由 UniAuth 持有（§5.3）。

仍待決定：
- **UniBooks 整數學校 id** 的長期處理（保留別名，或日後改寫外鍵）。學校主檔 id 已決定用 `TW-NTU` 格式。
- **username 更換冷卻期**與保留字清單。
- **UniBooks 既有使用者**首次需要 username 時的引導時機。
7. **時間格式**統一用 epoch 秒或毫秒。
8. **本地 session 是否繼續各產品自己發**（建議，見 §3.1），或改為 UniAuth 發 JWT 由產品驗證。
