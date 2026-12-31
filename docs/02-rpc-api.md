# UniAuth RPC 與 API 設計

> 狀態：已大致實作，本文件以 `api/` 的程式碼為準。未實作的項目一律標示「規劃中（尚未實作）」。前置：[00-concept.md](00-concept.md)（決定）、[01-schema.md](01-schema.md)（資料表）。

## 1. 三個介面

| 介面 | 對象 | 位置 | 驗證 |
| --- | --- | --- | --- |
| **RPC**（Service Binding）| UniBooks、UniCou 的 Worker | `env.AUTH.*` | 由 binding 決定身分（§2）|
| **HTTP API** | 託管登入頁、帳號中心、管理後台 | `https://cycleuni.com/account/api/*`（Hono，**沒有版本前綴**）| `__Secure-ua_sid` cookie（Path=/account）|
| **頁面** | 瀏覽器使用者 | `https://cycleuni.com/account/*`（靜態資產，SPA）| — |

`/account/api/*` 先跑 Worker（`run_worker_first`），其餘 `/account/*` 走 Static Assets（與兩個產品相同）。HTTP 與 RPC **共用同一組 service 層**，不各寫一份邏輯。

## 2. RPC 身分：每個產品一個 Entrypoint

不讓產品自報 `client_id`（可被偽造）。UniAuth 為每個產品匯出自己的 `WorkerEntrypoint` 子類，client 身分寫死在類別裡：

```jsonc
// UniBooks wrangler.jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniBooksClient" }]
// UniCou wrangler.jsonc
"services": [{ "binding": "AUTH", "service": "uniauth", "entrypoint": "UniCouClient" }]
```

```ts
// uniauth/api/src/rpc/index.ts
abstract class ClientRpc extends WorkerEntrypoint<Env> { abstract readonly clientId: 'unibooks' | 'unicou'; /* 全部方法 */ }
export class UniBooksClient extends ClientRpc { readonly clientId = 'unibooks' }
export class UniCouClient  extends ClientRpc { readonly clientId = 'unicou' }
```

- 新增產品＝新增一個子類與一列 `clients`；產品之間無法冒用彼此身分。
- 沒有對應 entrypoint 的呼叫者無法呼叫 RPC；`default` entrypoint 只有 `fetch`，沒有任何 RPC 方法。
- **除 `ping` 外，每個方法開頭都檢查 `clients.is_active`**，停用的產品一律得到 `common.errForbidden`。
- 所有方法的輸入都以 zod 驗證；格式錯誤回 `common.errValidation`（附 `fields`）。

### 2.1 結果與錯誤

RPC 例外跨 binding 序列化後會失真，所以**業務錯誤用回傳值**，只有程式 bug 才 throw：

```ts
type Ok<T>  = { ok: true; data: T };
type Err    = { ok: false; code: ErrorCode; status: number; fields?: Record<string,string>; extra?: Record<string,unknown> };
type Result<T> = Ok<T> | Err;
```

- `extra` 放呼叫者需要的結構化資料，例如 `auth.errConsentRequired` 的 `documents`、`auth.errGoogleAccountMismatch` 的 `rebindToken`。
- 沒預期到的例外（非 `AppError`）只記在 UniAuth 日誌，回 `common.errInternal`（500），不洩漏細節。
- `Err` 型別裡有 `retryAfterSec?` 欄位，但**目前沒有任何地方會設它**；被限流時只回 `common.errThrottled`（429），沒有等待秒數。
- `ErrorCode` 沿用 UniCou 的 `auth.errXxx` 命名。目前的全部代碼與狀態（`api/src/lib/errors.ts`）：

| 狀態 | 代碼 |
| --- | --- |
| 400 | `common.errValidation`、`auth.errTurnstileFailed`、`auth.errInvalidCode`、`auth.errInvalidRedirect`、`auth.errTokenInvalid`、`auth.errRebindTokenInvalid`、`auth.errSchoolSsoNoEmail`、`auth.errPasskeyChallenge` |
| 401 | `common.errUnauthorized`、`auth.errInvalidCredentials`、`auth.errSessionExpired`、`auth.errRecentSignInRequired`、`auth.errIdTokenInvalid`、`auth.errSchoolSsoFailed`、`auth.errPasskeyFailed` |
| 403 | `common.errForbidden`、`common.errForbiddenOrigin`、`auth.errAccountDisabled`、`auth.errAccountRestricted`（有制裁在生效；`extra:{kind,reasonCode,publicNote,expiresAt,appealUrl}`，安全鎖定的 `publicNote` 恆為 null，網頁登入回應同形）、`auth.errConsentRequired`、`auth.errSecondFactorRequired`、`auth.errEmailUnverified` |
| 404 | `common.errNotFound`、`auth.errSchoolSsoUnavailable` |
| 503 | `auth.errSchoolUnreachable`（學校系統沒有回應，[18](18-school-password.md)） |
| 409 | `common.errConflict`、`auth.errGoogleAccountMismatch`、`auth.errAppleAccountMismatch`、`auth.errIdentityTaken`、`auth.errLastSignInMethod`、`auth.errPasskeyLimit`、`auth.errPasskeyNeeded`、`auth.errStaffPasskeyRequired`（正式環境員工不能移除最後一種密碼以外的登入方式）、`auth.errPasswordNotSet`、`users.errEmailTaken`、`users.errUsernameTaken`、`users.errUsernameReserved` |
| 429 | `common.errThrottled`、`users.errUsernameCooldown` |
| 500／503 | `common.errInternal`／`common.errUnavailable`、`auth.errProviderNotConfigured` |

- 產品把 `Err` 轉成自己的 HTTP 回應即可，**不必重新對應語意**。

### 2.2 共用型別

```ts
interface AuthUser {                       // 產品本地快取（鏡像）的來源
  id: string; email: string; emailVerified: boolean;
  username: string | null; displayName: string; givenName: string|null; familyName: string|null;
  avatarUrl: string | null;                       // 任何人都能看的頭像；不是 everyone 時為 null
  picture: string | null; avatarVisibility: 'self'|'friends'|'everyone';  // 頭像本身與誰看得到；本人一律可看，給別人看之前先判斷
  locale: 'zh-TW'|'zh-HK'|'en';
  tokenVersion: number; profileVersion: number;   // profileVersion = users.updated_at，供產品判斷鏡像是否過期
  hasPassword: boolean; passkeyRequired: boolean;
}
interface AuthContext {                     // 本次登入的證據
  authTime: number;                         // 毫秒
  amr: ('pwd'|'google'|'apple'|'sso'|'passkey')[]; schoolId?: string;
  schoolClaims?: { affiliation?: string };   // 不含學號（08 P1）；要學號只能由本人操作時呼叫 getSchoolStatus
  nonce?: string;                           // 僅 exchangeCode：/authorize 帶入的 nonce
}
interface ExchangeResult { user: AuthUser; ctx: AuthContext; isNewToProduct: boolean; consentsRequired: ('cycleuni'|'unibooks'|'unicou')[] }
```

## 3. RPC 方法

所有輸入都是單一物件（`ping`、`getTerms` 除外）。下表為目前 `ClientRpc` 的**全部**公開方法。

### 3.1 登入與換票

| 方法 | 用途 |
| --- | --- |
| `ping()` → `{client, env}` | 連線檢查，回傳這個 binding 解析出的產品身分；不檢查 `is_active` |
| `exchangeCode({code, codeVerifier, redirectUri})` → `Result<ExchangeResult>` | 網頁與原生 App 的 SSO 主路徑（§4.1）。code 單次、60 秒、綁 `client_id`、`redirectUri` 與 PKCE；任何不符一律 `auth.errInvalidCode`。成功時 upsert `user_products`；帳號被鎖回 `auth.errAccountDisabled` |
| `signInWithIdToken({provider:'google'\|'apple', credential, nonce?, name?, givenName?, familyName?, clientIp?})` → `Result<ExchangeResult>` | 原生 App：產品後端轉送 ID token。依 `clients.google_audiences／apple_audiences` 驗 `aud`（**沒有 `platform` 欄位**，平台由 audience 清單涵蓋）；規則：已綁→登入；未綁→以已驗證 Email 對應並連結；否則建立。該帳號已有另一個 Google／Apple 時回 409 `auth.errGoogleAccountMismatch／errAppleAccountMismatch`，`extra = {rebindToken, email(遮罩), methods}`。姓、名只補空欄位，`displayName` 由姓名組成，`name` 只在兩者都沒有時使用；Google 的 `picture` 有變就更新 `avatarUrl`（[01](01-schema.md) §2.1） |
| `signInWithPassword({email, password, turnstileToken, clientIp?})` → `Result<ExchangeResult>` | 原生 App 的密碼登入（網頁走託管頁）。順序：Turnstile（缺 token 即失敗，`auth.errTurnstileFailed`）→ IP 限流 → 每地址限流 → 失敗鎖定 → 驗密碼（本站密碼，或以網域判斷出以密碼查核的學校時問學校系統，[18](18-school-password.md)；後者 `ctx.amr=['sso']`，學校沒回應回 `auth.errSchoolUnreachable`）；錯誤一律 `auth.errInvalidCredentials`（防列舉）。帳號要求 passkey 時回 `auth.errSecondFactorRequired`，產品改導向託管頁 |
| `rebind({rebindToken, proof, clientIp?})` → `Result<ExchangeResult>` | 換綁 Google／Apple；`proof` 為 `{type:'password', password}` 或 `{type:'google'\|'apple', credential, nonce?}`（帳號現有登入方式的證明）。沒有 `platform` 欄位 |
| `register({email, password, displayName, turnstileToken, clientIp?, locale?})` → `{status:'pending'}` | 原生 App 註冊（**統一開放**）。寄驗證信由 UniAuth 負責；無論地址是否已有帳號都回同樣結果。這裡沒有姓、名，所以 `displayName` 原樣存下，直到帳號有姓或名 |
| `requestPasswordReset({email, turnstileToken, clientIp?, locale?})` → `{status:'pending'}` | 忘記密碼；一律同樣結果（防列舉）。位址網域屬以密碼查核的學校時多回 `schoolPassword: true`（不論有無帳號）：學校密碼要在學校改 |
| `changePassword({userId, currentPassword, newPassword, locale?})` → `{status:'changed'}` | 產品內改密碼（產品已確認自己的 session 是近期登入，UniAuth 不再檢查）：驗證目前密碼（沒有密碼回 `auth.errPasswordNotSet`）、設新密碼、`token_version +1`、撤銷該使用者所有 UniAuth session |

`exchangeCode`、`signInWith*`、`rebind` 成功時都會 upsert `user_products`，並回 `isNewToProduct` 與 `consentsRequired`（缺哪份條款）。

> **規劃中（尚未實作）**：`startSso`（程式化起手校園 SSO；目前一律導向 `/account/authorize`）。

### 3.2 工作階段與帳號狀態

| 方法 | 用途 |
| --- | --- |
| `getStanding({userId})` → `Result<StandingResult>`（**新**，一次 `db.batch`＝一趟 D1）| 單一入口：`{userId, status:'ok'\|'locked'\|'deleted'\|'not_found', version, tokenVersion, restriction:{kind,reasonCode,publicNote,expiresAt,appealUrl}\|null, user?, staff:{roles,permissions,dormant}, school:{promptedAt,declared,verifications(無 eduEmail／studentNumber)}, terms:{current,accepted}, readAt}`，已依呼叫的產品過濾（看不到別的產品的角色，也看不到 `platform_admin`）。`version` ＝ `users.standing_version`；`tokenVersion` 另以 MAX 套用。`restriction.expiresAt`：任一生效制裁沒有結束時間則為 null，否則取最大者；到期**以本地時鐘為準**，到期後 `status` 已回 `ok`（由 UniAuth 惰性／cron 結算，不發事件）。登入結果（`ExchangeResult.standing`）與寫入類 RPC（`acceptConsents`、`declareSchool`、`startSchoolEmailVerification`（已驗證時）、`verifySchoolEmailWithGoogle`、`unbindSchoolVerification`、`verifyPasskeyRegistration`）的回應都帶同一份 `standing`（同一趟 batch，不多一次往返）。細節與消費端規則見 [11](11-standing-sync.md) |
| `checkSession({userId})` → `Result<{status:'ok'\|'locked'\|'deleted'\|'not_found', tokenVersion, consentsOutdated: boolean, user?, deletion?: 'account'\|'merged'}>` | 產品在 **refresh 輪替時**呼叫。輸入只有 `userId`（**不帶** tokenVersion）；產品自己比對回傳的 `tokenVersion` 與本地記錄，不同＝已改密碼／登出所有裝置，應撤銷整個 refresh family。`status='ok'` 時一併回最新 `user`（更新鏡像）。`status='deleted'` 時 `deletion` 說明原因：`'account'`＝本人刪除帳號，`'merged'`＝已併入另一個帳號（資料屬於留下的帳號）；無法確定時不帶此欄位。產品**只有**在 `'account'` 時才可據此刪除自己的資料（`account.deleted` 事件遺失時的補救），其他情況只撤銷 session |
| `setInitialUsername({userId, username})` → `Result<{username, profileVersion}>` | 使用者在產品內**第一次**輸入使用者名稱：只在帳號還沒有 username 時有效（之後要改或清除只能在帳號中心，受冷卻期限制）。規則同 `PUT /me/username`：`^@` 與大小寫先正規化，格式 `[a-z0-9_]{3,20}` 否則 `common.errValidation`；保留字 `users.errUsernameReserved`；已被占用 `users.errUsernameTaken`；已經有 username → `common.errConflict`；使用者不存在或已刪除 → `common.errNotFound`。稽核 `account.username_changed`（`actorKind='client'`、`client_id`＝呼叫的 binding）。不發事件；另一個產品在下一次 `getStanding`／`checkSession` 的 `user.username` 看到 |
| `setLocale({userId, locale})` → `Result<SetLocaleResult>`（`{locale, profileVersion}`）| 使用者在產品內選了語言：寫入 `users.locale`（**一句 UPDATE**，同時把 `updated_at` 設為現在，即 `profileVersion`）。`locale` 只能是 `zh-TW`／`zh-HK`／`en`，否則 `common.errValidation`；使用者不存在或已刪除 → `common.errNotFound`；產品被停用 → `common.errForbidden`。稽核 `account.locale_changed`（`actorKind='client'`、`client_id`＝呼叫的 binding、`detail={locale}`，不含個資）。**不發事件、不動 `standing_version`**（語言不屬於 standing）：另一個產品在下一次 `getStanding`／`checkSession` 的 `user.locale`（`profileVersion` 變大）看到新值，見 [11](11-standing-sync.md) §7 |
| `getAuthState({userId})` → `Result<{user, identities:[{provider, email, createdAt, schoolPassword?}]}>` | 產品的「我的登入方式」頁：帳號（`user.hasPassword` 看有沒有密碼）與已連結的 Google／Apple／學校身分，依連結時間排序。`schoolPassword: true` 只出現在可由我方查驗密碼的學校身分（[18](18-school-password.md)）：沒有本站密碼的人，產品可讓他用同一個密碼欄位確認身分（`reauthProof` 的 `password`）。不存在或已刪除 → `common.errNotFound`；停用 → `auth.errAccountDisabled` |
| `reauthProof({userId, proof})` → `Result<{user}>` | 產品內敏感操作前重新證明：`proof` 與 `POST /me/reauth` 相同（`{type:'password', password}` 或 `{type:'google'\|'apple', credential, nonce?}`），另可用這個帳號自己的通行密鑰 `{type:'passkey', challengeId, response, origin}`（選項取自 `passkeyLoginOptions`）。ID token 以**本產品**的 audiences 驗證，且必須是這個帳號已連結的身分。密碼錯或別人的 token → `auth.errInvalidCredentials`（密碼錯計入登入鎖定）；token 無效 → `auth.errIdTokenInvalid`；別人的通行密鑰 → `auth.errPasskeyFailed`；`passkey_required` 的帳號只用密碼 → `auth.errSecondFactorRequired`（同登入；已連結的 Google／Apple 可以）；沒有本站密碼、連結了以密碼查核的學校帳號者，`password` 就是學校密碼，且學校回的必須是同一個身分；不存在或已刪除 → `common.errNotFound`；有制裁生效 → `auth.errAccountRestricted`；停用 → `auth.errAccountDisabled`。成功時寫稽核 `account.reauth`。**不連結、不建立任何東西，也不改 UniAuth 自己 session 的 `auth_time`**：新的時間由產品記在自己的 session |

