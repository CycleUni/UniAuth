# 學校驗證（school verification）設計

> 狀態：已決定並實作（`api/`）。決定來源：UniBooks 的三組學校相關資料搬進 UniAuth——① 學校信箱驗證（`region_verifications`）、② 學生證驗證（`student_id_verifications`，含審核流程與上傳圖片）、③ 使用者宣告的學校（`user_schools`）。這**推翻** [00-concept.md](00-concept.md) §5 與 [01-schema.md](01-schema.md) §7 先前「留在產品」的決定（兩處已改寫）。
> 相關：schema 約定見 [01-schema.md](01-schema.md)，RPC 慣例見 [02-rpc-api.md](02-rpc-api.md)，遷移手冊見 [03-unibooks-migration.md](03-unibooks-migration.md)，部署見 [04-deployment.md](04-deployment.md)。

## 1. 範圍與分工

| 留在 UniBooks（交易信任政策）| 搬到 UniAuth（身分事實）|
| --- | --- |
| 每校 `requires_verification`（賣書要不要先驗證）| 「這個人在某地區證明過自己屬於某校」：信箱驗證、學生證驗證的結果 |
| 每校 `allows_student_id_verification`（是否開放學生證驗證）| 學生證申請、審核、圖片 |
| `student_email_domain` 偏好（表單預填）| 使用者宣告的學校、「是否問過」的旗標（見 §3.3 的取捨）|
| `school_requests`（「我的學校沒支援」）| 驗證信、審核結果信、到期提醒信 |
| 誰能賣什麼（`isVerifiedIn` 的**使用方式**）| 驗證有效期（2 年）與到期判斷的資料 |

原則：**UniAuth 只回答「這個人在哪個學校被驗證過、到何時」，產品決定這代表什麼權限。** 因此：

- UniAuth **不知道**也**不執行**各校 `allows_student_id_verification`：產品在呼叫 `submitStudentIdVerification` 之前先檢查自己的政策（呼叫端是受信任的 service binding）。
- UniAuth 沒有地區的 edu 後綴清單（UniBooks `regions.edu_email_suffix`）：只能回答「這個網域沒有對應學校」（`school.errNotSupported`）。UniBooks 若要區分「不是校園信箱」與「校園但學校未支援」（`acct.errEduEmail` vs `acct.errSchoolNotSupported`），自行保留事前檢查。
- 學校主檔本來就在 UniAuth，驗證資料以 TEXT 學校 id（`TW-NTU`）關聯，UniBooks 的整數 `schools.id` 只在遷移時對應（§10）。

## 2. 資料模型（在 `0001_init.sql`；歷史上的 0009 已併入）

時間皆 epoch 毫秒；布林 0／1 加 CHECK；使用者外鍵不用 CASCADE（使用者列本來就不硬刪，唯一的硬刪路徑 `cleanup()` 明確一併刪除，見 §8）。

### 2.1 `user_schools`（宣告的學校）

| 欄位 | 說明 |
| --- | --- |
| `user_id` TEXT → `users.id` | |
| `region_code` TEXT → `regions.code` | 一個地區一個宣告（承襲 UniBooks 主鍵 `(user_id, region_code)`）|
| `school_id` TEXT → `schools.id` | 必須屬於該地區（服務層檢查）|
| `created_at`、`updated_at` | |

另 `users.school_prompted_at INTEGER`（可為 NULL）：使用者已被問過／已略過「你是哪一所學校」。UniBooks 把它當 UX 狀態；放 UniAuth 是因為 `declareSchool` 與驗證成功都會一併蓋章（UniBooks 原本就在同一個交易裡做），分開存會讓兩邊對不齊。**UniBooks 也可以只留自己的欄位**（見 §12 待決 1）。

### 2.2 `school_verifications`（取代 `region_verifications`）

每個使用者每個地區**一列**，重新驗證就更新同一列。

