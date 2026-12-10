# UniAuth RPC 與 API 設計

> 狀態：設計稿。前置：[00-concept.md](00-concept.md)（決定）、[01-schema.md](01-schema.md)（資料表）。

## 1. 三個介面

| 介面 | 對象 | 位置 | 驗證 |
| --- | --- | --- | --- |
| **RPC**（Service Binding）| UniBooks、UniCou 的 Worker | `env.AUTH.*` | 由 binding 決定身分（§2）|
| **HTTP API** | 託管登入頁、帳號中心、管理後台 | `https://cycleuni.com/account/api/*`（Hono）| `__Secure-ua_sid` cookie（Path=/account）|
| **頁面** | 瀏覽器使用者 | `https://cycleuni.com/account/*`（靜態資產，SPA）| — |

`/account/api/*` 先跑 Worker，其餘 `/account/*` 走 Static Assets（與兩個產品相同）。HTTP 與 RPC **共用同一組 service 層**，不各寫一份邏輯。

## 2. RPC 身分：每個產品一個 Entrypoint

不讓產品自報 `client_id`（可被偽造）。UniAuth 為每個產品匯出自己的 `WorkerEntrypoint` 子類，client 身分寫死在類別裡：

```jsonc
// UniBooks wrangler.jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]
// UniCou wrangler.jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniCouClient" }]
```

```ts
// uniauth/src/rpc/index.ts
abstract class ClientRpc extends WorkerEntrypoint<Env> { abstract readonly clientId: 'unibooks' | 'unicou'; /* 全部方法 */ }
export class UniBooksClient extends ClientRpc { readonly clientId = 'unibooks' }
export class UniCouClient  extends ClientRpc { readonly clientId = 'unicou' }
```

- 新增產品＝新增一個子類與一列 `clients`；產品之間無法冒用彼此身分。
- 沒有對應 entrypoint 的呼叫者（例如其他 Worker）無法呼叫；`default` entrypoint 只回 404。
- 每個方法開頭檢查 `clients.is_active`，停用的產品全部拒絕。

### 2.1 結果與錯誤

RPC 例外跨 binding 序列化後會失真，所以**業務錯誤用回傳值**，只有程式 bug 才 throw：

```ts
type Ok<T>  = { ok: true; data: T };
type Err    = { ok: false; code: ErrorCode; status: 400|401|403|404|409|410|429; fields?: Record<string,string>; retryAfterSec?: number; extra?: unknown };
type Result<T> = Ok<T> | Err;
```

- `ErrorCode` 沿用 UniCou 的 `auth.errXxx` 命名與 `error-codes.json` 合約，並加入 UniBooks 現有錯誤（兩邊對照合併）。
- 產品把 `Err` 轉成自己的 HTTP 回應即可，**不必重新對應語意**。

### 2.2 共用型別

```ts
interface AuthUser {                       // 產品本地快取（鏡像）的來源
  id: string; email: string; emailVerified: boolean;
  username: string | null; displayName: string; givenName: string|null; familyName: string|null;
  avatarUrl: string | null; locale: 'zh-TW'|'en';
  tokenVersion: number; profileVersion: number;   // profileVersion = updated_at，供產品判斷鏡像是否過期
  hasPassword: boolean; passkeyRequired: boolean;
}
interface AuthContext {                     // 本次登入的證據
  authTime: number; amr: ('pwd'|'google'|'apple'|'sso'|'passkey')[]; schoolId?: string;
  schoolClaims?: { studentNo?: string; affiliation?: string };
}
```

## 3. RPC 方法

### 3.1 登入與換票

