# 15. RPC 的信任模型：「這個人真的在場」的證明（設計提案，未實作）

狀態：**提案**。本文不改任何程式。目的：把「產品說某人在場」從口頭承諾變成 UniAuth 可驗證的東西，同時保持向後相容、可分階段上線。

## 1. 現況與缺口

產品（UniCou、UniBooks）以 service binding 呼叫 UniAuth 的 `ClientRpc`（`api/src/rpc/index.ts`）。binding 本身只證明**呼叫者是哪個產品**（`this.clientId`），不證明**該產品此刻代表的是哪位使用者、該使用者是否剛剛通過驗證**。目前的做法是「產品自己檢查它的 session 夠新，再把 `userId` 傳進來」（程式註解多處寫著 *the product checked its own session is recent*）。

後果：

1. 任何一個被攻破（或有 bug）的產品後端，可以對**任何** `userId` 呼叫敏感 RPC：新增／刪除 passkey、改密碼（需舊密碼，風險較低）、解除學校驗證、查學校狀態。UniAuth 無從分辨。
2. 產品與使用者之間沒有關係檢查：`userId` 從未在該產品出現過（`user_products` 沒有那一列）也照樣處理。
3. 「最近驗證過」的判斷散落在各產品；`reauthProof` 已經存在，但它的結果只在產品端記一個時間，UniAuth 之後的敏感 RPC 並不要求看到它。

威脅模型：產品後端遭入侵或 `userId` 來源有 bug（IDOR）時，把損害限制在「該產品實際有往來、且剛剛有人證明在場」的帳號。這不防禦 UniAuth 本身被攻破。

## 2. 提案

### 2.1 在場證明票（presence ticket）

- `reauthProof`（以及產品完成 `exchangeCode` 的當下）可回傳一張**短效票**：`{ ticket, expiresAt }`。
- 票是 UniAuth 以 `SECRET_KEY` 派生金鑰簽的不透明字串（HMAC，`lib/seal.ts` 已有 seal 工具可沿用），內容：`userId`、`clientId`、`scope`（見下）、`authTime`、`exp`、隨機 `jti`。
- **綁定**：票只對簽發時的 `clientId` 有效（UniCou 的票在 UniBooks 的 binding 上無效），且只對該 `userId`。
- **效期**：5 分鐘（敏感操作的一個流程）；`scope` 分為 `passkey.manage`、`password.change`、`school.manage`、`school.read`，一張票只帶一個 scope，降低外洩價值。
- 一次性與否：`passkey.manage` 與 `password.change` 為**一次性**（`jti` 寫進 KV，TTL = 票效期，用過即刪）；`school.read` 可在效期內重用。
- 簽發條件：`reauthProof` 成功（密碼、已綁 Google／Apple、或 passkey），或剛完成 `signInWithPassword`／`signInWithPasskey`／`signInWithIdToken` 且 `auth_time` 在 5 分鐘內。已 `passkey_required` 的帳號不接受只有密碼的證明；已連結的 Google／Apple 或 passkey 都可以。

### 2.2 `user_products` 關係檢查

每個以 `userId` 為參數的 RPC 在處理前確認 `(userId, this.clientId)` 存在於 `user_products`（`touchProduct` 在 `exchangeCode`／登入時已寫入）。沒有關係：回 `common.errNotFound`（與「查無此人」同答案，不洩漏帳號是否存在）。

- 唯讀且公開性質的呼叫（`getProfiles`、`resolveUsername`、`getStanding` 等）維持現狀，不加此檢查。
- `createInvite`／`extendInvites`（產品邀請名單）本來就是「建立關係」的入口，不套用。
- 新的檢查放在 `ClientRpc` 內一個共用 helper（`requireRelationship(userId)`），單一查詢、可與既有查詢合併，不增加來回次數（`perf-budget.test.ts` 會盯著）。

### 2.3 相容性遷移（不破壞現有呼叫）

分三階段，每階段都可單獨上線、單獨回退：

| 階段 | UniAuth | 產品 | 行為 |
|---|---|---|---|
| 0（現在） | 無票 | 無票 | 同現狀 |
| 1 觀察 | RPC 接受**可選**的 `presence`／票欄位；簽發票；`user_products` 檢查只**記錄**（audit `rpc.relationship_missing`、`rpc.ticket_missing`），不拒絕 | 開始帶票 | 量出多少呼叫沒帶票／沒有關係 |
| 2 軟強制 | 有帶票就驗（錯的票拒絕）；沒帶票仍放行；關係檢查對**寫入類** RPC 強制 | 全部寫入類呼叫帶票 | 攻擊面縮小，舊版產品不壞 |
| 3 強制 | 敏感寫入類 RPC 必須帶票；以 `platform_settings('rpc.require_ticket')` 開關，可即時關回階段 2 | 同上 | 完成 |