| 欄位 | 說明 |
| --- | --- |
| `id` TEXT PK | 新列 UUID v7；遷移列 `ub-rv-<原整數 id>`（決定性，重跑冪等）|
| `user_id`、`region_code`、`school_id` | `UNIQUE (user_id, region_code)`；學校列只停用不刪除，所以 `school_id` NOT NULL |
| `edu_email` TEXT UNIQUE | 小寫；**不論有效與否全表唯一**（沿用 UniBooks：停用的列仍擁有該地址）。`method='student_id'`／`staff` 時為 NULL |
| `method` | `email`｜`google`｜`staff`｜`student_id`（`staff` 只由遷移匯入，UniBooks 沒有建立它的程式）|
| `student_number` | 只有 `student_id` 方式有值 |
| `is_manual` | 學生證／人工核准為 1 |
| `verified_at`、`last_reverified_at`、`expires_at` | 有效期 2 年。同一地址再驗證＝續期：保留 `verified_at`，寫 `last_reverified_at`，換地址則整個重算 |
| `expiry_reminded_for` | 已為哪個 `expires_at` 寄過到期提醒（續期後 `expires_at` 前進，下一輪自動又會提醒）|
| `is_active` | 0＝使用者解除綁定或管理員撤銷 |
| `revoked_at`、`revoked_by`、`revoked_reason` | 撤銷紀錄（`revoked_by` 為管理員 user id，不外鍵，避免阻擋合併／刪除）|
| `created_at`、`updated_at` | |

**有效（live）**＝`is_active=1` 且（`expires_at IS NULL` 或 `expires_at > now`）。過期不會發事件，產品必須自己用 `expiresAt` 判斷。

### 2.3 `student_id_requests`（取代 `student_id_verifications`）

| 欄位 | 說明 |
| --- | --- |
| `id` TEXT PK | UUID v7；遷移列沿用原 UUID |
| `user_id`、`region_code`、`school_id` | `region_code` 由學校決定 |
| `student_number` | 正規化：去空白、大寫、`^[A-Z0-9-]{4,20}$` |
| `image_key` | R2 key；**決定後立即清為 NULL 並刪除物件**（§5）|
| `status` | `pending`｜`approved`｜`rejected`｜`cancelled` |
| `reject_reason` | |
| `reviewed_by`（TEXT，無外鍵）、`reviewed_at` | |
| `created_at`、`updated_at` | |

索引與唯一性（沿用 UniBooks）：

- `UNIQUE (user_id, region_code) WHERE status='pending'`：一人一地區一筆審核中。
- `UNIQUE (school_id, student_number) WHERE status='approved'`：同一校的同一學號只能核准給一個帳號。
- `(region_code, status, created_at)`：後台列表。

### 2.4 一次性 token

`one_time_tokens.purpose` 加入 `school_email`（24 小時，與 UniBooks `EDU_VERIFY_TTL` 相同）。payload `{ "eduEmail": "…" }`；只存 SHA-256，消耗時一次條件 UPDATE（既有機制）。SQLite 無法改 CHECK，且 `0008` 的「換欄位」手法在這裡行不通（`ix_ott_user_purpose` 索引了 `purpose`，`DROP COLUMN` 會被拒），所以 migration 是**重建資料表**：建新表→複製→刪舊→改名→重建索引。沒有任何表參照 `one_time_tokens`，重建不會連鎖。

## 3. RPC

兩個 entrypoint（`UniBooksClient`、`UniCouClient`）共用的 `ClientRpc` 基底，全部經 `run()`：停用的產品一律 `common.errForbidden`。輸入單一物件、zod 驗證，輸出 `Result<T>`。`userId` 由產品擔保（與 `changePassword`、`acceptConsents` 同一信任模型：產品已確認自己的 session）。完整型別見 [02-rpc-api.md](02-rpc-api.md) §3.6。