| 方法 | 用途 |
| --- | --- |
| `exchangeCode({code, codeVerifier, redirectUri})` → `Result<{user, ctx, isNewToProduct, consentsRequired}>` | 網頁與原生 App 的 SSO 主路徑（§4.1）。code 單次、60 秒、綁 `client_id` 與 PKCE。成功時 upsert `user_products` |
| `signInWithIdToken({provider:'google'\|'apple', credential, nonce, platform:'web'\|'ios'\|'android', name?})` | 原生 App：產品後端轉送 ID token。依 `clients.google_audiences／apple_audiences` 驗 `aud`；規則同 UniCou §22.15（已綁→登入；未綁→以已驗證 Email 對應並連結；否則建立）。可能回 `auth.errGoogleAccountMismatch` 並附 `rebindToken` |
| `signInWithPassword({email, password, turnstileToken, clientIp})` | 原生 App 的密碼登入（網頁走託管頁）。Turnstile 與限流在 UniAuth 內做；錯誤一律 `auth.errInvalidCredentials`（防列舉）|
| `changePassword({userId, currentPassword, newPassword})` | 產品內改密碼（產品已確認自己的 session 是近期登入）：驗證目前密碼、設新密碼、結束 UniAuth 的所有 session |
| `register({email, password, displayName, turnstileToken, clientIp})` | 原生 App 註冊（**統一開放**：任何產品入口都可註冊 CycleUni 帳號，不分產品）。寄驗證信由 UniAuth 負責 |
| `rebind({rebindToken, proof, platform})` | 換綁 Google／Apple；`proof` 為帳號現有登入方式的證明（舊 Google／Apple 憑證或密碼）|
| `startSso({schoolId, redirectUri, state, codeChallenge})` → `{url}` | 原生或網頁需要程式化起手校園 SSO 時使用；一般情況直接導向 `/account/authorize` 即可 |

### 3.2 工作階段與帳號狀態

| 方法 | 用途 |
| --- | --- |
| `checkSession({userId, tokenVersion})` → `Result<{status:'ok'\|'locked'\|'deleted'\|'not_found', tokenVersion, consentsOutdated: boolean, user?}>` | 產品在 **refresh 輪替時**呼叫。`tokenVersion` 與本地記錄不同＝已改密碼／登出所有裝置，產品應撤銷整個 refresh family。`status='ok'` 時一併回最新 `user`（更新鏡像）|
| `checkSessions(items[])` | 批次版（排程清理用），一次最多 100 筆 |
| `revokeAll({userId})` | 產品端觸發「登出所有裝置」：`token_version +1`，其他產品下次 refresh 即失效 |
| `reauthProof({userId, proof})` / `getAuthState({userId})` | 敏感操作前確認最近登入時間；多半改以導向 `/account/authorize?prompt=login&max_age=300` 取得新的 `authTime`（§4.3）|

**失敗策略（fail-open 有上限）**：`checkSession` 因 UniAuth 故障而丟例外時，產品最多沿用「上次成功檢查」`CHECK_GRACE`（建議 6 小時）；超過才拒絕 refresh。產品在 refresh 資料列記 `auth_checked_at`。

### 3.3 資料讀取

| 方法 | 用途 |
| --- | --- |
| `getProfiles({userIds})` → `Map<id, {displayName, username, avatarUrl}>` | 他人的顯示資料（聊天、評價、成員名單）。最多 200 筆，**不含 email**。產品短暫快取（建議 5 分鐘）|
| `resolveUsername({username})` → `{userId}\|null` | `/@username` 個人頁 |
| `getUser({userId})` | 完整 `AuthUser`（含 email），只給本人情境或後台使用 |
| `listSchools({regionCode?, since?})` → `{version, schools[]}` | 學校主檔；`since` 為版本號時只回有異動的；產品放 KV |
| `getSchool({id})`、`matchSchoolByEmail({email})` | 學校查詢與以信箱網域比對 |
| `listCities({regionCode})`、`listRegions()` | 主檔輔助 |

### 3.4 寫入（使用者已在產品內登入的情境）

| 方法 | 用途 |
| --- | --- |
| `updateProfile({userId, displayName?, givenName?, familyName?, locale?, avatarUrl?})` | 低風險欄位；產品現有「編輯個人資料」可繼續用 |
| `setUsername({userId, username\|null})` | 檢查格式、保留字、唯一、冷卻期；錯誤碼 `users.errUsernameTaken／Reserved／Cooldown` |
| `acceptConsent({userId, document, version})`、`getRequiredConsents({userId})` | 條款分層（§2.5 of schema）|
| `createInvite({email, displayName?, invitedBy})` | UniCou 名冊／TA 邀請：建立或延長待啟用帳號（14 天）；回 `{userId, created}` |
| `deleteAccount({userId, proof})` | 需最近登入；成功後發 `account.deleted` 事件（§5）|