票欄位用新的可選屬性 `presence?: string`，舊產品送出的 input 通過 zod（物件非 strict 時多餘欄位會被忽略，需確認每個 input schema；缺的補 `.optional()`）。契約檢查 `npm run check:contract` 要同步更新。

## 3. 會變動的 RPC（精確清單）

要求 `presence` 票（階段 3）：

| RPC | scope | 一次性 | 現在的呼叫者 |
|---|---|---|---|
| `passkeyRegistrationOptions` | `passkey.manage` | 否（options 與 verify 之間共用一張，verify 時消耗） | UniCou `api/src/services/accounts/uniauthPasskeys.ts:54`；UniBooks `server/src/services/accounts/uniauthPasskeys.ts:68` |
| `verifyPasskeyRegistration` | `passkey.manage` | 是（消耗） | 同上兩檔 |
| `renamePasskey` | `passkey.manage` | 否 | 同上兩檔 |
| `deletePasskey` | `passkey.manage` | 是 | UniCou `uniauthPasskeys.ts:82`；UniBooks `uniauthPasskeys.ts:118` |
| `changePassword` | `password.change` | 是 | UniBooks `server/src/routes/accounts.ts:1433`（UniCou 的 `lib/uniauth.ts` 型別沒有這個方法，沒有呼叫者） |
| `unbindSchoolVerification` | `school.manage` | 是 | UniBooks `server/src/services/accounts/` 的學校流程（經 `lib/uniauth.ts:283` 的型別） |
| `declareSchool`、`startSchoolEmailVerification`、`verifySchoolEmailWithGoogle`、`submitStudentIdVerification`、`cancelStudentIdVerification` | `school.manage` | 否 | UniBooks 學校流程（`lib/uniauth.ts:253` 起） |
| `getSchoolStatus`、`getSchoolStatuses` | `school.read`（階段 3 才強制；單筆讀取） | 否 | UniBooks `lib/uniauth.ts:247` 與其測試 |
| `setInitialUsername`、`setLocale` | 不要求票，只做關係檢查（低風險、已有各自限制） | — | UniCou `lib/uniauth.ts:102-104`、UniBooks |

只做關係檢查、不要求票：`listPasskeys`、`getSchoolStatuses`（批次，見下）、`checkSession`、`getAuthState`、`ackMerge`。

`getSchoolStatuses` 是批次讀取（給名單頁），不可能每個人一張票：只做關係檢查，且回傳欄位維持現有的最小集合。

`reauthProof` 本身：新增回傳 `presence`（向後相容：多一個欄位）。`signInWithPassword`／`signInWithPasskey`／`signInWithIdToken`／`exchangeCode`：可選地回傳一張 `scope` 為 `*recent`（只能換成上述 scope 的票，不能直接用）的票，讓產品不必為了剛登入的人多一次 `reauthProof`；不是必要，可留到階段 2。

不受影響：所有登入前的 RPC（`register`、`requestPasswordReset`、`signInWith*`、`passkeyLoginOptions`）、`getStaffScopes`、`checkStaff`、`getTerms`、`acceptConsents`、`listSchools`、`getSchool`、`matchSchoolByEmail`、`listRegions`、`listCities`、`listSsoSchools`。

## 4. 產品端要做的事

UniCou 與 UniBooks 各自：

1. 在它已有的「session 夠新」判斷之後，先呼叫 `reauthProof`（或沿用剛登入的結果），把回傳的 `presence` 放進下一個敏感 RPC 的 input。
2. 兩階段流程（passkey 註冊的 options → verify）把同一張票原樣帶兩次。
3. 票不存、不記 log、不進 URL；只在一次請求內從 `reauthProof` 回應傳到下一個 RPC。

## 5. 風險與未解問題

- 票綁 `clientId` 與 `userId`，不綁個別使用者的瀏覽器：被入侵的產品後端在使用者剛證明在場的 5 分鐘內仍能用那張票。這是設計上的界線（縮小而非消除）。若要更強，需要把證明留在 UniAuth 自己的網域（例如敏感操作改導向 UniAuth 帳號頁），是更大的改動。
- 一次性票需要 KV 寫入（每次敏感操作一次）：量很小，但屬於「不要存請求編號」之外的另一種狀態；`jti` 只存到票過期為止，不是永久紀錄。
- 階段 1 的「記錄」會產生 audit 列：只記一個動作名稱與 `clientId`，沿用既有取樣上限，不放入使用者 id 以外的資料。
- 回退：任何階段把 `rpc.require_ticket` 關掉即回到上一階段，不需部署。