| 方法 | 做什麼 |
| --- | --- |
| `getSchoolStatus({userId, regionCode?})` | 單一使用者完整狀態（自己的畫面用）：宣告學校、各地區驗證（含 `eduEmail`、`studentNumber`）、各地區最新學生證申請 |
| `getSchoolStatuses({userIds[≤200], regionCode?})` | 批次、只回**有效**驗證與宣告學校，**不含**信箱與學號（賣家徽章、`people.ts`、`isVerifiedIn` 的批次版）。沒有任何資料的使用者不出現 |
| `declareSchool({userId, regionCode, schoolId \| null, skip?})` | 宣告／清除學校；`skip:true` 只蓋「已問過」章。有有效驗證的地區不能改成別校或清除（`school.errLockedByVerification`）|
| `startSchoolEmailVerification({userId, eduEmail?, regionCode?, locale?})` | 寄驗證信到校園信箱；若該地址就是**已確認**的登入信箱則立即驗證（取代 UniBooks `/verify/auto`）；省略 `eduEmail` 並給 `regionCode` ＝續期已綁地址（取代 `/verify/renew`）|
| `confirmSchoolEmail({id, token})` | 點信件連結後的確認（取代 `POST /verify`）。也有 HTTP 版供託管頁使用 |
| `verifySchoolEmailWithGoogle({userId, credential, nonce?})` | 校園 Google 帳號驗證（取代 `/verify/google`）；用該產品登記的 `CLIENT_GOOGLE_AUDIENCES` 驗 token |
| `unbindSchoolVerification({userId, regionCode})` | 使用者自己解除（取代 `/verify/unbind`）|
| `submitStudentIdVerification({userId, schoolId, studentNumber, contentType, image})` | 一次呼叫完成「上傳＋送件」：`image` 是 `Uint8Array`／`ArrayBuffer`，上限 5 MiB，JPEG／PNG／WebP／GIF |
| `cancelStudentIdVerification({userId, regionCode})` | 使用者取消審核中的申請（刪圖）|

為什麼是單次 RPC 而不是 UniBooks 那種「簽 token → PUT → 送件」三步：產品**本來就**會先收到瀏覽器上傳的位元組（產品自己的來源、自己的 session），再轉給 UniAuth；UniAuth 的 cookie 在 `cycleuni.com/account`，瀏覽器不能直接帶產品的登入狀態上傳。單次呼叫沒有暫存前綴、沒有上傳 token、沒有「上傳了卻沒送件」的孤兒檔，圖片只在 UniAuth 驗證完（大小、魔術位元組與 `contentType` 一致、資格）才寫入。

### 3.1 錯誤碼

新增 `school.err*`（見 `lib/errors.ts`）。與 UniBooks 舊碼的對照：

| UniBooks | UniAuth |
| --- | --- |
| `acct.errEduEmail` | 產品事前檢查；UniAuth 對「不是合法單一地址」回 `common.errValidation`（`fields.eduEmail`）|
| `acct.errSchoolNotSupported` | `school.errNotSupported`（網域無對應學校）／`school.errUnknownSchool`（給了 `schoolId` 但不存在、已停用、地區不符）|
| `acct.errEmailTaken` | `school.errEmailTaken`（409）|
| `acct.errAlreadyVerified` | `school.errAlreadyVerified`（409）|
| `acct.errNotVerified` | `school.errNotVerified`（409）|
| `acct.errVerificationPending` | `school.errPending`（409）|
| `acct.errNoPendingVerification` | `school.errNoPending`（409）|
| `acct.errInvalidStudentNumber` | `school.errInvalidStudentNumber`（400）|
| `acct.errSchoolLockedByVerification` | `school.errLockedByVerification`（409）|
| `acct.errNoEduEmailToRenew` | `school.errNoEmailToRenew`（409）|
| `upload.errUnsupportedType`／`errTooLarge`／`errEmpty` | `school.errImageType`／`school.errImageTooLarge`（413）／`school.errImageInvalid` |
| Google 網域或 `hd` 不符 | `school.errGoogleDomain`（400）|
| `auth.errInvalidToken`（信件連結）| `auth.errTokenInvalid` |
| `admin.errAlreadyDecided` | `school.errAlreadyDecided`（409）|
| `admin.errStudentNumberAlreadyApproved` | `school.errStudentNumberTaken`（409）|
| `acct.errStudentIdVerificationNotAllowed` | 產品自己的政策檢查，UniAuth 不回 |
| 限流 | `common.errThrottled` |

## 4. 流程與衝突規則（逐條承襲 UniBooks）

### 4.1 學校信箱