**高風險操作不開 RPC**：改 Email、改密碼、連結／解除登入方式、註冊 passkey、合併帳號，一律在 `/account` 帳號中心（UniAuth 網域）進行，產品只放連結。這樣 RP ID、cookie 範圍與 CSP 都集中在一處。

## 4. 流程

### 4.1 網頁 SSO（authorization code + PKCE）

```
瀏覽器        產品(unibooks.app)            UniAuth(cycleuni.com/account)
  │ 點「登入」      │                                 │
  │──────────────► │ 產生 state、PKCE verifier        │
  │ ◄── 302 /account/authorize?client_id&redirect_uri&state&code_challenge&nonce
  │────────────────────────────────────────────────► │ 已有 ua_sid？→ 直接核發 code
  │                                                   │ 否 → 顯示登入頁（密碼/Google/Apple/校園SSO/passkey）
  │ ◄──────────────── 302 redirect_uri?code&state ────│
  │──────────────► │ AUTH.exchangeCode(code, verifier) ─►│
  │                │ ◄── {user, ctx, isNewToProduct, consentsRequired}
  │                │ 建立/更新本地 users 鏡像、發本地 session（refresh family）
  │ ◄── Set-Cookie（產品自己的）                       │
```

- `redirect_uri` 必須**精確**等於 `clients.redirect_uris` 其中之一；`state` 由產品綁瀏覽器（cookie）驗證；PKCE `S256` 必填；`nonce` 帶回 `ctx`。
- **條款同意在核發 code 之前（已決定）**：`POST /authorize` 檢查 `cycleuni` 與該產品文件的最新版本，缺哪份就先顯示哪份，同意後才核發 code。產品拿到 code 時一定已同意，所以 `exchangeCode` 的 `consentsRequired` 恆為空陣列（欄位保留供原生路徑 `signInWith*` 使用，該路徑由產品導向 `/account/authorize` 補同意）。條款改版時既有使用者在下次 `/authorize` 補同意；已發出的本地 session 不受影響，到 refresh 時 `checkSession` 回 `consentsOutdated` 才強制重新導向。
- `prompt=login`（強制重登）、`max_age=N`（要求 N 秒內登入）、`login_hint=<email>`、`school=<id>`（直接進該校 SSO）。

### 4.2 原生 App（UniCou Flutter）

| 情境 | 路徑 |
| --- | --- |
| Google／Apple | App 原生 SDK 取 ID token → UniCou API `POST /auth/google｜apple` → `AUTH.signInWithIdToken` → 產品發 session |
| 密碼 | App 表單 → UniCou API → `AUTH.signInWithPassword` |
| 校園 SSO／passkey／需要託管頁的情境 | App 用系統瀏覽器（ASWebAuthenticationSession／Custom Tabs）開 `/account/authorize`，`redirect_uri` 為 UniCou 的 Universal Link／App Link；App 取得 `code` 後送 UniCou API，同 §4.1 的 `exchangeCode` |

兩條路最後都是「產品後端呼叫 RPC → 產品發本地 session」，App 不直接和 UniAuth 對話。

### 4.3 敏感操作的重新驗證

產品要求「最近登入」（改刪帳號、綁定等）時：產品導向 `/account/authorize?prompt=login&max_age=300`，回來的 `ctx.authTime` 寫入本地 session。產品的 `requireRecentSignIn` 比對這個時間，不再自己實作各種 proof。

### 4.4 產品本地鏡像

為了避免列表頁每筆都打 RPC，產品保留**唯讀鏡像**欄位（`email`、`display_name`、`username`、`avatar_url`、`locale`）與 `auth_token_version`、`auth_profile_version`、`auth_checked_at`：

- 鏡像只在 `exchangeCode`／`signInWith*`／`checkSession` 回傳時更新，**不由產品直接修改**。
- 產品要改這些欄位一律走 RPC（`updateProfile` 等），成功後以回傳值更新鏡像。
- 這些欄位在產品的 `users` 表是 UniAuth 的快取，不是來源；遷移時 UniBooks 現有欄位自然成為初始鏡像。

## 5. UniAuth → 產品的事件

不做反向 binding（避免循環相依與部署順序問題），改用 **每個產品一條 Queue**：