**失敗策略（fail-open 有上限）**：`checkSession` 因 UniAuth 故障而丟例外時，產品最多沿用「上次成功檢查」`CHECK_GRACE`（建議 6 小時）；超過才拒絕 refresh。產品在 refresh 資料列記 `auth_checked_at`。這是產品端的責任，UniAuth 沒有對應程式。

> **規劃中（尚未實作）**：`checkSessions`（批次版）、`revokeAll`（產品端登出所有裝置）。產品也可以導向 `/account/authorize?prompt=login&max_age=…` 取得新的 `authTime`（§4.3），原生 App 則用上面的 `reauthProof`。

### 3.3 資料讀取

| 方法 | 用途 |
| --- | --- |
| `getProfiles({userIds})` → `Record<id, {displayName, username, avatarUrl}>` | 他人的顯示資料（聊天、評價、成員名單）。最多 200 筆，**不含 email**；不存在、已刪除、已鎖定的帳號直接不出現在結果中。產品短暫快取（建議 5 分鐘）|
| `resolveUsername({username})` → `{userId}\|null` | `/@username` 個人頁；去掉開頭 `@`、轉小寫後比對 |
| `listSchools({regionCode?, since?})` → `{version, schools[]}` | 學校主檔。不帶 `since` 只回啟用中的；帶 `since`（先前回答的 `version`）只回有異動的，**含已停用**。產品放 KV |
| `getSchool({id})` → 學校或 `null`；`matchSchoolByEmail({email})` | 學校查詢與以信箱網域比對（母網域也算）|
| `listSsoSchools()` → `[{id, buttonLabel}]` | 已啟用校園 SSO、且學校仍啟用的學校，給產品畫「用學校帳號登入」按鈕（與 HTTP `GET /sso/schools` 同一份清單，只回 id 與按鈕文字；名稱等由產品從 `listSchools` 鏡像取得）|

> **規劃中（尚未實作）**：`getUser`（完整 `AuthUser`）。產品需要自己的 `AuthUser` 時用 `checkSession`。

### 3.4 條款、邀請、合併

| 方法 | 用途 |
| --- | --- |
| `getTerms()` → `{documents:[{document, version}]}` | 這個產品需要同意的文件（`cycleuni` 加上該產品自己的）與目前版本，先給使用者看再呼叫 `acceptConsents` |
| `acceptConsents({userId, documents:[{document, version}]})` → `{missing}` | 使用者在產品自己的畫面同意條款（1～3 筆）。只能同意 `cycleuni` 與本產品的文件，否則 `common.errForbidden`；版本必須是目前版本，否則 409 `common.errConflict`（`fields.version='outdated'`）；使用者不存在 `common.errNotFound`。回傳仍缺的文件 |
| `createInvite({email, displayName?, expiresAt?})` → `{userId, created, activated, expiresAt}` | UniCou 名冊／TA 邀請：建立或延長待啟用帳號。`expiresAt`（毫秒）是到期日，沒給是 14 天，最多 180 天，不在未來 → `common.errValidation`；已有的較晚日期不會被縮短，回傳實際存下的日期。地址已有正式帳號時不動它（`created=false, activated=true, expiresAt=null`），只記下產品使用關係。邀請者不是參數，產品身分取自 binding |
| `createInvites({invites:[{email, displayName?}], expiresAt?, locale?})` → `[{userId, created, activated, expiresAt}]` | 一次邀請整份名冊，最多 200 人（超過 → `common.errValidation`）。依輸入順序逐筆回傳，每筆規則與 `createInvite` 相同；同一地址重複出現時回傳同一個結果，名稱以第一筆為準。`expiresAt`、`locale` 套用到全部。整批在同一個交易內完成 |
| `extendInvites({userIds, expiresAt})` → `{invites:[{userId, expiresAt}], activated}` | 延長本產品的待啟用帳號（最多 500 個 id；同樣最多 180 天、不縮短），`invites` 是實際存下的日期，`activated` 是期間已認領的帳號。別的產品的、已刪除的或不存在的 id 兩邊都不列。`expiresAt` 不在未來時不延長任何帳號，產品清理過期邀請前用這個方式先問誰已認領 |
| `ackMerge({requestId, ok, reason?})` → `{status}` | 產品回報已搬完 `account.merged` 事件對應的資料（`ok=true`）或做不到（`ok=false`，附原因）。冪等；只有請求中列出的產品可回報，否則 `common.errNotFound`（§5）|

### 3.5 Passkey（Related Origin Requests）

Passkey 的 RP ID 固定為 `cycleuni.com`。產品頁面（例如 `https://unibooks.app`）要用同一把 passkey，靠 WebAuthn 的 Related Origin Requests：瀏覽器在 `https://cycleuni.com/.well-known/webauthn` 看到該來源被列入，就允許在那個來源上以 `cycleuni.com` 為 RP ID 完成儀式。儀式本身由產品頁面的瀏覽器執行（`navigator.credentials.get／create`），產品後端只轉送下列 RPC。

**來源規則**：每個方法都帶瀏覽器看到的 `origin`（`location.origin`）。UniAuth 只接受 `SITE_ORIGIN` 與**呼叫者這個產品自己在 `CLIENT_ORIGINS`（部署設定）的來源** 的逐字相等比對；不符回 403 `common.errForbiddenOrigin`（在消耗 challenge 之前檢查），通過後只把這一個來源交給 WebAuthn 函式庫驗 `clientDataJSON.origin`。產品的手機 App 也走同一組方法：iOS 的來源就是 `SITE_ORIGIN`（`origin` 省略即可），Android 是 `android:apk-key-hash:…`，要先寫進 `CLIENT_ORIGINS`（[04](04-deployment.md) §10.2；不會公布在 `/.well-known/webauthn`）。HTTP 路由（`/account/api/*`）仍然只接受 `SITE_ORIGIN`。產品停用（`isActive=false`）時所有方法回 `common.errForbidden`。

| 方法 | 用途 |
| --- | --- |
| `passkeyLoginOptions({origin?, clientIp?})` → `{challengeId, options}` | 登入用的 `PublicKeyCredentialRequestOptions`（`rpId=cycleuni.com`、`userVerification=required`、不帶 `allowCredentials`＝可探索憑證）。challenge 存 Durable Object，10 分鐘、單次。`origin` 省略視為 `SITE_ORIGIN`。`clientIp` 套登入類 IP 限流 |
| `signInWithPasskey({challengeId, response, origin, clientIp?, turnstileToken?})` → `Result<ExchangeResult>` | `response` 是瀏覽器的 `AuthenticationResponseJSON`。成功回與 `signInWithPassword` 相同的 `ExchangeResult`（`ctx.amr=['passkey']`、`isNewToProduct`、`consentsRequired`）。passkey 本身已含兩個因素，所以 `passkey_required` 的帳號也能直接登入。失敗：`auth.errPasskeyChallenge`（過期／已用）、`auth.errPasskeyFailed`、`auth.errAccountDisabled`。`turnstileToken` 接受但不要求（與 HTTP 路由相同，passkey 無法被猜測） |
| `listPasskeys({userId})` → `{passkeys:[{id, name, deviceType, backedUp, createdAt, lastUsedAt, aaguid, provider, iconLight, iconDark}]}` | 該使用者的 passkey。`provider` 是建立它的密碼管理器或裝置名稱（依 `aaguid` 查內建清單，例如 `Google Password Manager`），`iconLight`／`iconDark` 是圖示的絕對網址（`https://cycleuni.com/account/passkey-icons/…`，兩者可能相同）；`aaguid` 為 null、全零或不在清單時，這三個欄位都是 null；清單中少數項目有名稱但沒有圖示 |
| `passkeyRegistrationOptions({userId, origin})` → `{challengeId, options}` | 註冊用選項（`residentKey=required`、`userVerification=required`、排除已註冊的）。最多 10 把：`auth.errPasskeyLimit` |
| `verifyPasskeyRegistration({userId, challengeId, response, origin, name?, locale?})` → `{id, name}` | `response` 是 `RegistrationResponseJSON`；challenge 必須是同一個 `userId` 領的（否則 `auth.errPasskeyChallenge`）。沒給 `name` 時用提供者名稱，查不到才用 `Passkey`。成功寫 `passkey.added` 稽核並寄「新增 passkey」通知信給使用者 |
| `renamePasskey({userId, id, name})` → `{id, name}` | 名稱 1～60 字（去頭尾空白）；不是這位使用者的 passkey 回 404 |
| `deletePasskey({userId, id})` → `{status:'deleted'}` | 與 HTTP 相同：刪除後若沒有任何登入方式（其他 passkey、Google／Apple 綁定、密碼）回 409 `auth.errLastSignInMethod`；刪掉最後一把 passkey 會自動關閉 `passkey_required` |