1. 地址正規化為小寫單一地址；以 `school_domains` 比對學校（母網域也算，`mail.ntu.edu.tw`→`ntu.edu.tw`），無對應＝`school.errNotSupported`。
2. **地址已被占用**＝另一個**使用者**的登入信箱（未刪除），或**任何列**（不論有效與否）的 `edu_email`，且不是自己。→ `school.errEmailTaken`。
3. 寄信（`account_link` 新 kind `schoolEmail`，寄到**校園信箱**）前限流：每使用者 10/分鐘（`keyLimit`）、每校園地址每小時 6 封（`mailCap`）、每使用者每小時 6 封。新連結作廢同使用者舊的（只有最新一封有效）。
4. **確認時重新檢查**：連結 24 小時有效，期間地址可能被別人占走（→ `school.errEmailTaken`，連結作廢）；學校可能被停用（→ `school.errNotSupported`）。成功＝在**同一個 D1 batch** 內 upsert `school_verifications`、upsert `user_schools`、補蓋 `school_prompted_at`；`edu_email` 唯一衝突（競態）→ `school.errEmailTaken`。
5. 同一有效地址再驗證＝續期（§2.2）。
6. **直接驗證**：`startSchoolEmailVerification` 的 `eduEmail` 等於使用者的登入信箱**且 `email_verified_at` 不為 NULL** 時，不寄信，直接驗證。UniAuth 與 UniBooks 不同：帳號列在確認信箱**之前**就存在，所以「登入信箱」本身不構成證明，必須已確認（否則等於重開「預先註冊」攻擊）。
7. **掃描器預先點擊**：確認端點只接受 `POST`（連結落在託管頁 `/account/verify-school-email`，由頁面呼叫 API），所以信件安全掃描器 GET 連結不會消耗 token。點兩次：第二次若 token 已被消耗且該使用者有有效驗證，回 `status:'already'` 而不是錯誤。

### 4.2 Google 校園帳號

Google ID token 的 email 必須 `email_verified`、網域在該校 `google_domains`，且 `hd`（hosted domain）等於或為該校接受網域的母網域（個人 Google 帳號可以掛非 Gmail 地址卻沒有 `hd`，所以 `hd` 缺席一律拒絕）；該 Google `sub` 若已是**別人**的登入 identity、或地址被占用 → `school.errEmailTaken`。成功後 method＝`google`。nonce 由產品與 Google 端自己綁定（UniAuth 轉給 `verifyCredential`，與登入同一套檢查）。

### 4.3 宣告學校

沿用 `PUT /me/school`：地區須啟用、學校須屬該地區且啟用；該地區有**有效驗證**時只能宣告與驗證相同的學校（否則 `school.errLockedByVerification`），也不能清除；`skip` 只蓋章。每次呼叫都蓋 `school_prompted_at`（若尚未）。

### 4.4 學生證

提交（`submitStudentIdVerification`）檢查順序：學校存在且啟用→學號格式→該地區**沒有有效驗證**（`school.errAlreadyVerified`）→**沒有審核中**（`school.errPending`）→每使用者 24 小時內最多 5 次提交（KV 計數，`common.errThrottled`；上傳與送件已合一，沿用 UniBooks 的 5/天）→圖片（大小、魔術位元組與 `contentType`）→寫 R2（`If-None-Match: *`）→插入列；插入若撞 `UNIQUE … pending`（競態）則刪掉剛寫的物件並回 `school.errPending`。

審核（§7）：核准要求同校同學號沒有**其他帳號**已核准（`school.errStudentNumberTaken`）；核准與驗證 upsert 在同一個 D1 batch（UniBooks 是分開執行，中途失敗會留下「已核准卻沒有驗證」的列）。

## 5. 圖片儲存與隱私

學生證照片與學號屬個資（PII）。