| Queue | 消費者 |
| --- | --- |
| `uniauth-events-unibooks` | UniBooks Worker `queue()` |
| `uniauth-events-unicou` | UniCou Worker `queue()` |

```ts
type AuthEvent =
 | { type: 'account.deleted'; userId: string; at: number }          // 產品匿名化自己的資料
 | { type: 'account.merged';  fromUserId: string; toUserId: string; at: number } // 產品搬資料，失敗要重試且須冪等
 | { type: 'account.locked';  userId: string; at: number }          // 立即撤銷本地 session（不必等 refresh）
 | { type: 'school.changed';  version: number }                     // 使 KV 學校快取失效
 | { type: 'consent.changed'; document: string; version: string };  // 條款改版
```

- 只送給有 `user_products` 紀錄的產品；每則帶 `eventId` 供去重，消費端必須**冪等**。
- `account.merged` 的合併前置檢查（兩帳號同在一個產品且有衝突資料）由各產品透過 `canMerge({fromUserId, toUserId})` 回答——這是唯一一個產品→UniAuth 反向需求，所以 **UniAuth 發起合併時走 Queue 詢問不可行**；改為：合併請求先寫入 `merge_requests`，各產品在事件消費時回呼 `AUTH.ackMerge({requestId, ok, reason?})`，全部 ack 才提交（兩階段）。UniBooks 與 UniCou 目前沒有共同資料表，**第一版只開放合併「只用過同一個產品的兩個帳號」**，跨產品合併列 P2 之後。

## 6. HTTP API（`/account/api`）

通用規則：JSON；錯誤格式 `{"error":{"code":"auth.errXxx","message":"…","fields":{…}}}`；cookie 認證的寫入需檢查 `Origin`（只接受 `https://cycleuni.com`）與 `Sec-Fetch-Site`；所有回應 `Cache-Control: no-store`。

### 6.1 公開

| 方法 路徑 | 說明 | 限流 |
| --- | --- | --- |
| `GET /config` | 顯示用設定：可用登入方式、Google／Apple 公開 id、Turnstile site key、條款網址與版本 | 120/min |
| `GET /schools?region=` | 學校清單（登入頁選校用，只含啟用 SSO 或全部可選）| 120/min |
| `GET /authorize/context?request=` | 頁面載入時取得 client 名稱、可用方式（不洩漏 redirect 以外的資訊）| 120/min |

### 6.2 登入與註冊（建立／更新 `ua_sid`）

| 方法 路徑 | 說明 |
| --- | --- |
| `POST /auth/login` | `{email, password, turnstile, request?}`；錯誤一律 `auth.errInvalidCredentials`；per-IP 與 per-email 限流 |
| `POST /auth/register` | `{email, password, displayName, turnstile}`，寄驗證信；未驗證前可登入但不可自動連結（schema §7）|
| `POST /auth/google`、`POST /auth/apple` | 網頁 GIS／Apple JS 回傳的 `credential`＋`nonce`，邏輯同 `signInWithIdToken` |
| `GET /sso/start?school=&request=` → 302 | 以 PKCE＋nonce 導向學校 IdP |
| `GET /sso/callback` | 驗 state／nonce／簽章，建立或連結 `sso` identity，完成後回到 `/authorize` 流程 |
| `POST /auth/passkey/options`、`POST /auth/passkey/verify` | discoverable credential 登入 |
| `POST /auth/second-factor/options｜verify` | `passkey_required` 的第二道驗證 |
| `POST /auth/rebind` | 同 RPC `rebind` |
| `POST /auth/logout`、`POST /auth/logout-all` | 清 `ua_sid`；`logout-all` 另 `token_version +1` |
| `POST /auth/password/forgot`、`POST /auth/password/reset` | 一律回 202（防列舉）；reset 成功 → `token_version +1`、撤銷全部 `auth_sessions` |
| `POST /auth/email/verify` | 消耗 `verify_email` token |
| `POST /authorize` | 確認授權並核發 code（含必要條款同意）→ `{redirect}` |

### 6.3 帳號中心（需登入）