提供者清單與圖示來自社群維護的 [passkey-authenticator-aaguids](https://github.com/passkeydeveloper/passkey-authenticator-aaguids)，用 `node scripts/sync-passkey-icons.mjs` 更新（產生 `api/src/lib/passkey-providers.json` 與 `web/public/account/passkey-icons/`，兩者都進版控；圖示檔名是內容雜湊，可永久快取）。

管理類方法（`list／registration／verify／rename／delete`）與 `changePassword` 一樣：**產品要先確認自己的 session 是近期登入**，UniAuth 不再檢查（HTTP 版用 `RECENT_WINDOW`）。管理類方法以 `passkey:<userId>` 限流（每分鐘 10 次）。

**`GET https://cycleuni.com/.well-known/webauthn`**（Worker 直接回應，不在 `/account` 底下；`wrangler.jsonc` 有獨立路由，並列入 `assets.run_worker_first`）：

```json
{ "origins": ["https://unibooks.app", "https://unicou.app"] }
```

內容動態取自所有**啟用中**產品在 `CLIENT_ORIGINS` 的來源聯集：只收 https、去重、排除 `SITE_ORIGIN`、必須是純來源（無路徑／查詢）。規格限制最多 5 個不同的可註冊網域標籤（`unibooks.app` 的標籤是 `unibooks`），超過的來源會略過並在日誌留下警告。`Cache-Control: public, max-age=300`，不設 cookie。修改來源：改 `api/wrangler.jsonc` 的 `CLIENT_ORIGINS` 並部署，之後最長 5 分鐘生效（瀏覽器另有自己的快取）。

**產品端必須**：先以 `PublicKeyCredential.getClientCapabilities()` 檢查 `relatedOrigins` 是否為 true，不支援（Firefox、舊版 Chrome／Safari、部分密碼管理器）就隱藏 passkey 按鈕，退回密碼／Google／Apple，或導向 `/account` 託管頁（那裡的來源就是 `cycleuni.com`，不需要 related origins）。

**使用者資料的寫入不開 RPC**：改個人資料、使用者名稱、Email、密碼（除產品內的 `changePassword`）、連結／解除登入方式、passkey（除 §3.5 的管理方法）、合併、刪除帳號，一律在 `/account` 帳號中心（UniAuth 網域）進行，產品只放連結。這樣 RP ID、cookie 範圍與 CSP 都集中在一處。

> **規劃中（尚未實作）**：`updateProfile`、`setUsername`、`acceptConsent`（單數；現為 `acceptConsents`）、`getRequiredConsents`（現為 `getTerms`）、`deleteAccount`（RPC 版；刪除目前只有 HTTP `DELETE /me`）。

### 3.6 學校驗證（信箱、學生證、宣告的學校）

設計與規則見 [06-school-verification.md](06-school-verification.md)。**使用者資料寫入不開 RPC 的原則（§3.5 末）對這一組是例外**：這些操作發生在產品畫面內（賣書前驗證、設定頁），而且資料是 UniBooks 原有的功能。與 `changePassword`、`acceptConsents` 同一信任模型：`userId` 由產品擔保它已確認自己的 session；UniAuth 只檢查該帳號存在且啟用。圖片位元組**永遠不會**經 RPC 回傳給產品。

時間皆 epoch 毫秒；`regionCode` 大小寫不拘（回傳一律大寫）；學校 id 是主檔 id（`TW-NTU`）。

```ts
type SchoolMethod = 'email' | 'google' | 'staff' | 'student_id';
interface VerificationView {            // 單一使用者自己看的完整資料
  id: string; regionCode: string; schoolId: string; method: SchoolMethod;
  eduEmail: string | null; studentNumber: string | null;
  verifiedAt: number; lastReverifiedAt: number | null; expiresAt: number | null;
  active: boolean;                       // 沒被解除或撤銷
  live: boolean;                         // active 且尚未過 expiresAt（過期不會發事件，產品自己判斷）
}
interface StudentIdRequestView {
  id: string; regionCode: string; schoolId: string; studentNumber: string;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  rejectReason: string; createdAt: number; updatedAt: number; reviewedAt: number | null;
}
interface SchoolStatus {
  userId: string; promptedAt: number | null;
  declared: { regionCode: string; schoolId: string; updatedAt: number }[];
  verifications: VerificationView[];
  studentIdRequests: StudentIdRequestView[];   // 每個地區最新一筆
}
interface SchoolBrief {                         // 批次、給別人看的徽章用：只有有效的驗證，沒有信箱與學號
  declared: { regionCode: string; schoolId: string }[];
  verifications: { regionCode: string; schoolId: string; method: SchoolMethod; expiresAt: number | null }[];
}
```

| 方法 | 輸入 → 輸出 |
| --- | --- |
| `getSchoolStatus` | `{userId, regionCode?}` → `SchoolStatus`。使用者不存在或已刪除 → `common.errNotFound` |
| `getSchoolStatuses` | `{userIds[≤200], regionCode?}` → `Record<userId, SchoolBrief>`。**沒有任何資料的使用者不出現**；只含**有效**驗證與宣告學校（賣家徽章、`isVerifiedIn` 的批次版）|
| `declareSchool` | `{userId, regionCode, schoolId: string \| null, skip?: boolean}` → `{declared: {regionCode, schoolId} \| null, promptedAt}`。`skip:true`（不需 `schoolId`）只記錄「已問過」。有**有效驗證**的地區：改成別校或清除 → `school.errLockedByVerification`；學校不存在／停用／不屬該地區 → `school.errUnknownSchool`；地區不存在 → `common.errValidation`（`fields.regionCode`）|
| `startSchoolEmailVerification` | `{userId, eduEmail?, regionCode?, locale?}` → `{status:'sent', eduEmail, schoolId}` 或 `{status:'verified', eduEmail, schoolId, verification}`。給 `eduEmail`：寄連結到**校園信箱**（`account_link` kind `schoolEmail`，24 小時）；該地址若就是帳號**已確認**的登入信箱則立即驗證（不寄信）。省略 `eduEmail`、給 `regionCode`：續期已綁地址（沒有 → `school.errNoEmailToRenew`）。錯誤：`school.errNotSupported`（網域無對應學校）、`school.errEmailTaken`、`common.errThrottled`（每使用者 10/分鐘、每校園地址 6/小時、每使用者 6/小時）、`common.errValidation`（`fields.eduEmail`：不是單一合法地址）|
| `confirmSchoolEmail` | `{id, token}` → `{status:'verified'\|'already', userId, regionCode, schoolId, expiresAt}`。無效／過期／被新連結取代 → `auth.errTokenInvalid`；確認當下地址已被別人占用 → `school.errEmailTaken`。託管頁用的是同一個函式的 HTTP 版（§6.1）|
| `verifySchoolEmailWithGoogle` | `{userId, credential, nonce?}` → `VerificationView`。以該產品的 `CLIENT_GOOGLE_AUDIENCES` 驗 token；要求 `email_verified`、信箱網域在該校 `google_domains`、且 `hd` 為該校網域（個人 Google 帳號沒有 `hd`，一律拒絕）。錯誤：`school.errGoogleDomain`、`auth.errEmailUnverified`、`auth.errIdTokenInvalid`、`school.errEmailTaken`（該 Google 帳號已是別人的登入方式，或地址被占用）|
| `unbindSchoolVerification` | `{userId, regionCode}` → `{status:'unbound'}`。沒有有效綁定 → `school.errNotVerified`。宣告學校保留；該信箱仍屬於這一列（別的帳號不能用）|
| `submitStudentIdVerification` | `{userId, schoolId, studentNumber, contentType: 'image/jpeg'\|'image/png'\|'image/webp'\|'image/gif', image: Uint8Array \| ArrayBuffer}` → `StudentIdRequestView`（`status:'pending'`）。**產品先檢查自己的政策（該校是否開放學生證驗證）**。檢查順序與錯誤：`school.errUnknownSchool`、`school.errInvalidStudentNumber`（去空白、大寫後 `^[A-Z0-9-]{4,20}$`）、`school.errAlreadyVerified`（該地區已有有效驗證）、`school.errPending`、`common.errThrottled`（每使用者 24 小時 5 次）、`school.errImageType`（類型不支援，或位元組的魔術數字與 `contentType` 不符）、`school.errImageInvalid`（空）、`school.errImageTooLarge`（> 5 MiB）|
| `cancelStudentIdVerification` | `{userId, regionCode}` → `{status:'cancelled'}`；沒有審核中 → `school.errNoPending`。刪除照片 |

審核與撤銷**不在 RPC**，在管理 API（§6.4）。通知產品的是事件（§5）。

### 3.7 員工角色（[07-admin-roles.md](07-admin-roles.md)）

產品的管理後台留在產品，但**角色資料在 UniAuth**。兩個 entrypoint 都有；只回答**自己產品**的角色與權限（`unibooks.*`／`unicou.*`），不會洩漏別的產品或 UniAuth 後台的角色。

| 方法 | 輸入 → 輸出 |
| --- | --- |
| `getStaffScopes` | `{userId}` → `{dormant:boolean, roles:[{role, scopeType:'global'\|'region'\|'school', scopeValue}], permissions:{[permission]: {global:boolean, regions:string[], schools:string[]}}}`。帳號鎖定／停用／刪除或沒有角色 → 空的 `roles`／`permissions`。只回帶有本產品權限的角色，`permissions` 只含本產品的（07 §6）。**休眠角色**：正式環境中，持有該產品角色但還沒有 passkey 的帳號 → 空的 `roles`／`permissions` 且 `dormant:true`（本機開發與測試不適用；只看該產品的角色，不洩漏別的產品）|
| `checkStaff` | `{userId, permission, regionCode?, schoolId?}` → `{allowed:boolean, scope: {global,regions,schools} \| null}`。`permission` 須是自己產品的（`unibooks.admin`／`unibooks.staff`；`unicou.admin`／`unicou.school_admin`／`unicou.school.{view,sources,import,teaching,audit}`），否則 `common.errForbidden`。給 `regionCode`／`schoolId` 時檢查是否在範圍內（`global` 一律通過）|

產品每個管理請求直接問最簡單；要快取就只快取「允許」、TTL ≤ 60 秒，收到 `staff.changed` 就清（07 §6）。

## 4. 流程

### 4.1 網頁 SSO（authorization code + PKCE）

```
瀏覽器        產品(unibooks.app)            UniAuth(cycleuni.com/account)
  │ 點「登入」      │                                 │
  │──────────────► │ 產生 state、PKCE verifier        │
  │ ◄── 302 /account/authorize?client_id&redirect_uri&state&code_challenge&code_challenge_method=S256&nonce
  │────────────────────────────────────────────────► │ 已有 ua_sid？→ 頁面直接 POST /authorize
  │                                                   │ 否 → 顯示登入頁（密碼/Google/Apple/校園SSO/passkey）
  │ ◄──────────────── 302 redirect_uri?code&state ────│
  │──────────────► │ AUTH.exchangeCode(code, verifier, redirectUri) ─►│
  │                │ ◄── {user, ctx, isNewToProduct, consentsRequired}
  │                │ 建立/更新本地 users 鏡像、發本地 session（refresh family）
  │ ◄── Set-Cookie（產品自己的）                       │
```

- `/account/authorize` 是**靜態頁**；它從網址讀取參數，**直接把欄位 POST 到 `/account/api/authorize`**（沒有 `request` 識別碼，也沒有 `GET /authorize/context`）。
- `POST /authorize` 欄位：`client_id`、`redirect_uri`、`state`、`code_challenge`、`code_challenge_method`（只接受 `S256`）、`nonce?`、`prompt?`（只接受 `login`）、`max_age?`（整數秒，**30～86400**）、`require?`（只接受 `passkey`：session 的 `amr` 沒有 passkey 就回 `auth.errSecondFactorRequired`，託管頁改要求使用者用 passkey 登入；供不能用跨站 passkey 的瀏覽器改走本站來源）。回 `{redirect}`（已帶 `code` 與 `state`）。
- `redirect_uri` 必須**精確**等於 `CLIENT_REDIRECT_URIS` 其中之一，否則 `auth.errInvalidRedirect`（client 不存在或停用也是這個代碼）；`state` 由產品綁瀏覽器（cookie）驗證；`nonce` 帶回 `ctx.nonce`。
- **code**：單次、**60 秒**、存在 Durable Object（`CodeStore`）內原子消耗，只存 code 的雜湊；綁 `client_id`、`redirect_uri`、PKCE challenge。
- **新鮮度**：`prompt=login` 要求 session 的 `authTime` 在 **2 分鐘**內（頁面會讓使用者重登）；`max_age=N` 要求在 N 秒內；兩者並用取較小值。不符回 401 `auth.errRecentSignInRequired`。
- **`fresh=1`（只有託管頁讀取，不送到 API）**：產品在這個瀏覽器登出後，下一次登入時帶上（與 `prompt=login` 一起）。頁面先結束這個瀏覽器在 UniAuth 的登入（`POST /auth/logout`），再到登入頁重新登入；登入後回來的網址不再帶它。`prompt=login` 單獨使用時會接受 2 分鐘內的登入，剛登入又登出的人因此會替下一位作答。登出失敗時停在錯誤訊息，不發 code。
- `POST /authorize/cancel`（不需要 session）：使用者在託管頁按「取消，回到 {product}」時呼叫。欄位：`client_id`、`redirect_uri`、`state`。`redirect_uri` 必須與登記的完全相同（同 `POST /authorize`，所以頁面不會變成開放轉址），回 `{redirect}`，帶 `error=access_denied` 與原本的 `state`（RFC 6749 §4.1.2.1）。產品的 callback 要把它當成「使用者取消」，回到登入前的畫面，不顯示錯誤。成本：一次 D1 讀取（`clients`），沒有寫入；只用平台的 IP 計數器限流，不呼叫 DO。
- **條款同意在核發 code 之前（已決定）**：`POST /authorize` 檢查 `cycleuni` 與該產品文件的最新版本，缺的回 403 `auth.errConsentRequired`，`documents` 列出缺哪些；頁面顯示後以 `POST /consents` 同意，再重送 `POST /authorize`。正常情況下產品拿到 code 時已同意，所以 `exchangeCode` 的 `consentsRequired` 通常是空陣列（但 code 核發後、兌換前若條款改版，仍可能非空；`signInWith*` 路徑也會用到，產品導向 `/account/authorize` 或用 `getTerms`／`acceptConsents` 補同意）。條款改版時既有使用者在下次 `/authorize` 補同意；已發出的本地 session 不受影響，到 refresh 時 `checkSession` 回 `consentsOutdated` 才強制重新導向。
- `login_hint`、`school` 等其他網址參數**目前沒有實作**（規劃中）；校園 SSO 從登入頁選校進入。

### 4.2 原生 App（UniCou Flutter）

| 情境 | 路徑 |
| --- | --- |
| Google／Apple | App 原生 SDK 取 ID token → UniCou API `POST /auth/google｜apple` → `AUTH.signInWithIdToken` → 產品發 session |
| 密碼 | App 表單 → UniCou API → `AUTH.signInWithPassword` |
| 校園 SSO／passkey／需要託管頁的情境 | App 用系統瀏覽器（ASWebAuthenticationSession／Custom Tabs）開 `/account/authorize`，`redirect_uri` 為 UniCou 的 Universal Link／App Link；App 取得 `code` 後送 UniCou API，同 §4.1 的 `exchangeCode` |

兩條路最後都是「產品後端呼叫 RPC → 產品發本地 session」，App 不直接和 UniAuth 對話。

### 4.3 敏感操作的重新驗證

產品要求「最近登入」（改刪帳號、綁定等）時：產品導向 `/account/authorize?prompt=login&max_age=300`（`max_age` 最小 30），回來的 `ctx.authTime` 寫入本地 session。產品的 `requireRecentSignIn` 比對這個時間，不再自己實作各種 proof。

UniAuth 自己的帳號中心則用「**10 分鐘內算最近登入**」（`RECENT_WINDOW`），超過回 401 `auth.errRecentSignInRequired`，頁面以 `POST /me/reauth` 重新證明後（密碼，或已連結的 Google／Apple）把 session 的 `auth_time` 更新為現在。

### 4.4 產品本地鏡像

為了避免列表頁每筆都打 RPC，產品保留**唯讀鏡像**欄位（`email`、`display_name`、`username`、`avatar_url`、`locale`）與 `auth_token_version`、`auth_profile_version`、`auth_checked_at`：

- 鏡像只在 `exchangeCode`／`signInWith*`／`rebind`／`checkSession` 回傳時更新，**不由產品直接修改**。
- 產品要改這些欄位，導向帳號中心（`/account`）；之後下一次 `checkSession` 以 `profileVersion` 發現異動並更新鏡像。
- 這些欄位在產品的 `users` 表是 UniAuth 的快取，不是來源；遷移時 UniBooks 現有欄位自然成為初始鏡像。

### 4.5 FedCM（瀏覽器的帳號選擇視窗）

產品網頁可以請瀏覽器顯示「目前在 CycleUni 登入的帳號」，使用者選了就登入，不必離開頁面。UniAuth 是 FedCM 的身分提供者（`api/src/routes/fedcm.ts`）；瀏覽器不支援或使用者關掉視窗時，產品照舊走 §4.1 的轉址。

| 端點 | 作用 |
|---|---|
| `GET /.well-known/web-identity` | 指向唯一的設定檔。必須在 `cycleuni.com` 根網域，`wrangler.jsonc` 有獨立路由並列入 `run_worker_first` |
| `GET /account/api/fedcm/config.json` | 其餘端點、登入頁與圖示 |
| `GET /account/api/fedcm/accounts` | 這個瀏覽器登入的帳號（沒有登入回 401）；瀏覽器不會透露是哪個產品在問 |
| `GET /account/api/fedcm/client-metadata` | 產品的條款與隱私權頁 |
| `POST /account/api/fedcm/assertion` | 使用者選了帳號：`params`（JSON）帶 `redirect_uri`、`code_challenge`、`nonce?`，回 `{token}`。`token` 就是 §4.1 的授權碼，產品用同一個 `exchangeCode` 兌換；`redirect_uri` 必須已登記，且來源等於發問頁面的 `Origin` |

- 有條款還沒同意時，回 `{continue_on}`：瀏覽器用小視窗開 `/account/authorize?…&fedcm=1`，同意後把授權碼交回產品頁。
- 瀏覽器發這些請求時只帶 `SameSite=None` 的 cookie。`__Secure-ua_sid` 維持 `Lax`；另有同值的 `__Secure-ua_fedcm`，路徑只限 `/account/api/fedcm`，其他路由不讀它。帳號與換碼端點只接受 `Sec-Fetch-Dest: webidentity`，網頁無法自己送出這個標頭。
- 登入、登出時回 `Set-Login`，讓瀏覽器知道有沒有人登入；沒人登入就不會來問。用既有 session 導回產品（`POST /authorize`）或讀取帳號資料（`GET /me`、`/me/overview`）時也會重送，讓舊的 session 或遺失狀態的瀏覽器恢復提示。
- 產品頁的 CSP `connect-src` 要允許 `https://cycleuni.com`。

UniAuth 登入頁自己的 Google 登入也用 FedCM：確認沒有人登入後，請瀏覽器自動跳出 Google 的帳號視窗（GIS `prompt()`，`use_fedcm_for_prompt`；Chrome／Edge 125 以上）。其他瀏覽器、瀏覽器裡沒有 Google 帳號、或使用者剛關掉視窗時，就只有頁面上的 Google 按鈕。

按下 Google 按鈕是另一種視窗：網頁直接呼叫 `navigator.credentials.get`，用 `mode: "active"` 與 Google 的 `config/active.json`（`googleChooser()`，`web/src/lib/social.ts`），視窗在畫面中央；瀏覽器沒有登入 Google 時，改開 Google 的登入小視窗。GIS 只替 Google 自己畫的按鈕開這種視窗，所以我們的按鈕自己呼叫。憑證同樣送 `POST /auth/google`。降級：瀏覽器不支援、或一秒內就失敗，立即轉址登入；使用者關掉視窗則留在登入頁，再按一次就轉址。帳號首頁的「連結 Google」仍用轉址。

## 5. UniAuth → 產品的事件

不做反向 binding（避免循環相依與部署順序問題），改用 **每個產品一條 Queue**（UniAuth 是 producer，`wrangler.jsonc` 不列 consumer，由各產品 Worker 的 `queue()` 消費）：

| Queue | 消費者 |
| --- | --- |
| `uniauth-events-unibooks` | UniBooks Worker `queue()` |
| `uniauth-events-unicou` | UniCou Worker `queue()` |

```ts
type AuthEvent =
 | { type: 'account.deleted'; userId: string }                                   // 產品匿名化自己的資料
 | { type: 'account.merged';  requestId: string; fromUserId: string; toUserId: string } // 產品搬資料，失敗要重試且須冪等；搬完呼叫 AUTH.ackMerge
 | { type: 'account.locked';  userId: string }                                   // 立即撤銷本地 session（不必等 refresh）
 | { type: 'school.changed';  version: number }                                  // 使 KV 學校快取失效
 | { type: 'consent.changed'; document: string; version: string }               // 條款改版
 | { type: 'profile.changed'; userId: string }                                   // 誰看得到頭像變了：用 checkSession／getStanding 重讀這個人的 AuthUser（不帶快照，也不帶個資）
 | { type: 'staff.changed'; userId: string; product: 'unibooks' | 'unicou' }      // 該產品的員工角色變了：清掉 userId 的快取，再問 getStaffScopes（07-admin-roles.md §7）
 // 學校驗證（06-school-verification.md §8）。只是訊號：收到就重讀 getSchoolStatus，不要把事件當狀態差量
 | { type: 'school.verified'; userId; regionCode; schoolId; method: 'email'|'google'|'staff'|'student_id'; verifiedAt: number; expiresAt: number | null }
 | { type: 'school.verification_revoked'; userId; regionCode; schoolId; reason: 'unbound' | 'admin' }
 | { type: 'school.declared'; userId; regionCode; schoolId: string | null }
 | { type: 'school.student_id_decided'; userId; regionCode; requestId; status: 'approved' | 'rejected'; rejectReason?: string }
 // 90 天清除（06 §5.1）後：保有校園信箱／學號副本的產品（目前只有 UniBooks）刪掉該人的副本。無個資、無快照、不是 standing 變動（08 P3）
 | { type: 'school.pii_cleared'; userId: string; clearedAt: number };
type AuthEventMessage = AuthEvent & { eventId: string; at: number; v: number };   // at 為毫秒；v 為訊息格式版本（目前 1，見 §9）
```

- **`school.pii_cleared`**：只送給 `PII_MIRROR_PRODUCTS`（UniBooks）中、該使用者有 `user_products` 紀錄者；每人一則，用 `sendBatch`（每批 ≤ 100 則）；不經 `publishEvent`、不帶 `standing`；消費端冪等（清掉該人的 `edu_email`／`student_number`，再收一次無影響）；未知型別的舊消費端會略過。
- **收件者**：`account.deleted`／`account.locked`、`profile.changed` 與四個 `school.*` 使用者事件只送給該使用者有 `user_products` 紀錄的產品；`account.merged` 送給兩個帳號用過的產品；`school.changed`、`consent.changed` 送給所有產品；`staff.changed` 只送給事件內 `product` 指定的那個產品（不看 `user_products`）。
- **快照事件（`UA_STANDING=mirror`，預設）**：所有「關於某位使用者」的事件（`account.deleted`、`account.locked`、新的 `account.unlocked`、`sanction.created`、`sanction.lifted`、`standing.changed`、`staff.changed`、`school.verified`／`verification_revoked`／`declared`／`student_id_decided`）都帶 `standing: Standing`（該產品過濾後的快照，含 `version`）。消費端規則：**`standing.version` 大於本地才套用**（嚴格大於；相同＝重複，不做事），`tokenVersion` 另以 MAX 套用。事件型別由狀態轉換決定：未受限→受限＝`account.locked`；已受限再加＝`sanction.created`；仍受限但解除其中一筆＝`sanction.lifted`；最後一筆解除＝`account.unlocked`；員工 passkey 變動＝`standing.changed{reason:'passkey'}`；帳號合併後＝`standing.changed{reason:'resync'}`。**制裁到期不發事件**。`consent.changed` 多了 `publishedAt`（排序鍵）。內部備註、校園信箱、學號、`lock_reason` 不會出現在任何事件。`UA_STANDING=legacy`：舊形狀（無 `standing`）、不送新事件型別，供部署期間回退。
- **去重與重送（交易式 outbox）**：每則帶 `eventId`，消費端必須**冪等**。改變狀態的那個 transaction（`runBatch`）同時為每個收件產品寫入一列 `event_outbox`（`attempts = 0`），列內只存事件草稿（type、userId 與該型別帶的少數 id），**不存快照**；commit 之後走快路徑：組快照、送 Queue、成功就刪列。快路徑沒跑完（Worker 在 commit 後死掉、讀快照失敗）或 Queue 拒收，列就留著，由單一的 `OutboxRetry` Durable Object alarm（1、5、30、120、360 分鐘退避，每輪最多 100 筆）與每日 cron 以**同一個 `eventId`** 重送，重送時才組快照（版本只會更新，鏡像不會倒退）。`attempts = 0` 的新列給快路徑 30 秒，之後 drain 才接手。drain 以一條 `UPDATE … WHERE (id, product) IN (SELECT … FOR UPDATE SKIP LOCKED)` 領列並設 5 分鐘租約，alarm 與 cron 同時跑也不會重複送。沒有 batch 可併的呼叫點由 `publishEvent` 先寫列再讀快照。超過 7 天未送出的列會被丟棄，但每列都先以 `console.error` 記一行 `{"metric":"uniauth.outbox.expired",…}`（應設告警）；`account.deleted` 與 `school.pii_cleared`（產品必須刪掉該人的資料）**永不丟棄**，只每輪記 `uniauth.outbox.stuck`。事件是快路徑而非唯一路徑：產品也在 refresh 時用 `checkSession` 對帳。
- **學校事件的規則**：無序、可能重複；**驗證過期不發事件**（事件與 `getSchoolStatus` 都帶 `expiresAt`，產品自己判斷）；帳號合併提交後，UniAuth 對留下的帳號重發其所有有效驗證的 `school.verified` 與所有 `school.declared`（產品回 `ackMerge` 時學校資料還沒搬）。
- **cron**：只有 `17 3 * * *`，每日執行 outbox 兜底、到期 suspension 結算、清理（§5.2）與學校資料維護（§5.2）。
- **合併（目前實作）**：`POST /me/merge` 建立 `merge_requests`（1 小時逾時）。UniBooks 與 UniCou 目前沒有共同資料表，所以**第一版最多只有一個產品知道這兩個帳號**：兩個帳號都沒有產品使用紀錄時立即完成（`status:'done'`）；剛好一個產品時發 `account.merged`，等該產品 `ackMerge` 後才提交；兩個以上產品回 409 `common.errConflict`（`fields.merge='cross_product'`）；已有進行中的合併回 409（`fields.merge='pending'`）。`ackMerge(ok=false)` 或逾時 → 請求 `failed`，兩個帳號都保留。**制裁不能靠合併洗掉**：被併走的帳號有生效中的制裁（`is_active=0` 或有未解除、未到期的 `account_sanctions`）時，`POST /me/merge` 直接回 `auth.errAccountDisabled`，什麼都不動；若制裁是在請求等待產品 ack 期間才加上的，提交時把生效中的制裁**複製到留下的帳號**（新列、同種類／理由／備註／到期，留下的帳號 `is_active=0`、`token_version+1`、session 撤銷），已解除或已到期的留在舊帳號當歷史。跨產品合併（需要多個產品兩階段 ack）列 P2 之後，**規劃中（尚未實作）**；`canMerge` 詢問也沒有實作。
- **合併是原子的**：提交時身分、passkey、同意紀錄、產品使用紀錄的搬移、被併帳號的退役、撤銷其 session，與把請求標為 `done` 在**同一個資料庫 transaction**（`runBatch`）內，任一步失敗則請求仍是 `pending` 可重試。
- **有 passkey 保護（`passkey_required`）的帳號不能被併入**：連結對方的 Google／Apple 時，或呼叫 `POST /me/merge` 時，來源帳號要求 passkey 都回 409 `auth.errPasskeyNeeded`（只憑一個 Google／Apple token 或一組學校密碼不足以吸收它）。
- **何時給 `mergeToken`**（`takenByAnother`，10 分鐘、只能用一次、只給發起的帳號）：帳號頁連結 Google／Apple、以學校密碼連結、或學校轉址回來的連結，剛證明的那個身分屬於另一個帳號時。三條路條件相同：發起者 Email 已確認；對方不要求 passkey；**發起者還沒有同一種登入方式**（否則合併會丟掉剛證明的那一個，這時只回 `auth.errIdentityTaken`，不附 token）。**以學校證明時另有一條**：學校能以自己的任何帳號登入（重設密碼、帳號名改給別人），而合併無法復原，所以對方必須只有這個學校帳號（沒有密碼、其他登入方式、passkey、員工角色），否則一樣不附 token。學校轉址的 token 不進網址，放在 `__Secure-ua_merge` cookie（HttpOnly、`SameSite=Strict`、`Path=/account/api/me/merge`、10 分鐘），回到 `/account?link=sso:merge`。
- **伺服器不拒絕的情形**：來源帳號是站務或學校管理員（角色直接清掉、不移交）；兩個帳號各有一個校園帳號（只可能經 Google／Apple 的證明走到，留下帳號的保留，另一個刪除）。

### 5.2 資料保留（每日 cron 清理）

- 未確認的邀請（`invite_expires_at` 已過）與**從未確認、從未登入、沒有任何第三方身分或 passkey 的自行註冊帳號（14 天）**；連帶刪除其 session、token、同意紀錄、合併請求。
- 已過期的一次性 token 與 session（過期後 1 天）。
- `audit_events`：**365 天**。
- `mail_sent`（寄信去重 id）：**7 天**。
- 學校管理員邀請（`staff_invites`）：過期 30 天、或接受 30 天後。
- 已結束（非 `pending`）的 `merge_requests`：30 天。
- 學校資料（[06](06-school-verification.md) §5）：審核中超過 **30 天**的學生證申請自動取消並刪圖；已決定或取消的申請照片當下刪除（失敗由每日 cron 重試）；`rejected`／`cancelled` 的申請列 **365 天**後刪除（`approved` 保留，但學號在驗證失效滿 90 天後清除）；bucket 內沒有任何列指向、且超過 1 天的物件（孤兒）掃除；驗證到期前 **30 天**寄一次提醒信（每個 `expires_at` 一次）。驗證失效（解除、撤銷、到期未續期）滿 **90 天**清除校園信箱、學號與撤銷原因（06 §5.1）。帳號刪除時全部學校資料（含已核准的學號）與照片，以及員工角色，一併刪除。

## 6. HTTP API（`/account/api`）

通用規則：

- JSON。路徑一律在 `/account/api` 之下，**沒有 `/v1`**。請求欄位多為 snake_case（`display_name`、`rebind_token`、`challenge_id`、`merge_token`、`current_password`），`PATCH /me` 與 RPC 一樣用 camelCase。
- **錯誤格式**：`{"error":{"code":"auth.errXxx","fields":{…},…extra}}`。**沒有 `message`**，文字由前端依 `code` 決定；`fields` 只在有欄位錯誤時出現；`extra`（如 `documents`、`mergeToken`、`rebindToken`）直接展開在 `error` 物件內。壞掉的 JSON 回 400 `common.errValidation`、`fields:{_:'invalid_json'}`；找不到路徑回 404 `common.errNotFound`。
- **唯一不是 JSON 的寫入**：`POST /me/school/student-id` 的本文就是照片（`Content-Type: image/*`）。跨站要送這種型別或自訂標頭都得先過 preflight，而本 API 從不放行。
- **CSRF**：所有非 `GET`／`HEAD` 的請求，若帶 `Origin` 必須等於 `SITE_ORIGIN`（`https://cycleuni.com`），且 `Sec-Fetch-Site` 不得為 `cross-site`，否則 403 `common.errForbiddenOrigin`；兩個標頭都沒有的請求（curl、測試）放行，因為它們不帶瀏覽器 cookie。
- 所有回應 `Cache-Control: no-store`，並加 `secureHeaders` 預設標頭。
- 限流超過一律 429 `common.errThrottled`（見 §7）。

### 6.1 公開

| 方法 路徑 | 說明 |
| --- | --- |
| `GET /health` | `{ok:true}` |
| `GET /config` | 顯示用設定：`about`（三份 About 網址）、`terms`（各文件目前版本）、`turnstile_site_key`、`google_client_ids`、`apple_services_id`、`apple_enabled` |
| `POST /school/email/confirm` | 託管頁 `/account/verify-school-email` 在使用者點信件連結後呼叫：`{id, token}` → 200 `{status:'verified'\|'already', userId, regionCode, schoolId, expiresAt, school}`，`school` ＝ `{id, regionCode, code, name, translations:{<lang>:{name}}}`（頁面顯示學校名稱；找不到時 `null`）；無效 400 `auth.errTokenInvalid`。**只接受 POST**（連結被郵件掃描器開啟不會消耗 token）；per IP 限流 |
| `GET /sso/schools` | 已啟用校園 SSO 且學校啟用的清單 `{schools:[{id, name, regionCode, translations, buttonLabel, domains}]}`。`domains` 是已核准、且仍在該校網域內的 `emailDomains`：登入頁、註冊頁與帳號頁在瀏覽器裡用輸入的 Email 網域（完全相同才算）找出學校，不送出地址、也沒有任何「這個地址有沒有帳號」的查詢；同一網域列在兩校時不判斷。只列跳轉的學校；另有以密碼查核的學校時多回 `password: true` |

| `GET /schools?region=` | 啟用中學校的**公開名稱清單** `{version, schools:[{id, regionCode, code, name, translations:{<lang>:{name}}}]}`；不含信箱網域與 SSO；`Cache-Control: public, max-age=300, s-maxage=300`；`region` 不分大小寫，省略＝全部 |

> **規劃中（尚未實作）**：`GET /authorize/context`（授權頁取得 client 名稱；頁面直接用網址參數）。

### 6.2 登入與註冊（建立／更新 `ua_sid`）

| 方法 路徑 | 說明 |
| --- | --- |
| `POST /auth/login` | `{email, password, turnstile, client_id?}`（`client_id`：登入後要去的產品，只寫進 `auth.login` 稽核；不認得的值忽略。`/auth/google`、`/auth/passkey/verify`、`/auth/second-factor/verify` 相同；整頁轉址與學校登入從 `return` 讀出）；錯誤一律 `auth.errInvalidCredentials`；以密碼查核的學校用同一個請求（[18](18-school-password.md)），另有 `auth.errSchoolUnreachable`，學校帳號的次數用完回 429，帳號規則的錯誤同學校跳轉登入。成功回 `{user}` 並設 `ua_sid`；帳號要 passkey 時不設 cookie，回 `{secondFactor:{challengeId, options}}` |
| `POST /auth/register` | `{email, password, display_name, given_name?, family_name?, turnstile}`（有姓或名時 `display_name` 由伺服器重組，送來的值不採用），寄驗證信，一律 202 `{status:'pending'}` |
| `POST /auth/google` | `{credential, nonce, name?}`（網頁 GIS 回傳；姓、名讀 ID token；Apple 只走下面的轉址登入），邏輯同 `signInWithIdToken`，回應同 `/auth/login` |
| `GET /sso/start?school=&return_to=` → 302 | 以 PKCE＋nonce 導向學校 IdP，設 `__Secure-ua_sso` 綁定 cookie（10 分鐘）；失敗回 302 到 `/account/login?sso_error=<code>` |
| `POST /sso/start` | 頁面自己用：`{school, return_to?, lang?, hint?}` → `{location}`，cookie、限流同上，跨站請求拒絕；地址不出現在本站網址。`hint` 是輸入的 Email：只有網域屬於該校、且 scopes 含 `openid` 時作為 `login_hint` 送給學校，否則略過；不記錄、不儲存。失敗回 JSON 錯誤。`GET` 版留給別處的連結 |
| `GET /sso/callback` | 驗 state／nonce／簽章（帳號頁發起的連結見 §6.3），建立或連結 `sso` identity、建立 session，302 回 `return_to`；失敗回 `/account/login?sso_error=<code>`；要 passkey 的帳號不建立 session，改走下面的「轉址登入的第二步」。該校網域外、學校標示 `email_verified` 的新地址：建立**未確認**帳號、寄確認信（信中寫出學校名稱），回 `sso_error=auth.errEmailUnverified`，確認後才能用學校登入；確認前再登入只重寄（受寄信上限）。測試登入的回呼只記錄結果，302 到 `/account/admin/school-sign-in?school=&test=`（[07](07-admin-roles.md) §15） |
| `GET /auth/{google｜apple}/start?return=&lang=`、`POST /auth/{google｜apple}/callback` | 登入頁按鈕用的整頁轉址登入：state＋nonce 綁 `__Secure-ua_oauth` cookie（10 分鐘）；成功 303 回 `return`，失敗回 `/account/login?return=…&auth_error=<code>`（取消為 `cancelled`）；已連結的帳號不需要第二步（即使開了兩步驟驗證）。只有 Email 相符、尚未連結的帳號若要求 passkey，仍回 `auth_error=auth.errSecondFactorRequired`，不連結也不進第二步 |
| `GET /auth/google/start?link&lang=` → `/account?link=ready`、`POST /me/identities/google/redirected` | **帳號首頁連結 Google**。start 要有 session，且只接受本站發起（`Sec-Fetch-Site`）；callback 不登入也不連結，只把 ID token 放進 `__Secure-ua_link`（HttpOnly、`SameSite=Strict`、`Path=/account/api/me/identities`、5 分鐘，並記下發起的帳號），回到帳號首頁後由頁面呼叫後者，檢查與 `POST /me/identities/google` 相同。取消或失敗回 `/account?link=<cancelled｜code>` |
| `POST /auth/second-factor/options` | **轉址登入的第二步**。學校驗證成功但帳號要 passkey 時，callback 只設 `__Secure-ua_2fa`（HttpOnly、`SameSite=Lax`、`Path=/account/api/auth`、5 分鐘，對應 Durable Object 內的單次紀錄）並 303 到 `/account/login?return=…&second_factor=1`（網址不含任何憑證）。登入頁呼叫這支（無參數）換得 `{secondFactor:{challengeId, options}}`，之後同密碼登入：`POST /auth/second-factor/verify`，再前往 `return`。只能領一次；沒有 cookie、過期或用過回 400 `auth.errPasskeyChallenge`。session 與 `auth.login` 稽核都在 verify 通過後才寫，`amr` 為 `[sso, passkey]`，學校資訊照樣帶進 session |
| `POST /auth/passkey/options`、`POST /auth/passkey/verify` | discoverable credential 登入；verify 為 `{challenge_id, response}`，challenge 10 分鐘內有效（登入頁讓它在 Email 欄位的建議裡等候，9 分鐘換新） |
| `POST /auth/second-factor/verify` | `passkey_required` 的第二道驗證 `{challenge_id, response}`；challenge 來自登入回應（或 `/auth/second-factor/options`）的 `secondFactor`，2 分鐘內有效，一個 challenge 只能試一次 |
| `POST /auth/logout`、`POST /auth/logout-all` | 清 `ua_sid`；`logout-all`（需登入）另 `token_version +1` 並撤銷全部 session |
| `POST /auth/password/forgot`、`POST /auth/password/reset` | forgot `{email, turnstile}` 一律 202 `{status:'pending'}`（防列舉；網域屬以密碼查核的學校時多回 `schoolPassword: true`）；reset `{id, token, password}` → 204，成功後 `token_version +1`、撤銷全部 `auth_sessions` |
| `POST /auth/email/verify` | `{id, token, password, locale?}`，消耗 `verify_email` token → 204。密碼由**開啟連結的人**在頁面上設定；註冊時填的密碼不會生效（註冊的人可能不是信箱主人），只開啟連結不會確認任何事 |
| `POST /auth/email/change` | `{id, token}`，確認改 Email（連結寄到新信箱）→ 204；完成後全部重新登入 |
| `POST /authorize` | 需登入。確認授權並核發 code（§4.1）→ `{redirect}` |
| `POST /consents` | 需登入。`{document, version}` 同意條款 → 204；版本不是目前版本回 409 |

### 6.3 帳號中心（需登入；per user 限流，見 §7）

| 方法 路徑 | 說明 | 需最近登入 |
| --- | --- | --- |
| `GET /me`、`PATCH /me` | 讀：`AuthUser` 加 `identities`、`passkeys`（數量）。寫：`displayName／givenName／familyName／locale／avatarUrl／avatarVisibility`（任一個）；`avatarVisibility` 改變時發 `profile.changed`。`displayName` 由伺服器以姓、名重組，送來的值只在兩者最後都空時採用 | — |
| `PUT /me/username` | `{username\|null}` 設定或更換；`users.errUsernameTaken／Reserved／Cooldown` | — |
| `POST /me/reauth` | `{type:'password', password}` 或 `{type:'google'\|'apple', credential, nonce?}`；成功 → 204，session 的 `auth_time` 更新為現在。正式環境的站務人員不能用密碼（403 `auth.errSecondFactorRequired`，頁面改去登入頁）：後台的加強驗證讀同一個時間 | — |
| `POST /me/identities/google｜apple` | `{credential, nonce?}` 連結；屬於另一帳號時回 409 `auth.errIdentityTaken`＋`mergeToken`（對方要 passkey 則 `auth.errPasskeyNeeded`）| ✔ |
| `POST /me/identities/sso` | 以密碼查核的學校送 `{address, password}` → `{linked:true}`（原地完成，不跳轉）；否則 `{school, hint?}` → `{location}` ＋ `__Secure-ua_sso` cookie：在帳號頁連結校園帳號。同上一列：要有已確認 Email 的帳號；已有校園帳號回 409 `common.errConflict {provider:'already_linked'}`。學校的回應一樣進 `GET /sso/callback`：瀏覽器的 session 須仍是發起的帳號；不登入、不建立帳號、不依 Email 找帳號。學校給的 Email 不必與帳號相同、也不必在該校網域，只記在 identity 上（`email_verified` 只在網域屬於該校或學校標示 `email_verified` 時為 1）。結束回 `/account?link=sso:<linked｜cancelled｜merge｜code>`（別人的：可合併時 `merge` 並附 cookie，否則 `auth.errIdentityTaken` 或 `auth.errPasskeyNeeded`，見 §5；以密碼查核的同樣回 409＋`mergeToken`）。稽核、通知信、員工身分生效與手動連結 Google 相同 | ✔ |
| `DELETE /me/identities/{provider}` | 不可移除最後一種方式（`auth.errLastSignInMethod`）；解除 Google 時一併清掉來自 Google 的頭像 | ✔ |
| `POST /me/merge` | `{merge_token?}` → `{requestId, status:'done'\|'pending'}`（200／202）；省略時用學校轉址留下的 `__Secure-ua_merge` cookie，兩者皆無回 `auth.errTokenInvalid`。見 §5 | ✔ |
| `GET /me/merge/{id}` | 查合併請求 `{requestId, status, reason}`；逾時顯示 `failed`／`timeout` | — |
| `POST /me/school/email` | `{address, locale?}` → `{status:'sent'\|'verified', eduEmail}`（202／200）。與 RPC `startSchoolEmailVerification` 同一服務、同樣限流（06 §4.1）；信裡是**連結**，不是驗證碼，且不帶 `from` | ✔ |
| `POST /me/school/student-id` | 本文＝照片（JPEG／PNG／WebP／GIF，上限 5 MiB），標頭 `X-School-Id`、`X-Student-Number`（不放網址）→ 201 `{status:'pending'}`。與 `submitStudentIdVerification` 同一服務與檢查（06 §4.4）| ✔ |
| `DELETE /me/school/student-id/{region}` | 撤回該地區審核中的申請並刪照片（`school.errNoPending`）| ✔ |
| `PUT /me/password`、`DELETE /me/password` | `{password, current_password?}`／`{current_password?}` 設定／修改／移除密碼（移除須仍有其他登入方式）；其他瀏覽器登出，本機保留 | ✔ |
| `POST /me/email` | `{email}` 申請改 Email，寄確認信到新信箱；一律 202（地址已有帳號時改寄通知，不透露）| ✔ |
| `POST /me/passkeys/register/options｜verify`、`DELETE /me/passkeys/{id}` | 最多 10 把；清單在 `/me/overview` 的 `passkeys`，欄位同 §3.5 `listPasskeys`；verify 為 `{challenge_id, response, name?}` → 201 `{id, name}`，省略 `name` 時用提供者名稱 | 註冊／刪除 ✔ |
| `PATCH /me/passkeys/{id}` | `{name}` 改名（去頭尾空白後 1～60 字，否則 400）→ `{id, name}`；不是自己的 passkey 回 404 | — |
| `PUT /me/passkey-required` | `{required: boolean}`，至少有一把 passkey 才能開 | ✔ |
| `DELETE /me/sessions/{id}` | 撤銷一個 UniAuth 登入裝置（清單在 `/me/overview` 的 `sessions`），`token_version +1`，各產品下次 refresh 失效 | — |
| `GET /me/overview` | 帳號首頁的全部資料，一次讀完：`{me, passkeys, sessions, products, school}`。`me` 同 `GET /me`，`products` 是用過的產品（`user_products`），`school` 是自己的學校狀態（讀不到時為 null）：`{userId, promptedAt, declared:[{regionCode, schoolId, updatedAt}], verifications:[{id, regionCode, schoolId, method, eduEmail, studentNumber, verifiedAt, lastReverifiedAt, expiresAt, active, live}], studentIdRequests:[每地區最新一筆 {id, regionCode, schoolId, studentNumber, status, rejectReason, createdAt, updatedAt, reviewedAt}], schools:{[schoolId]: {id, regionCode, code, name, translations}}}`（`schools` 是上面提到的每所學校的名稱，頁面不必再查）。信箱與學號是本人自己的資料；失效滿 90 天後會是 `null`（06 §5.1）| — |
| `DELETE /me` | 軟刪除帳號並發 `account.deleted`，見 §6.5 | ✔ |

> **規劃中（尚未實作）**：`POST /me/avatar`（頭像上傳，R2）。

### 6.4 管理（員工角色；正式環境**所有員工**的 session 須帶 passkey，否則 `auth.errSecondFactorRequired`）

每個 `/admin/*` 路由都有對應的**權限**，由員工角色授予（[07-admin-roles.md](07-admin-roles.md)）；沒有任何 UniAuth 後台權限的帳號一律 403 `common.errForbidden`，缺權限同。路由預設只接受 global 授權；寫明接受地區或學校授權的路由只處理範圍內的資料（07 §5）：範圍外的單一物件回 404，只有地區授權的人指定範圍外的 `region` 回 403 `admin.errRegionForbidden`。管理後台（`admin/`，`/account/admin`）同源呼叫這些路由，先呼叫 `GET /admin/me`。

| 方法 路徑 | 權限／說明 |
| --- | --- |
| `GET /admin/me` | 任一後台權限。`{user:{id,email,displayName}, roles:[{id,role,scopeType,scopeValue}], permissions:{[permission]:{global,regions,schools}}, products:[…], draftsWaiting?}`（`permissions` 只列 UniAuth 後台權限；`products`＝有任何角色的產品；`draftsWaiting`＝等待核准的登入設定數，只給全域 `schools.sso`）|
| `GET /admin/staff/roles` | 任一員工。角色目錄 `{roles:[{role, product, scopes, permissions}]}` |
| `GET /admin/staff?user=&role=` | `staff.read`。`{staff:[{id, role, scopeType, scopeValue, grantedBy, createdAt, user:{id,email,displayName}}]}`（含平台管理員，`id`＝`platform_admin:<userId>`）|
| `POST /admin/staff` `{userId, role, scopeType?, scopeValue?}` | `staff.manage`。→ 201 `{id}`；`common.errValidation`／`errNotFound`／`errConflict` |
| `DELETE /admin/staff/{id}` | `staff.manage`。→ 204；最後一位平台管理員 → 409 `admin.errLastPlatformAdmin` |
| `GET /admin/schools/{id}/staff` | `school_staff.read`（可為學校授權）。`{staff:[{id, userId, name, email, role, createdAt, dormant}], invitations:[{id, email, role, createdAt, expiresAt, expired}]}`；`expired`＝連結已不能用（過期，或邀請人已無資格） |
| `POST /admin/schools/{id}/staff` `{email, role}` | `school_staff.manage`＋最近登入。→ 201 `{invitation}`；平台管理員對已確認帳號 → 201 `{grant:{id}}`。409 `admin.errInviteLimit`（或已有該角色時 `common.errConflict`）、429 |
| `PATCH／DELETE /admin/schools/{id}/staff/{grantId}` | 同上。`PATCH {role}`、`DELETE` → 204；409 `admin.errLastSchoolOwner`、`common.errConflict` |
| `DELETE /admin/schools/{id}/invitations/{inviteId}`、`POST …/resend` | 同上。撤回 204；重寄 200 `{invitation}`（新 token，舊連結失效） |

| 方法 路徑 | 說明 |
| --- | --- |
| `GET /admin/users?q=&state=&cursor=` | `users.read`。**`platform_admin`**：不帶 `q` 就是全部帳號，依建立時間新到舊（同一毫秒再依 id）每頁 50 筆，`q`（Email 開頭／username 開頭／id，至少 2 字）與 `state`（`active`／`locked`／`deleted`）縮小同一份清單；回 `{users, total, nextCursor}`，下一頁把 `nextCursor` 帶進 `cursor`（之後的頁不再回 `total`，最後一頁 `nextCursor` 為 `null`）。**其他持有者**（`user_support`、`auditor`）：一定要有 2 字以上的 `q`（否則 400 `fields.q='too_short'`），只回 `{users}`、最新 50 筆；帶 `state` 或 `cursor` 回 403。稽核 `admin.users_listed`（沒有 `q`）或 `admin.users_searched`，只記筆數與 `state`，不記查詢文字與游標 |
| `GET /admin/users/{id}` | `users.read`。單一帳號；**不顯示密碼雜湊與 token**。稽核 `admin.user_viewed` |
| `POST /admin/users/{id}/lock｜unlock` | `users.lock`。舊入口保留：lock 建立 `security_lock`（內部備註 `{reason}`，稽核不含原因），unlock 只解除 security_lock（沒有可解除的，或仍有其他制裁而維持鎖定 → 409 `common.errConflict`，`fields.user='locked_by_other_sanction'`）|
| `GET /admin/users/{id}/sanctions` | `users.read`。含 `internalNote` 的員工檢視 |
| `POST /admin/users/{id}/sanctions` `{kind, reasonCode, publicNote?, internalNote?, expiresAt?, appealUrl?}` | `security_lock` 需 `users.lock`；`ban`／`suspension` 需 `users.ban`（`platform_admin`、`user_support`）。ban／suspension 必填 `publicNote`；suspension 必填 `expiresAt`（> 現在 60 秒、≤ 5 年）；對員工帳號另需 `staff.manage`；對自己 → 409；最後一位平台管理員 → 409 `admin.errLastPlatformAdmin`。同一個 batch：寫制裁、`is_active=0`、`token_version+1`、結束 session、寫稽核；之後發事件 |
| `GET /admin/sanctions/review-due`、`POST /admin/sanctions/{id}/review` | `users.ban`。永久停權（`ban`、未解除、帳號未刪）距 `reviewed_at`（從未複審則 `starts_at`）超過 2 年者的清單（最多 200 筆）；review → 204，寫 `reviewed_at` 與稽核 `admin.sanction_reviewed`（detail 只有 `sanctionId`、`kind`），不改 `standing_version`、不發事件；非生效中的 `ban` → 409 `fields.sanction='not_a_ban_in_force'`，不存在 → 404 |
| `POST /admin/sanctions/{id}/lift` `{reason?}` | 同上權限規則 → 204；已解除 → 409，不存在 → 404 |
| `POST /admin/schools`（單筆新增，body 同匯入的單筆 item，→ 201 `{school}`）、`PUT /admin/schools/{id}`（單筆修改：`name`、`translations`、`city`、`email_domains`、`student_email_domain`、`google_domains`、`is_active`，沒帶的欄位保留；`region`、`code`、主網域不可改，帶了 → 400；不存在 → 404）| `schools.write`。與匯入共用同一個規劃／寫入器：異動時 `schools.version +1`、該校 `version` 更新、發 `school.changed`，產品鏡像照舊以 `since` 取得；校驗失敗（未知地區／城市、網域屬別校、主網域已存在）→ 422 `{errors}` 且不寫入。每次實際異動寫一筆稽核（`admin.school_create`／`admin.school_edit`，`targetId`＝學校 id，edit 的 `detail.changes` 為變動欄位）。**不提供刪除**：停用用 `is_active:false`（產品以 `since` 取得後自行處理）|
| `GET /admin/schools?region=`、`POST /admin/schools/import` | `schools.read`／`schools.write`。學校主檔（含停用；全域授權的清單每校另有 `noOwner`＝已啟用登入或有管理員、但沒有帳號可用的負責人，與 `draftWaiting`）與 SchoolList 匯入：`{action:'preview'\|'apply', items[1..500]}`；有錯誤時回 422 且不寫入；每次異動 `version +1` 並發 `school.changed` |
| `GET /admin/regions` | `schools.read`。啟用中的地區：名稱、城市，以及學校名稱要翻譯的語言 `languages`（TW `zh-TW`、HK `zh-HK`；`name` 本身是英文）。語言寫在程式（`services/schools.ts`），不在資料庫 |
| `GET /admin/schools/source?url=` | `schools.write`。抓 CycleUni 在 GitHub 公布的清單，回 `{items}`，不寫入。只收 `https://raw.githubusercontent.com/CycleUni/…`（其他 → 400），不跟隨轉址，上限 2 MB、10 秒；抓不到 → 503 |
| `GET／PUT／DELETE /admin/schools/{id}/sso` | `schools.sso`（平台管理員；學校負責人與資訊人員限自己的學校，見下方「學校登入設定」）。校園 OIDC 設定；`client_secret` 只寫不讀（AES-GCM 密封）。`emailDomains` 只能是該校在 `school_domains` 的網域或其子網域（否則 400，欄位 `emailDomains`）；已存有密鑰時，`tokenEndpoint` 換了 origin 必須重新給 `clientSecret` 或設 `null`（否則 400，欄位 `clientSecret`）|
| `GET /admin/clients` | `clients.read`。產品設定（唯讀，沒有修改的路由）：`redirectUris`、`allowedOrigins`、`googleAudiences`、`appleAudiences`、`isActive`，都來自部署設定（`lib/client-config.ts`，[04](04-deployment.md) §5.1） |
| `GET /admin/student-id-requests?status=&region=&school=&before=&limit=` | 學生證審核佇列 `{pendingCount, requests[]}`（`before` 為 `createdAt` 游標，`limit` ≤100）；`student_id.review`，**限地區範圍** |
| `GET /admin/student-id-requests/{id}`、`GET …/{id}/image` | `student_id.review`（限地區）。詳情（含同校同學號的其他帳號）；照片位元組（`private, no-store`、`nosniff`、`CSP: sandbox`，每次讀取寫稽核 `admin.student_id_image_viewed`）|
| `POST /admin/student-id-requests/{id}/approve`、`…/reject` `{reason}` | `student_id.review`（限地區）。→ 204。核准與驗證寫入同一個 D1 batch；刪圖、寄信、發 `school.verified`／`school.declared`／`school.student_id_decided`。`school.errAlreadyDecided`、`school.errStudentNumberTaken`（409）|
| `GET /admin/school-verifications?user=&region=&school=&active=`、`POST …/{id}/revoke` `{reason}` | `school_verification.read`／`.revoke`（限地區）。驗證查詢；撤銷 → 204、寄信、發 `school.verification_revoked`（`reason:'admin'`）|
| `GET /admin/audit` | `audit.read`。稽核查詢：`actor`、`action`、`target`、`before`、`limit`、`school`（只看一所；學校授權者指定範圍外的學校 → 404） |
| `GET /admin/settings`、`PUT /admin/settings/{key}` | `settings.read`／`settings.write`。`{value}`；白名單只有 `username.cooldown_days`、`signup.paused` |
| `GET /admin/terms` | `terms.read`。每份文件的目前版本、已同意人數、歷史版本 |
| `POST /admin/terms/{document}` | `terms.publish`。發布新版本 `{version, note?}` → 204：版本已存在回 409；發 `consent.changed`，所有人下次 `/authorize` 重新同意 |

> **規劃中（尚未實作）**：`POST／PATCH /admin/schools`（逐筆新增與修改學校，目前只能用 `import`）、`POST /admin/clients`（新增產品＝新增子類與資料列，不經 API）。

**受邀的人**（`/account/school-invite?id=…&token=…` 信件連結；token 只放在 POST 內文；與其他連結頁相同的來源、內文大小與 IP 限制）：

| 方法 路徑 | 說明 |
| --- | --- |
| `POST /staff-invites/preview` `{id, token}` | 不需登入。`{schoolName:{name, translations}, role, email(遮罩), expiresAt}`；400 `admin.errInviteInvalid` |
| `POST /staff-invites/accept` `{id, token}` | 需登入。`{schoolId, role}`；依序：400 `admin.errInviteInvalid`、409 `admin.errInviteOtherAddress`、403 `auth.errSecondFactorRequired`、401 `auth.errRecentSignInRequired` |
| `GET /me/school-roles` | 需登入。`{roles:[{id, role, createdAt, school}]}` |
| `DELETE /me/school-roles/{grantId}` | 需最近登入。→ 204；409 `admin.errLastSchoolOwner`（07 §14） |

**學校登入設定**（權限與規則見 [07](07-admin-roles.md) §15）：`GET /admin/schools/{id}/sso` → `{sso, draft, canApprove}`（`draft`＝信任欄位＋`hasSecret, version, createdAt, createdBy:{id,name}`；沒有設定的學校是 `sso: null`）。`PUT` 同輸入、同回應；`POST …/sso/draft/approve {version}`；`DELETE …/sso/draft` → 204。`POST …/sso/discover {issuer}` → `{authorizationEndpoint, tokenEndpoint, userinfoEndpoint, jwksUri, scopes}`（每人每小時 20 次）。`way` 是 `password` 時的 `password` 欄位見 [18](18-school-password.md)，以 `POST …/sso/test {account, password}` 直接回 `{result}`（每人每小時 20 次，`problem` 另有 `anyPassword`）；跳轉的 `POST …/sso/test` → `{location, testId}` 與綁定 cookie；`GET …/sso/test/{testId}` → `{claims, mapped, problem}` 一次（`problem`：錯誤碼、`changed` 或 null）。

### 6.5 刪除帳號的跨產品阻擋

`DELETE /me`（需最近登入）目前的實作：**軟刪除**——釋放 Email、使用者名稱、名稱、頭像與所有登入方式，保留資料列讓產品的外鍵仍有指向，`token_version +1`，**刪除**（不只撤銷）該人的 `auth_sessions`、`user_consents`、`user_products`（`account_sanctions` 與 `audit_events` 保留，見 08 P2），發 `account.deleted`（收件產品在同一個 transaction 內、刪除 `user_products` 之前讀取，並先鎖住帳號列，所以刪除當下才登入的產品也收得到）。UniAuth **不詢問**各產品（`AUTH.beforeDelete` 並未實作，反向詢問會引入兩階段刪除的複雜度）；產品消費事件時，若遇到無法匿名化的情況（如主授教師）**改為保留課程並標示已刪除使用者**，不阻擋。代價是產品要把「不可阻擋的刪除」納入設計；使用者應先在各產品完成必要動作（如 UniCou 的課程移交）。

## 7. 限流與防濫用

限流超過一律回 `common.errThrottled`（429），**沒有 `retryAfterSec`**。以下是程式碼實際有的：

| 範圍 | 規則 | 備註 |
| --- | --- | --- |
| 登入類：RPC `signInWithPassword`／`signInWithIdToken`／`rebind`／`register`／`requestPasswordReset`，HTTP `/auth/login｜google｜apple｜rebind｜register｜password/forgot`、`/auth/passkey/*`、`/auth/second-factor/options｜verify`、`/sso/start｜callback` | per IP **6000/min**（校園 NAT，承襲 UniCou `LOGIN_IP_LIMIT`）；IPv6 以 **/64** 為單位計（`ipKey`，IPv4-mapped 位址視為其 IPv4）| RPC 的 IP 由產品以 `clientIp` 傳入（信任 binding 的呼叫者）；沒傳就不限 |
| 寄信類（註冊、忘記密碼；RPC 與 HTTP 同） | **送 Turnstile 前**先過 `UNIAUTH_PRECHALLENGE_IP_LIMIT`（12000/分，不與登入額度共用）；每 IP（IPv6 /64）**每小時 `MAIL_IP_PER_HOUR`（預設 10，正式環境 200）、每日 `MAIL_IP_PER_DAY`（預設 50，正式環境 200）**封，不論寄給誰；每位址每小時 6 封，位址以 `canonicalMailbox` 計（去掉 `+tag`；Gmail 另去掉點、`googlemail.com` 視為 `gmail.com`；存的位址不變）；若設了 `MAIL_DAILY_CAP`（**預設關閉**；正整數才啟用，讀 `mail_sent`、KV 快取 60 秒），全平台 24 小時內已寄達該數量時，註冊與忘記密碼都回 503 `common.errUnavailable`；「已有帳號」通知每收件人 24 小時一封 | 三個數字是 wrangler vars（`api/wrangler.jsonc`）；校園共用 IP 一個班級同時註冊要留餘裕，調整前先看 `mailip` 被擋的比例 |
| 登入失敗 | 不存在的位址：KV 失敗計數照舊（鎖定行為與存在的帳號不可區分），但 `auth.login_failed` 稽核列每 IP 每分鐘最多 10 筆；存在的帳號每次都記。`auth.login_failed` 保留 30 天（其他稽核仍 365 天）。`/auth/*` 請求本文上限 16 KB（413） | |
| 密碼登入、註冊、忘記密碼 | per email **10/min**（各自獨立計數）| 另需 Turnstile（缺 token 即失敗）|
| 密碼登入失敗 | 同一來源（IP，IPv6 為 /64）**5 次／15 分鐘**鎖該來源對該 email 的密碼登入；所有來源合計 **50 次／15 分鐘**鎖該 email；已登入時確認密碼（`/me/reauth`、改密碼、`reauthProof`）自成一個來源，也計入合計（只看 email 的話，知道地址的人就能把本人鎖在門外）。KV 計數，競爭時可能多幾次 | 只有通過 Turnstile 的請求才會計入 |
| 換綁（`rebind`）、申請改 Email（`POST /me/email`）| per user／帳號 **10/min** | |
| `/me/*` | per user：讀 **60/min**、寫 **30/min** | |
| `/admin/*` | per user **60/min**（讀寫合計）| |
| 學校驗證：`startSchoolEmailVerification` | 每使用者 10/分鐘；每校園地址 6/小時（`mailCap`）；每使用者 6/小時（KV）| 見 06 §11 |
| 學校驗證：`submitStudentIdVerification` | 每使用者 24 小時 5 次（KV）| |
| RPC 讀取（`getProfiles`、`listSchools` 等）| **沒有限流** | 原設計的「per binding 600/min」未實作 |
| 免 session 的 HTTP：`GET /config`、`/schools`、`/sso/schools`（讀）；`POST /auth/email/verify`、`/auth/password/reset`、`/auth/email/change`（寫）| per IP（/64）：讀 **1500/min**（`UNIAUTH_API_READ_LIMIT`）、寫 **300/min**（`UNIAUTH_API_WRITE_LIMIT`）| 中介層 `ipApiLimit`；沒有 `CF-Connecting-IP`（本機）就不限；平台計數器不花 D1／KV／DO |
| `POST /authorize`、`POST /consents` | per user **30/min**（與 `/me/*` 寫入同一計數）| `userLimit`，在 session 檢查之後 |

郵件重送與一次性連結：確認連結帶著註冊時選的密碼雜湊，同一地址只有最新一封有效（§12）。

## 8. 安全要點

- **cookie**：`__Secure-ua_sid`、`HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/account`、不設 `Domain`；**30 天絕對期限、7 天閒置**（閒置以 `last_seen_at` 判斷，最多每 5 分鐘更新一次）。session 隨使用者鎖定／刪除即失效。
- **CSRF**：所有寫入 API 檢查 `Origin`／`Sec-Fetch-Site`（§6）。`/authorize` 沒有額外的 `request` 識別碼；防護來自 `SameSite=Lax` cookie、Origin 檢查，以及 `redirect_uri` 必須精確比對、`state` 由產品驗證。
- **Open redirect**：所有 `redirect_uri`、`return_to` 只接受 `CLIENT_REDIRECT_URIS` 或帳號中心內部路徑。
- **Code**：60 秒、單次、與 `client_id`、`redirect_uri`、PKCE 綁定；DO 內原子消耗。**規劃中（尚未實作）**：重放偵測時撤銷該 code 簽發的 session。
- **Token 雜湊**：`ua_sid`、code、一次性 token 只存 SHA-256。
- **稽核**：登入成功／失敗、連結／解除、合併、密碼與 Email 變更、passkey 變更、後台操作都寫 `audit_events`（保留 365 天）；`detail_json` 不含祕密。一次登入只有一筆 `auth.login`，`client_id` 是這次登入要去的產品；code 核發與兌換不另外寫（docs/09 Q7），已登入時直接轉到產品也不寫，那個產品最近一次使用的時間在 `user_products`。
- **CSP**：`/account` 頁面不載第三方腳本（Google GIS 只在登入頁以固定來源載入，並以 nonce／hash 限定）。
- **日誌**：不記 email 以外的 PII；密碼與 token 永不進日誌與 Sentry。

## 9. 版本與相容

- RPC 方法**只增不改**：新增欄位可，改語意或移除要新開方法名（如 `exchangeCodeV2`），舊版保留到所有產品升級。
- 兩個產品與 UniAuth 分別部署，**部署順序固定：UniAuth 先、產品後**；移除舊方法前先確認兩個產品的 binding 已不再呼叫（以 Analytics Engine 的 RPC 方法計數驗證——**規劃中（尚未實作）**，`wrangler.jsonc` 尚未設定 Analytics Engine）。
- **事件訊息的 `v`**：`AuthEventMessage.v` 是訊息外層格式的版本（`EVENT_SCHEMA_VERSION`，目前 `1`）。加欄位、加事件型別**不升版**，消費端必須忽略不認識的欄位與型別；只有不相容的改動（改欄位語意、移除欄位）才升版，且升版前先讓所有消費端認得新版。沒有 `v` 的訊息（舊版送出、仍在 outbox 的）視為 `1`。`scripts/check-contract.mjs` 檢查程式裡的版本號與本節一致。
- HTTP API **沒有版本前綴**；頁面與 API 同一個 Worker 同步發佈，前端與 API 一起部署，不需要多版本並存。

## 10. 註冊（已決定：統一開放）

- 註冊只發生在 UniAuth（`/account` 頁、RPC `register`、Google／Apple／校園 SSO 首次登入自動建立），任何產品入口皆可，沒有「某產品不開放註冊」的設定。
- 註冊只建立 CycleUni 帳號；**產品內的身分由產品在首次登入時建立**：`exchangeCode` 回 `isNewToProduct=true`，產品建立本地資料列並給預設角色（UniBooks `user`、UniCou `student`）。UniCou 的「教師」仍由產品內 `become-teacher` 取得，不在註冊時決定。
- **UniCou 規格要改**：原本 `signup_enabled=false`、只能被邀請或 Google／Apple 建立；改為任何人可自行註冊 CycleUni 帳號後使用 UniCou。名冊邀請（`createInvite`）仍保留，認領邏輯不變。
- 防濫用：Turnstile 必填、per-IP／per-email 限流（§7）、Email 驗證前不得做自動帳號連結（schema §7）；可在 `platform_settings` 設 `signup.paused=1` 緊急暫停。
- 條款：註冊時同意 `cycleuni` 文件；首次進入某產品時再同意該產品文件。

## 11. 待決（API 層）

1. **fail-open 期限**：`CHECK_GRACE` 預設 6 小時是否合適。
2. **合併範圍**：第一版僅開放「最多一個產品知道這兩個帳號」，是否接受。
3. **刪除帳號**：採「不阻擋、產品匿名化」，UniCou 主授教師刪除時課程如何處置需與 UniCou 規格對齊。
4. **RPC `clientIp` 信任**：產品傳入 IP 供限流，是否改由 UniAuth 只對 per-email／per-user 限流，避免產品傳錯 IP 使 per-IP 失準（目前沒傳 `clientIp` 就完全不做 per-IP 限流）。

## 12. 寄信（已決定並實作）

設計沿用 UniBooks 的 `queues/email.ts`，差別只在品牌與寄件者。

- **寄件者**：所有帳號相關信件一律由 **`services@cycleuni.com`**（顯示名稱 `CycleUni`）寄出，設定在 `wrangler.jsonc` 的 `MAIL_FROM`／`MAIL_FROM_NAME`。`cycleuni.com` 需設定 SPF、DKIM、DMARC 涵蓋 Mailjet。這個地址收到的回信由誰處理、是否另設 Reply-To，尚未決定。
- **語言**：信件有 `en`、`zh-TW`、`zh-HK`（使用者的 `locale` 也只能是這三個值）。選用順序：**① 收件人帳號已存的 `locale`** → **② 請求裡明確帶的 `locale`**（產品每次請求可傳自己當下的介面語言；`string`，最長 16 字）→ **③（僅 HTTP 路由）`Accept-Language` 標頭** → **④ `en`**。信件跟著收件人，不跟著提出請求的人；已確認的帳號一定有①，所以請求帶的 `locale` 不會改變寄給它的信（包括忘記密碼信），要換語言得改帳號的 `locale`（`PATCH /me` 或 RPC `setLocale`）。**例外：註冊與忘記密碼遇到尚未認領的帳號**（名冊邀請、未確認的註冊）時，已存的 `locale` 只是暫定值，順序改為②→①→③→④。沒有帳號可查的情況（新註冊）跳過①，且新帳號的 `locale` 就存成選出的語言。`locale` 值以 `pickMailLang` 解讀：`zh-HK`／`zh-MO`／`zh-Hant-HK`（不分大小寫，`_` 亦可）→ `zh-HK`；其他 `zh*` → `zh-TW`；其餘（含空字串、無法辨識）→ `en`；只看第一個語言標籤。接受選用 `locale` 的入口：RPC `register`、`requestPasswordReset`、`changePassword`（改密碼通知信）、`verifyPasskeyRegistration`（新增 passkey 通知信）、`startSchoolEmailVerification`（學校驗證信）；HTTP `POST /auth/register`、`/auth/password/forgot`、`/me/email` 的 JSON 內文 `locale`（其餘 HTTP 寄信路徑只用①③④）。
- **流程**：服務層把 `MailMessage` 放進 Queue `uniauth-mail`；consumer 依收件者語言（`zh-TW`／`zh-HK`／`en`）渲染純文字加 HTML（每個插入值都跳脫、標頭欄位去換行），經 Mailjet v3.1 送出。連結一律是 `SITE_ORIGIN` 加 `/account/...` 的站內路徑，不接受 `//` 或完整網址。
- **可靠性**：Queue 至少一次投遞，以 `mail_sent` 去重（紀錄保留 7 天）；Mailjet 永久拒絕（4xx，除 401／403／408／429）直接 ack；暫時失敗重試（最多 5 次，間隔最長約 1 小時）；全部重試仍失敗的信進 **Dead Letter Queue `uniauth-mail-dlq`**，不會憑空消失。日誌不記信件內容、收件地址。
- **本機**：沒有 Mailjet 金鑰時，`wrangler dev` 把信件（含連結）印在主控台；正式環境只警告。
- **信件種類**：連結類（`verifyEmail` 24 小時、`passwordReset` 1 小時、`emailChange` 1 小時，端點 `POST /me/email`＋`POST /auth/email/change` 已完成）、`account_exists`（註冊或改 Email 時地址已有帳號的通知），以及通知類（`emailChangeRequested`、`emailChanged`、`passwordChanged`、新增 passkey 通知）。
- **註冊與確認**：確認連結帶著註冊時選的密碼雜湊，點擊時才套用；同一地址只有最新一封連結有效。因此先用別人的地址註冊（並能登入）的人，會在真正的信箱主人確認時失去密碼與 session。
- **防列舉**：註冊與忘記密碼對任何地址都回 202 `{status:'pending'}`；已確認的地址收到 `account_exists` 通知，未確認的重寄確認信（不改密碼；未確認的帳號不能登入：密碼正確也回 `auth.errEmailUnverified`，也不能綁 Google／passkey），不存在的地址不寄信。

### 信件的版型

三種版型，全部是 tables-only、無圖片、最寬 560px、強制淺色（`color-scheme: light only`，每個儲存格都明確指定底色與字色），HTML 的 `<html lang>` 與 `<title>`（主旨）依信件語言，另有隱藏的 preheader（收件匣預覽文字）。純文字版只有文字與連結，不含標記。

1. **連結信**（`verifyEmail`、`passwordReset`、`emailChange`）：說明一句 → 主要按鈕（實心 `#1E5C46`、白色粗體字、圓角 8px、高度至少 44px，table 儲存格內的 `<a>` 填滿，Outlook／Gmail／Apple Mail 都可用）→ 小字「按鈕無法使用時請複製此連結」加完整網址 → 「不是你就忽略」。
2. **帳戶已存在**（`account_exists`）：說明 → 實心「登入」按鈕 → 「忘記密碼」說明與空心「重設密碼」按鈕（各自帶完整網址）→ 忽略說明。
3. **通知信**（`security_notice` 三種與 `passkey_added`）：發生了什麼（附遮罩後的地址或 passkey 名稱）→「不是你本人」說明 → 空心「重設密碼」按鈕，次要樣式，避免與主要動作混淆。

三種版型共用同一個頁尾：這是 CycleUni 帳戶系統自動發出的通知、寄給哪個地址（跳脫）、請勿回覆；服務條款與私隱聲明連結（`ABOUT_CYCLEUNI` + `terms`／`privacy`，英文在 `en/` 之下，非 https 就不顯示）；環境變數 `MAIL_SUPPORT` 有設才顯示「有查詢？」與地址（不預設任何地址）；最後是網站網域。文案全在 `api/src/mail/locales.ts`，三個語言的鍵與佔位符必須完全相同（`api/test/mail-lang.test.ts` 檢查）。本機預覽：`node scripts/preview-mails.mjs <輸出資料夾>` 會把每種信、每個語言輸出成 `.html`／`.txt`。

## 13. 實作狀態

已實作（`api/`，約 170 個測試）：

| 項目 | RPC | HTTP |
| --- | --- | --- |
| 密碼登入（Turnstile → IP 限流 → 每地址限流 → 失敗鎖定 同一來源 5 次、合計 50 次／15 分）| `signInWithPassword` | `POST /auth/login` |
| 註冊、Email 確認 | `register` | `POST /auth/register`、`/auth/email/verify` |
| 忘記／重設密碼（重設後撤銷全部 session、token_version +1）；產品內改密碼 | `requestPasswordReset`、`changePassword` | `POST /auth/password/forgot`、`/reset` |
| Google／Apple（簽章、iss、aud、exp、nonce）| `signInWithIdToken` | `POST /auth/google`、`/auth/{google｜apple}/start`＋`/callback` |
| 綁定衝突與換綁（需既有方式證明）| `rebind` | — |
| 授權碼（PKCE、`prompt=login`、`max_age` 30～86400 秒、條款在發碼前）| `exchangeCode` | `POST /authorize`、`/consents` |
| 狀態與資料 | `ping`、`checkSession`、`getProfiles`、`resolveUsername` | — |
| 條款（產品畫面內同意）| `getTerms`、`acceptConsents` | `GET /config`、`POST /consents` |
| 寄信 Queue、Mailjet、DLQ | — | — |

安全處理：預先註冊攻擊（未確認的同 Email 帳號不能登入、不能綁第三方身分或 passkey；第一次確認信箱時——確認連結、重設密碼、Google／Apple／學校 SSO 擔保——在同一個 batch 清掉密碼、所有第三方身分、passkey、`passkey_required` 並撤銷 session）；沒有確認 Email 的帳號不會被自動連結到別人的身分；`passkey_required=1` 的帳號在 passkey 流程完成前一律拒絕登入（產品 RPC 回 `auth.errSecondFactorRequired`，網頁登入頁回 `secondFactor` challenge）。

| 學校主檔（匯入沿用 SchoolList 格式、依 email 網域比對學校、地區與城市）| `listSchools`（`since` 增量）、`getSchool`、`matchSchoolByEmail` | `GET /admin/schools`、`POST /admin/schools/import`（preview／apply，僅平台管理員）|

| 產品事件 Queue（`uniauth-events-unibooks／unicou`）：`account.deleted`、`account.locked`、`account.merged`、`school.changed`、`consent.changed` 皆已有發送點；Queue 拒收的事件進 `event_outbox`，由 `OutboxRetry` alarm（退避）與每日 cron 以同一 `eventId` 重送 | — | — |
| 名冊邀請（預設 14 天，產品可指定到 180 天並延長；Google／Apple／Email 確認時認領）與每日清理 cron（保留期見 §5.2）| `createInvite`、`extendInvites` | — |

| 帳號中心：資料與使用者名稱、重新驗證 `POST /me/reauth`（10 分鐘內算「最近登入」；產品端用 `reauthProof`、`getAuthState`）、連結／解除 Google／Apple、設定／修改／移除密碼（其他瀏覽器登出，本機保留）、改 Email（確認連結寄到新信箱，完成後全部重新登入）、登入裝置、使用過的產品、條款同意、`logout-all`、刪除帳號（軟刪除並發 `account.deleted`）| — | `/me*`、`/auth/email/change`、`/auth/logout-all` |

| Passkey（RP ID cycleuni.com，`@simplewebauthn/server`；產品經 Related Origin Requests 使用，見 §3.5，`/.well-known/webauthn` 動態產生）：註冊（最多 10 把，新增時寄通知信）、刪除、`passkey_required` 開關、passkey 直接登入、第二步驗證（密碼／學校 SSO 之後；網頁登入頁回 `{secondFactor:{challengeId,options}}`，轉址登入由 `/auth/second-factor/options` 領取，產品 RPC 仍回 `errSecondFactorRequired` 並導向託管頁；刪掉最後一把會自動關閉）| `passkeyLoginOptions`、`signInWithPasskey`、`listPasskeys`、`passkeyRegistrationOptions`、`verifyPasskeyRegistration`、`renamePasskey`、`deletePasskey` | `/me/passkeys*`、`/me/passkey-required`、`/auth/passkey/options｜verify`、`/auth/second-factor/options｜verify` |

| 校園 SSO（OIDC＋PKCE，登入頁 `/sso/schools`、`/sso/start`、`/sso/callback`，帳號頁 `/me/identities/sso`；管理員 `PUT/GET/DELETE /admin/schools/{id}/sso`，密鑰以 AES-GCM 密封；學校與身分別（**不含學號**）經 session → code → `ctx.schoolId／schoolClaims.affiliation`；要 passkey 的帳號在登入頁完成第二步）| `listSsoSchools` | `/sso/*`、`/admin/schools/{id}/sso` |
| 帳號合併（連結別人的 Google／Apple 時回 409 `errIdentityTaken＋mergeToken`；`POST /me/merge` → 事件 `account.merged{requestId}` → 產品搬資料後 `ackMerge`；第一版最多一個產品知道這兩個帳號，1 小時逾時；提交為單一 D1 batch，原子；passkey 保護的帳號不可被併入 `errPasskeyNeeded`）| `ackMerge` | `/me/merge`、`/me/merge/{id}` |

| 管理 API：使用者查詢與詳情（不含雜湊）、鎖定／解鎖（結束 session、`account.locked` 事件）、clients（唯讀列表）、稽核查詢、設定白名單、條款版本發布與歷史（`terms_versions`，發布會發 `consent.changed`；頁面 `/account/admin-terms`）；正式環境要求管理員的 session 帶 passkey | — | `/admin/users*`、`/admin/clients*`、`/admin/audit`、`/admin/settings*`、`/admin/terms*` |

| 學校驗證（[06](06-school-verification.md)）：宣告學校、信箱與 Google 驗證、學生證申請與審核、撤銷、到期提醒、事件、合併與刪除處理、每日維護（migration `0009`、R2 `UNIAUTH_STUDENT_IDS`）| `getSchoolStatus`、`getSchoolStatuses`、`declareSchool`、`startSchoolEmailVerification`、`confirmSchoolEmail`、`verifySchoolEmailWithGoogle`、`unbindSchoolVerification`、`submitStudentIdVerification`、`cancelStudentIdVerification` | `POST /school/email/confirm`、`/admin/student-id-requests*`、`/admin/school-verifications*` |

| UniBooks 遷移工具（`api/src/migrate/unibooks.ts`、`unibooks-school.ts`＋`scripts/migrate-unibooks.mjs`，手冊見 [03-unibooks-migration.md](03-unibooks-migration.md)）| — | — |

| 託管頁面（`web/`，Astro 靜態輸出到 `web/dist`，Workers Static Assets，無 UI 框架、無內嵌腳本，CSP 於 `web/public/_headers`）：登入（密碼、Google、passkey、校園 SSO）、註冊、忘記／重設密碼、確認 Email、確認新 Email、`/account/authorize`（產品導入口，含條款同意與重新登入）、帳號中心、`/account/admin-terms` | — | `/account/*` |

| 產品端整合：UniCou 分支 `feat/uniauth-integration`（自 main）已加 `UNICOU_AUTH` service binding 與型別化 client（`api/src/lib/uniauth.ts`），`AUTH_BACKEND=uniauth` 時 UniCou 的密碼與 Google/Apple 登入走 UniAuth（鏡像使用者列、同 id；預設 `local` 不變）；UniBooks 分支 `feat/uniauth-integration` 同樣以 `AUTH_BACKEND=uniauth` 切換密碼與 Google 登入；兩個產品都已消費事件佇列（`account.deleted`、`account.locked`；`account.merged` 兩個產品都會搬移自己的資料並回報（遇到規則拒絕時回報失敗與原因，UniAuth 保留兩個帳號）；UniCou 的 rebind 也走 UniAuth；同意畫面（`/account/authorize`）以 `?embed` 框架嵌入各 About 站的服務條款與隱私權聲明（網址由 vars `ABOUT_*` 設定；UniBooks-About 已加 embed 模式，分支 `feat/embed-mode`，CycleUni 自己的 About 站與 UniCou 網域尚未上線）；條款同意由產品畫面透過 RPC `getTerms`／`acceptConsents` 記錄到 UniAuth（UniCou 的 `POST /me/terms`；UniBooks 登入回 `terms_required`，`GET/POST /auth/terms`，Angular 畫面還沒做）），UniCou 的邀請改由 `createInvite` 取 id | — | — |

尚未實作：§3 與 §6 以「規劃中（尚未實作）」標示的項目（`startSso`、`checkSessions`、`revokeAll`、`getUser`、`updateProfile`／`setUsername` RPC、RPC 版 `deleteAccount`、`GET /authorize/context`、`/me/avatar`、`/me/identities/sso`、`POST／PATCH /admin/schools`、`POST /admin/clients`、跨產品合併、code 重放偵測、RPC 讀取限流、Analytics Engine）；另有產品端帳號中心功能（passkey、學校 SSO、改密碼等）改走 UniAuth、SSO 帳號中心連結、頭像上傳、管理後台畫面（`admin/`，[07](07-admin-roles.md) §10；現有只有條款等三頁）、頁面的自動化測試。

| 員工角色（[07](07-admin-roles.md)）：`staff_roles`（migration `0010`）、每個 `/admin/*` 路由的權限檢查、地區範圍的學生證審核與驗證撤銷、`GET /admin/me`、授予／撤銷 API、產品 RPC、`staff.changed` 事件、帳號刪除／合併的處理、既有管理員的遷移工具（`api/src/migrate/staff-roles.ts`）、公開 `GET /schools` 與 `GET /me/school`、失效驗證的 90 天清除 | `getStaffScopes`、`checkStaff` | `/admin/me`、`/admin/staff*`、`/schools`、`/me/school` |