- **儲存**：R2 bucket `uniauth-student-ids`（binding `UNIAUTH_STUDENT_IDS`），**不公開、沒有自訂網域、沒有 r2.dev**。key＝`student-ids/<userId>/<requestId>.<ext>`；`customMetadata` 只放 `requestId`。
- **誰能讀**：只有 `GET /admin/student-id-requests/{id}/image`（持有 `student_id.review` 的員工，**限其地區範圍**，見 [07](07-admin-roles.md)；正式環境 session 須帶 passkey）。回應 `Cache-Control: private, no-store`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`；每次讀取寫稽核 `admin.student_id_image_viewed`（誰、哪一筆）。**產品的 RPC 永遠不回圖片位元組**，也沒有簽章網址（單一同源端點就夠，不需要可轉傳的網址）。
- **保留**：決定（核准／拒絕）或取消的**同一個請求**內刪除圖片並把 `image_key` 清空；R2 刪除失敗時把 key 放回列上，由每日 cron 重試（遺失 key 會讓照片永遠留在 bucket）。審核中超過 **30 天**自動取消並刪圖（cron）。每日 cron 另掃 bucket 中沒有任何列指向的孤兒物件（超過 1 天）並刪除。
- **列的保留**：`approved` 的列保留（學號唯一性要靠它），但**學號只在驗證仍持有它時保留**（見 §5.1）；`rejected`／`cancelled` 滿 **365 天**刪除（cron）。
- **帳號刪除**：`deleteAccount` 在同一個 batch 內刪掉該使用者全部 `school_verifications`、`user_schools`、`student_id_requests`（含已核准，**學號隨之刪除**，同一個人可用新帳號重新驗證）、`school_email` token，清 `school_prompted_at`（有測試：`test/retention.test.ts`）；batch 之後刪除 `student-ids/<userId>/` 底下所有物件。稽核（`audit_events`）**不含學號與完整信箱**，只有學校 id、方式、請求 id。不保留學號雜湊（已決定，見 §12.3）。
- **合併**：見 §9。
- **日誌與稽核**：`detail_json` 不放學號、完整信箱、圖片 key。

### 5.1 保留期總表（隱私聲明請整張照抄）

| 資料 | 何時清除 | 清除後留下什麼 |
| --- | --- | --- |
| 學生證**照片** | 申請被核准／拒絕／取消的**當下**刪除（R2 失敗時由每日 cron 重試）；審核中超過 **30 天**自動取消並刪除；沒有任何申請指向的孤兒物件超過 1 天就掃除 | — |
| **校園信箱**（`school_verifications.edu_email`）| 驗證**失效滿 90 天**：使用者解除綁定、管理員撤銷（自 `revoked_at`），或到期未續期（自 `expires_at`）；匯入而沒有 `revoked_at` 的停用列自 `updated_at` | 列保留（學校、方式、時間，**沒有**信箱、學號、撤銷原因），供稽核；信箱釋出，別的帳號可以用 |
| **學號**（`school_verifications.student_number`）| 同上（驗證失效滿 90 天）| 同上 |
| 學號（已核准申請列 `student_id_requests.student_number`）| 驗證仍持有同一個學號時保留（有效，或失效未滿 90 天）；否則（失效滿 90 天、或已被其他方式取代而核准已超過 90 天）改成 `cleared:<申請 id>`。注意：清除後同一學號可以再被核准，**重複使用偵測對已清除的學號不再有效** | 申請列保留（狀態、時間、審核人），沒有學號 |
| 學號（`rejected`／`cancelled` 申請列）| 申請列 **365 天**後整列刪除（cron）| 刪除 |
| 撤銷原因（`revoked_reason`，自由文字）| 與信箱同時清除（失效滿 90 天）| — |
| 校園信箱確認連結（`one_time_tokens`，payload 含信箱）| 24 小時有效；過期後 1 天刪除 | — |
| 帳號刪除 | **當下**刪除該使用者全部驗證列、宣告學校、申請列（含學號）、`school_email` token 與 `student-ids/<userId>/` 底下所有照片 | 稽核事件不含信箱與學號（365 天後刪）|

每日 cron（`17 3 * * *`）執行；清除是單一 D1 batch、可重複執行。「失效」＝`is_active=0`，或 `is_active=1` 但 `expires_at` 已過且沒有續期。到期未續期的列清掉信箱後，無法再「續期已綁地址」（`school.errNoEmailToRenew`），需重新驗證一個地址。實作：`api/src/services/school-review.ts` 的 `clearInactivePii`（`INACTIVE_PII_RETENTION` ＝ 90 天）。

清除後，同一次執行對每位被清除的人發一則 `school.pii_cleared`（無個資；只送給保有副本且該人用過的產品，目前只有 UniBooks；`sendBatch` 每批 ≤ 100 則；見 02 §5、08 P3），產品據以刪掉自己的校園信箱／學號副本。UniAuth 的 SSO 登入**不保存也不傳**學號（08 P1）。

另：同一人**以同一學號用學生證續期**時，核准會讓該人先前的已核准申請放棄這個學號（`cleared:<id>`），新的核准持有它（先前這個情況會被 `school.errStudentNumberTaken` 擋下）；別的帳號仍然不能拿。

## 6. 寄信

全部由 UniAuth 寄（`services@cycleuni.com`），三個語言（en、zh-TW、zh-HK），沿用帳號 locale → 請求的 `locale` → en 的選用順序（[02](02-rpc-api.md) 的「語言」）；`startSchoolEmailVerification` 帶的 `locale` 只是備用，不會蓋過帳號已存的語言。

| 信 | 型別 | 收件者 |
| --- | --- | --- |
| 校園信箱驗證連結（24 小時）| `account_link`，kind `schoolEmail`，路徑 `/account/verify-school-email?id=…&token=…` | **校園信箱**（不是登入信箱）|
| 學生證核准／拒絕（含原因）| `school_notice`，kind `studentIdApproved`／`studentIdRejected` | 使用者登入信箱 |
| 驗證被撤銷（含原因）| `school_notice`，kind `verificationRevoked` | 登入信箱 |
| 到期提醒（到期前 30 天，每個 `expires_at` 一次）| `school_notice`，kind `verificationExpiring` | 登入信箱 |

`security_notice` 結尾一律附「重設密碼」按鈕，不適用於這些信，所以另立 `school_notice`。連結只能是 `SITE_ORIGIN` 的站內路徑。託管頁 `/account/verify-school-email` 是 `web/` 的工作（相依項目，見 §13）；頁面讀 `id`、`token` 後呼叫 `POST /account/api/school/email/confirm`，成功顯示學校名稱並提供回到產品的連結。

## 7. 審核流程與管理 API

需要對應的**員工權限**（[07-admin-roles.md](07-admin-roles.md)）：審核＝`student_id.review`（角色 `student_id_reviewer`，可限定地區）、驗證查詢與撤銷＝`school_verification.read`／`.revoke`（角色 `verification_manager`）；平台管理員全有。**地區範圍**：台北的審核人員看不到、也不能核准香港的申請（列表與 `pendingCount` 只含範圍內，範圍外的單一申請回 404，自行指定範圍外的 `region=` 回 403 `admin.errRegionForbidden`，照片先檢查範圍才讀取與稽核）。正式環境**所有員工**的 session 須帶 passkey；`/admin/*` 每位員工 60/分鐘限流。

| 方法 路徑 | 說明 |
| --- | --- |
| `GET /admin/student-id-requests?status=&region=&school=&before=&limit=` | 列表（預設全部、新→舊）；回 `{requests, pendingCount}`。每筆有 `hasImage`、使用者 `id`／`email`／`displayName`、學校 |
| `GET /admin/student-id-requests/{id}` | 詳情：本申請、使用者宣告學校、同使用者過往申請、**同校同學號的其他帳號**（重複使用偵測）|
| `GET /admin/student-id-requests/{id}/image` | 圖片位元組（§5）|
| `POST /admin/student-id-requests/{id}/approve` | → 204。`pending` 才可；同校同學號已核准給別人 → 409 `school.errStudentNumberTaken`；已被決定 → 409 `school.errAlreadyDecided`。原子地：改狀態、upsert 驗證（method `student_id`、`is_manual=1`、2 年）、upsert 宣告學校、補蓋章；刪圖；寄信；發 `school.verified`＋`school.student_id_decided` |
| `POST /admin/student-id-requests/{id}/reject` `{reason}` | → 204。理由必填（≤500）；刪圖；寄信；發 `school.student_id_decided` |
| `GET /admin/school-verifications?user=&region=&school=&active=&before=&limit=` | 驗證列表（查客服用）|
| `POST /admin/school-verifications/{id}/revoke` `{reason}` | → 204。`is_active=0`、寫撤銷欄位、寄信、發 `school.verification_revoked`（reason `admin`）。宣告學校保留（不是要使用者重新選）|

每個動作寫 `audit_events`：`admin.student_id_approved`／`rejected`／`image_viewed`、`admin.school_verification_revoked`（`actorKind:'admin'`，target 為請求或驗證 id）。管理後台畫面在 `admin/`（掛在 `/account/admin`，另案實作），這裡是它呼叫的 API。

## 8. 事件（UniAuth → 產品）

沿用 [02-rpc-api.md](02-rpc-api.md) §5 的機制：至少一次、每則有 `eventId`、Queue 拒收進 `event_outbox` 以同一 `eventId` 重送。新增型別（收件者＝該使用者有 `user_products` 紀錄的產品，與 `account.*` 相同）：

```ts
| { type: 'school.verified';              userId; regionCode; schoolId; method; verifiedAt; expiresAt }   // 信箱／Google／學生證驗證成功或續期
| { type: 'school.verification_revoked';  userId; regionCode; schoolId; reason: 'unbound' | 'admin' }      // 使用者解除或管理員撤銷
| { type: 'school.declared';              userId; regionCode; schoolId: string | null }                   // 宣告、改選、清除（驗證成功連帶改宣告時也發）
| { type: 'school.student_id_decided';    userId; regionCode; requestId; status: 'approved' | 'rejected'; rejectReason?: string }
```

**消費規則**：事件**無序且可能重複**，一律當作「該使用者的學校狀態變了，去 `getSchoolStatus({userId})` 重讀」的訊號，不要把事件當狀態差量套用。**驗證過期不會發事件**——每個事件與 `getSchoolStatus` 都帶 `expiresAt`，產品自己判斷。確認連結現在在 cycleuni.com 開啟，UniBooks 就是靠 `school.verified` 得知（可據此補自己的 `school_prompted_at`、清快取）。

帳號合併（§9）提交後，UniAuth 對**合併後的帳號**重發其所有有效驗證的 `school.verified` 與所有 `school.declared`，產品才能在 `ackMerge` 之後對齊（產品回報時 UniAuth 還沒搬學校資料）。

## 9. 合併（`account.merged`）

`services/merge.ts` 的 `commit()` 在同一個 D1 batch 內，依 UniBooks `merge.ts` 的順序處理（`from`＝被併帳號、`to`＝留下的帳號）：

1. `user_schools`：刪掉 `from` 中 `to` 已有地區的列，其餘改歸 `to`（宣告以留下的帳號為準）。
2. `school_verifications`：`to` 的列若**無效**而 `from` 同地區的列**有效**，先刪 `to` 的（有效勝過無效）；其餘同地區衝突刪 `from` 的（`to` 勝）；最後把剩下的 `from` 列改歸 `to`。被刪的列釋出其 `edu_email`。
3. `student_id_requests`：`to` 同地區已有審核中時，`from` 的審核中改為 `cancelled`；其餘改歸 `to`；`reviewed_by` 一併改。被取消的申請的圖片在 batch 之後刪除（R2 不在交易內；失敗留給孤兒掃描）。
4. `users.school_prompted_at`：取兩者較早的非空值。
5. `from` 的 `school_email` token 隨既有 `DELETE FROM one_time_tokens` 一併刪除。

## 10. 遷移（UniBooks → UniAuth）

工具：`api/src/migrate/unibooks-school.ts`＋`api/scripts/migrate-unibooks-school.mjs`；步驟與對照見 [03-unibooks-migration.md](03-unibooks-migration.md) §學校驗證。重點：

- 輸入：UniBooks 的 `schools`（整數 id→`region_code`＋`code`）、`region_verifications`、`student_id_verifications`、`user_schools`、`users(id, school_prompted_at, deleted_at)`，另有 UniAuth 的學校 id 清單（`SELECT id FROM schools`）。學校以 `region_code+code` 對應為 UniAuth id（`TW-NTU`）；找不到的列入報告、不匯入。
- 輸出：`INSERT OR IGNORE` SQL（決定性 id，可重跑）、報告（衝突）、**R2 複製清單**（只有 `pending` 且有 `image_key` 的申請；已決定的圖片 UniBooks 已刪除）。
- 衝突規則：`edu_email` 重複、同使用者同地區多列、同校同學號多筆 `approved`、同使用者同地區多筆 `pending`、使用者不存在於匯入的 `users`、學校對不上、地區不符——**不猜**，報告並略過該列。
- **圖片搬運**（工具不碰 R2）：見 03 手冊；以清單逐一 `wrangler r2 object get ... --remote` 再 `put` 到新 key，並把 SQL 內預留的 `image_key` 對上。

## 11. 限流與防濫用總表

| 範圍 | 規則 |
| --- | --- |
| `startSchoolEmailVerification` | 每使用者 10/分鐘；每校園地址 6/小時（與註冊信共用計數，防信箱轟炸）；每使用者 6/小時 |
| `submitStudentIdVerification` | 每使用者 24 小時 5 次（含失敗後被拒的圖片，不含因資格不符而在寫入前被擋的呼叫）|
| 其餘 RPC | 沿用既有「產品擔保 userId」；與其他 RPC 相同，沒有每 binding 限流 |
| HTTP `POST /school/email/confirm` | per IP（`UNIAUTH_LOGIN_IP_LIMIT`）；token 為 256 位元亂數，只存雜湊 |

## 12. 待決（請產品／使用者決定，不由實作者擅自答）

1. **`school_prompted_at` 歸屬**：目前存在 UniAuth `users`（§2.1）。UniBooks 若認為它純屬 UI 狀態，可忽略 UniAuth 的值、只用自己的欄位，並從 `school.verified`／`school.declared` 事件補蓋。
2. ~~審核人員的範圍~~ **已決定**：員工角色搬進 UniAuth，審核人員是 `student_id_reviewer`（可限定地區），在 UniAuth 自己的後台審核；產品後台不代理。見 [07-admin-roles.md](07-admin-roles.md)。
3. ~~刪帳號後的學號~~ **已決定**：帳號刪除時學號與驗證、申請一併刪除（確認實作如此，有測試），**不保留雜湊**；代價是可以「刪帳號→新帳號用同一學生證再驗證」。
4. ~~過期且停用的驗證列何時清~~ **已決定**：失效滿 **90 天**清除信箱、學號與撤銷原因（§5.1）。
5. **跨產品**：UniCou 是否也要讀驗證（`getSchoolStatuses` 已對兩個 entrypoint 開放）？是否需要「校園 SSO 登入成功自動視為該校已驗證」（`user_identities.school_id` 已存在，這份設計**沒有**接）？
6. ~~圖片格式~~ **已決定**：不變（JPEG／PNG／WebP／GIF、5 MiB）。
7. **Workers RPC 單次訊息大小**：5 MiB 的 `Uint8Array` 經 service binding 的實測上限尚未驗證（見報告「未驗證」）；若有問題，備案是產品直接用 `ReadableStream`。
8. **審核通知到產品**：已提供 `school.student_id_decided` 事件；UniBooks 是否還要推播？（產品自己決定，UniAuth 已寄信。）

## 13. 對其他部分的相依

- `web/`：帳號頁的學校區塊可自己驗證（學校信箱、學生證、撤回；`/me/school/*`，[02](02-rpc-api.md) §6.3）。**帳號頁不知道各校的 `allows_student_id_verification`**（§1）：任何啟用中的學校都能送學生證，由審核人員把關。
- `web/`：託管頁 `/account/verify-school-email`（讀 `id`、`token`，POST 到 `/account/api/school/email/confirm`，顯示成功／已驗證／失效，三語）；`/account/me/school` 的資料來源是 `GET /me/overview` 的 `school`（宣告學校、驗證、申請，附學校名稱）與公開的 `GET /schools?region=`（見 [02](02-rpc-api.md) §6）。管理後台頁（學生證審核列表／詳情／看圖／核准／拒絕、撤銷驗證）移到 `admin/`（[07](07-admin-roles.md) §10）。
- 產品：UniBooks 改呼叫 §3 的 RPC，移除 `region_verifications`／`student_id_verifications`／`user_schools` 的寫入路徑，保留信任政策表；消費 §8 的事件；`account.merged` 的搬移不再處理這三張表。
- 部署：建立 R2 bucket、套用 migration `0009`，見 [04-deployment.md](04-deployment.md)。