| 方法 路徑 | 說明 | 需最近登入 |
| --- | --- | --- |
| `GET /me`、`PATCH /me` | 讀寫 `displayName／givenName／familyName／locale／avatarUrl` | — |
| `PUT /me/username` | 設定或更換 | — |
| `GET /me/identities` | 已連結的登入方式與是否可移除 | — |
| `POST /me/identities/google｜apple｜sso` | 連結；屬於另一帳號時回 409 `auth.errIdentityTaken`＋`mergeToken` | ✔ |
| `DELETE /me/identities/{provider}` | 不可移除最後一種方式 | ✔ |
| `POST /me/merge` | `{mergeToken}`，見 §5 的限制 | ✔ |
| `PUT /me/password`、`DELETE /me/password` | 設定／修改／移除密碼（移除須仍有其他登入方式）| ✔ |
| `POST /me/email` | 申請改 Email，寄確認信到新信箱 | ✔ |
| `GET /me/passkeys`、`POST /me/passkeys/register/options｜verify`、`DELETE /me/passkeys/{id}` | 最多 10 把 | 註冊／刪除 ✔ |
| `PUT /me/passkey-required` | 開關 `passkey_required`（至少有一把 passkey 才能開）| ✔ |
| `GET /me/sessions`、`DELETE /me/sessions/{id}` | UniAuth 登入裝置；撤銷時 `token_version +1`，各產品下次 refresh 失效 | — |
| `GET /me/products` | 用過哪些產品（`user_products`）| — |
| `GET /me/consents`、`POST /me/consents` | 查詢與同意 | — |
| `POST /me/avatar` | 上傳（R2，過渡期後啟用）| — |
| `DELETE /me` | 刪除帳號；先檢查各產品是否阻擋（如 UniCou 仍是課程主授教師）→ 見 §6.5 | ✔ |

### 6.4 管理（`is_platform_admin`＋passkey 第二道）

| 方法 路徑 | 說明 |
| --- | --- |
| `GET /admin/users?q=`、`GET /admin/users/{id}` | 查詢（Email／username／id）；**不顯示密碼雜湊與 token** |
| `POST /admin/users/{id}/lock｜unlock` | `is_active`（帳號層鎖定，非停權）；寫 `audit_events` 並發 `account.locked` |
| `GET／POST／PATCH /admin/schools`、`POST /admin/schools/import` | 學校主檔、SchoolList 匯入（乾跑＋衝突報告）；每次異動 `version +1` 並發 `school.changed` |
| `GET／PUT／DELETE /admin/schools/{id}/sso`、`POST …/sso/test` | 校園 OIDC 設定；`client_secret` 只寫不讀 |
| `GET／POST／PATCH /admin/clients` | 產品、redirect URI、allowed aud |
| `GET /admin/audit` | 稽核查詢（actor／action／時間）|
| `GET／PUT /admin/settings` | 冷卻天數、暫停註冊等（白名單） |
| `GET /admin/terms` | 每份文件的目前版本、已同意人數、歷史版本 |
| `POST /admin/terms/:document` | 發布新版本 `{version, note?}`：版本已存在回 409；發 `consent.changed`，所有人下次登入重新同意 |

### 6.5 刪除帳號的跨產品阻擋

`DELETE /me` 先發 `AUTH.beforeDelete` 的**詢問**，這個與 §5 同樣有反向需求。為簡化第一版：**刪除前由使用者先在各產品完成必要動作**（例如 UniCou 的課程移交），UniAuth 只檢查 `user_products` 並在畫面上列出「你還在使用 UniBooks／UniCou，刪除將匿名化這些資料」，確認後直接刪除並發 `account.deleted`；產品消費事件時，若遇到無法匿名化的情況（如主授教師）**改為保留課程並標示已刪除使用者**，不阻擋。這避免兩階段刪除的複雜度，代價是產品要把「不可阻擋的刪除」納入設計。

## 7. 限流與防濫用

| 範圍 | 規則 | 備註 |
| --- | --- | --- |
| 登入類（`/auth/login｜google｜apple`、RPC `signInWith*`）| per IP **6000/min**（校園 NAT，承襲 UniCou `LOGIN_IP_LIMIT`）；per email **10/min**；失敗 **5 次／15 分鐘**鎖該 email 的密碼登入 | 另有 Turnstile；RPC 路徑的 IP 由產品傳入 `clientIp` 並簽名（信任 binding 的呼叫者）|
| 密碼重設／驗證信 | per email 3/10 分鐘，per IP 20/10 分鐘 | 一律 202 |
| passkey／重新驗證 | 10/min per user | |
| `/me/*` 寫入 | 30/min per user | |
| `/admin/*` | 60/min per user | |
| RPC 讀取（`getProfiles`、`listSchools`）| 以 binding 呼叫者計：600/min | 超過回 429 `retryAfterSec` |

## 8. 安全要點

- **cookie**：`__Secure-ua_sid`、`HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/account`、不設 `Domain`；30 天絕對期限、7 天閒置。
- **CSRF**：寫入 API 檢查 `Origin`；`/authorize` 的 POST 另帶 `request` 識別碼（綁登入頁載入時的值）。
- **Open redirect**：所有 `redirect_uri`、`return_to` 只接受 `clients.redirect_uris` 或帳號中心內部路徑。
- **Code**：60 秒、單次、與 `client_id`、`redirect_uri`、PKCE 綁定；DO 內原子消耗；重放偵測時撤銷該 code 簽發的 `auth_sessions`。
- **Token 雜湊**：`ua_sid`、code、一次性 token 只存 SHA-256。
- **稽核**：登入成功／失敗、連結／解除、合併、密碼與 Email 變更、passkey 變更、後台操作都寫 `audit_events`；`detail_json` 不含祕密。
- **CSP**：`/account` 頁面不載第三方腳本（Google GIS／Apple JS 只在登入頁以固定來源載入，並以 nonce／hash 限定）。
- **日誌**：不記 email 以外的 PII；密碼與 token 永不進日誌與 Sentry。

## 9. 版本與相容

- RPC 方法**只增不改**：新增欄位可，改語意或移除要新開方法名（如 `exchangeCodeV2`），舊版保留到所有產品升級。
- 兩個產品與 UniAuth 分別部署，**部署順序固定：UniAuth 先、產品後**；移除舊方法前先確認兩個產品的 binding 已不再呼叫（以 Analytics Engine 的 RPC 方法計數驗證）。
- HTTP API 版本在路徑（`/v1`）；頁面與 API 同一個 Worker 同步發佈。

## 10. 註冊（已決定：統一開放）

- 註冊只發生在 UniAuth（`/account` 頁、RPC `register`、Google／Apple／校園 SSO 首次登入自動建立），任何產品入口皆可，沒有「某產品不開放註冊」的設定。
- 註冊只建立 CycleUni 帳號；**產品內的身分由產品在首次登入時建立**：`exchangeCode` 回 `isNewToProduct=true`，產品建立本地資料列並給預設角色（UniBooks `user`、UniCou `student`）。UniCou 的「教師」仍由產品內 `become-teacher` 取得，不在註冊時決定。
- **UniCou 規格要改**：原本 `signup_enabled=false`、只能被邀請或 Google／Apple 建立；改為任何人可自行註冊 CycleUni 帳號後使用 UniCou。名冊邀請（`createInvite`）仍保留，認領邏輯不變。
- 防濫用：Turnstile 必填、per-IP／per-email 限流（§7）、Email 驗證前不得做自動帳號連結（schema §7）；可在 `platform_settings` 設 `signup.paused=1` 緊急暫停。
- 條款：註冊時同意 `cycleuni` 文件；首次進入某產品時再同意該產品文件。

## 11. 待決（API 層）

1. **fail-open 期限**：`CHECK_GRACE` 預設 6 小時是否合適。
2. **合併範圍**：第一版僅開放「只用過同一個產品的兩個帳號」，是否接受。
3. **刪除帳號**：採「不阻擋、產品匿名化」，UniCou 主授教師刪除時課程如何處置需與 UniCou 規格對齊。
4. **RPC `clientIp` 信任**：產品傳入 IP 供限流，是否改由 UniAuth 只對 per-email／per-user 限流，避免產品傳錯 IP 使 per-IP 失準。

## 12. 寄信（已決定並實作）

設計沿用 UniBooks 的 `queues/email.ts`，差別只在品牌與寄件者。

- **寄件者**：所有帳號相關信件一律由 **`account@cycleuni.com`**（顯示名稱 `CycleUni`）寄出，設定在 `wrangler.jsonc` 的 `MAIL_FROM`／`MAIL_FROM_NAME`。`cycleuni.com` 需設定 SPF、DKIM、DMARC 涵蓋 Mailjet。這個地址收到的回信由誰處理、是否另設 Reply-To，尚未決定。
- **流程**：服務層把 `MailMessage` 放進 Queue `uniauth-mail`；consumer 依收件者語言（`zh-TW`／`en`）渲染純文字加 HTML（每個插入值都跳脫、標頭欄位去換行），經 Mailjet v3.1 送出。連結一律是 `SITE_ORIGIN` 加 `/account/...` 的站內路徑，不接受 `//` 或完整網址。
- **可靠性**：Queue 至少一次投遞，以 `mail_sent` 去重；Mailjet 永久拒絕（4xx，除 401／403／408／429）直接 ack；暫時失敗重試（最多 5 次）。日誌不記信件內容、收件地址。
- **本機**：沒有 Mailjet 金鑰時，`wrangler dev` 把信件（含連結）印在主控台；正式環境只警告。
- **信件種類（目前）**：`verifyEmail`（24 小時）、`passwordReset`（1 小時）、`emailChange`（1 小時，端點待做）、`account_exists`（註冊時地址已有帳號的通知）。換 Email 完成通知、新增 passkey 通知等隨對應功能加入。
- **註冊與確認**：確認連結帶著註冊時選的密碼雜湊，點擊時才套用；同一地址只有最新一封連結有效。因此先用別人的地址註冊（並能登入）的人，會在真正的信箱主人確認時失去密碼與 session。
- **防列舉**：註冊與忘記密碼對任何地址都回 202 `{status:'pending'}`；已確認的地址收到 `account_exists` 通知，未確認的重寄確認信（不改密碼），不存在的地址不寄信。

## 13. 實作狀態

已實作（`api/`，138 個測試）：

| 項目 | RPC | HTTP |
| --- | --- | --- |
| 密碼登入（Turnstile → IP 限流 → 每地址限流 → 失敗鎖定 5 次／15 分）| `signInWithPassword` | `POST /auth/login` |
| 註冊、Email 確認 | `register` | `POST /auth/register`、`/auth/email/verify` |
| 忘記／重設密碼（重設後撤銷全部 session、token_version +1）| `requestPasswordReset` | `POST /auth/password/forgot`、`/reset` |
| Google／Apple（簽章、iss、aud、exp、nonce）| `signInWithIdToken` | `POST /auth/google`、`/auth/apple` |
| 綁定衝突與換綁（需既有方式證明）| `rebind` | `POST /auth/rebind` |
| 授權碼（PKCE、`prompt=login`、`max_age`、條款在發碼前）| `exchangeCode` | `POST /authorize`、`/consents` |
| 狀態與資料 | `checkSession`、`getProfiles`、`resolveUsername` | — |
| 寄信 Queue、Mailjet | — | — |

安全處理：預先註冊攻擊（未確認的同 Email 帳號在被 Google／Apple 連結時先清除密碼並撤銷 session）；沒有確認 Email 的帳號不會被自動連結到別人的身分；`passkey_required=1` 的帳號在 passkey 流程完成前一律拒絕登入。

| 學校主檔（匯入沿用 SchoolList 格式、依 email 網域比對學校、地區與城市）| `listSchools`（`since` 增量）、`getSchool`、`matchSchoolByEmail`、`listRegions`、`listCities` | `GET /admin/schools`、`POST /admin/schools/import`（preview／apply，僅平台管理員）|

| 產品事件 Queue（`uniauth-events-unibooks／unicou`，目前由 `school.changed` 觸發；`account.*`、`consent.changed` 的發送點隨帳號中心、管理後台加入）| — | — |
| 名冊邀請（14 天，Google／Apple／Email 確認時認領）與每日清理 cron | `createInvite` | — |

| 帳號中心：資料與使用者名稱、重新驗證 `POST /me/reauth`（10 分鐘內算「最近登入」）、連結／解除 Google／Apple、設定／修改／移除密碼（其他瀏覽器登出，本機保留）、改 Email（確認連結寄到新信箱，完成後全部重新登入）、登入裝置、使用過的產品、條款同意、`logout-all`、刪除帳號（軟刪除並發 `account.deleted`）| — | `/me*`、`/auth/email/change`、`/auth/logout-all` |

| Passkey（RP ID cycleuni.com，`@simplewebauthn/server`）：註冊（最多 10 把，新增時寄通知信）、刪除、`passkey_required` 開關、passkey 直接登入、第二步驗證（密碼／Google／Apple 之後；網頁登入頁回 `{secondFactor:{challengeId,options}}`，產品 RPC 仍回 `errSecondFactorRequired` 並導向託管頁；刪掉最後一把會自動關閉）| — | `/me/passkeys*`、`/me/passkey-required`、`/auth/passkey/options｜verify`、`/auth/second-factor/verify` |

| 校園 SSO（OIDC＋PKCE，登入頁 `/sso/schools`、`/sso/start`、`/sso/callback`；管理員 `PUT/GET/DELETE /admin/schools/{id}/sso`，密鑰以 AES-GCM 密封；學校、學號、身分別經 session → code → `ctx.schoolId／schoolClaims`；要 passkey 的帳號導回登入頁）| — | `/sso/*`、`/admin/schools/{id}/sso` |
| 帳號合併（連結別人的 Google／Apple 時回 409 `errIdentityTaken＋mergeToken`；`POST /me/merge` → 事件 `account.merged{requestId}` → 產品搬資料後 `ackMerge`；第一版最多一個產品知道這兩個帳號，1 小時逾時）| `ackMerge` | `/me/merge`、`/me/merge/{id}` |

| 管理 API：使用者查詢與詳情（不含雜湊）、鎖定／解鎖（結束 session、`account.locked` 事件）、clients（redirect URI 驗證、audiences）、稽核查詢、設定白名單、條款版本發布與歷史（`terms_versions`，發布會發 `consent.changed`；頁面 `/account/admin-terms`）；正式環境要求管理員的 session 帶 passkey | — | `/admin/users*`、`/admin/clients*`、`/admin/audit`、`/admin/settings*` |

| UniBooks 遷移工具（`api/src/migrate/unibooks.ts`＋`scripts/migrate-unibooks.mjs`，手冊見 [03-unibooks-migration.md](03-unibooks-migration.md)）| — | — |

| 託管頁面（`web/account/*`，Workers Static Assets，無框架無內嵌腳本，CSP 於 `web/_headers`）：登入（密碼、Google、passkey、校園 SSO）、註冊、忘記／重設密碼、確認 Email、確認新 Email、`/account/authorize`（產品導入口，含條款同意與重新登入）、帳號中心 | — | `/account/*` |

| 產品端整合：UniCou 分支 `feat/uniauth-integration`（自 main）已加 `UNICOU_AUTH` service binding 與型別化 client（`api/src/lib/uniauth.ts`），`AUTH_BACKEND=uniauth` 時 UniCou 的密碼與 Google/Apple 登入走 UniAuth（鏡像使用者列、同 id；預設 `local` 不變）；UniBooks 分支 `feat/uniauth-integration` 同樣以 `AUTH_BACKEND=uniauth` 切換密碼與 Google 登入；兩個產品都已消費事件佇列（`account.deleted`、`account.locked`；`account.merged` 兩個產品都會搬移自己的資料並回報（遇到規則拒絕時回報失敗與原因，UniAuth 保留兩個帳號）；UniCou 的 rebind 也走 UniAuth；同意畫面（`/account/authorize`）以 `?embed` 框架嵌入各 About 站的服務條款與隱私權聲明（網址由 vars `ABOUT_*` 設定；UniBooks-About 已加 embed 模式，分支 `feat/embed-mode`，CycleUni 自己的 About 站與 UniCou 網域尚未上線）；條款同意由產品畫面透過 RPC `getTerms`／`acceptConsents` 記錄到 UniAuth（UniCou 的 `POST /me/terms`；UniBooks 登入回 `terms_required`，`GET/POST /auth/terms`，Angular 畫面還沒做）），UniCou 的邀請改由 `createInvite` 取 id | — | — |

尚未實作：產品端帳號中心功能（passkey、學校 SSO、改密碼等）改走 UniAuth、SSO 帳號要 passkey 時的第二步頁面、SSO 帳號中心連結、頭像上傳、管理後台畫面、頁面的自動化測試
