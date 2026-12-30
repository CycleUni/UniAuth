# 帳號邊界：產品員工的 passkey、什麼搬到 UniAuth、平台層級停權

> 狀態：**部分已決定（2026-12-11，Claude 依使用者的委託代為決定，使用者可推翻），決定的部分已實作（UniAuth 的封禁、員工 passkey 強制、`require=passkey` 託管頁，以及 UniBooks／UniCou 的狀態鏡像與託管登入；UniCou 的 Flutter 管理員登入、`banned_email_hashes` 除外），程式位置見 [11-standing-sync.md](11-standing-sync.md) §15。** 使用者把 A1–A4、B1、B2、C0–C5 交給我們決定，判準是「低負載」（最少 Worker 呼叫與 D1 往返）；決定列在下方「決定表」，**設計補充在最後的 §D**。A5、A6、B3–B7、C6–C8 **仍待使用者決定**。§A–§C 的原始分析與選項保留作為理由；與決定表衝突之處**以決定表為準**。
> 每一節都以「現況（附程式位置）→ 選項 → 建議 → 要請使用者決定的問題」組成；最後有一份「待決事項總表」（已更新）。
> 範圍：UniAuth `api/src`、UniBooks `server/src`（分支 `feat/uniauth-integration`）、UniCou `api/src`（同名分支）。程式位置以「檔案：函式」為主，只在看過的地方附行號；**標「未驗證」的是沒有實際跑過或沒讀到全部程式碼的判斷**。
> 與既有文件的關係：
> - 取代 [07-admin-roles.md](07-admin-roles.md) §6 最後一點「第二因素：產品管理後台要自己在 session 端要求（UniBooks 比照）」。本文 §A 建議**不要**讓產品自己做 passkey 要求。
> - 取代 UniBooks `docs/uniauth-staff.md` 的「Second factor」一節（「UniBooks 不加 passkey 要求；要加是新工作」）。
> - **修改**已決定事項：[00-concept.md](00-concept.md) §9、[01-schema.md](01-schema.md) 寫「停權只在各產品，UniAuth 不存 `is_banned`」。本文 §C 只改「**另外**要有平台層級的停權」，**每產品停權仍留在產品**（使用者已再次確認）；這是對已決定事項的增補，需要使用者明確同意（§C 待決 C0）。

## 決定表（decided by Claude on 2026-12-11, user may override）

> 判準：低負載。與 [11-standing-sync.md](11-standing-sync.md)（standing 鏡像同步）搭配：產品請求路徑不再打 UniAuth RPC，所以本文原先建議的「`checkSession` 合併＋60 秒快取」（§A.4）與每請求的 `getStaffScopes` 都**被取代**。

| # | 決定 | 一行理由 |
| --- | --- | --- |
| **A1** | （2026-12-22 已改，見 [07](07-admin-roles.md) §7.1）授予角色給沒有 passkey 的人：**允許授予，但權力休眠**（`staff.dormant`，快照裡 roles 為空）直到註冊第一把 passkey。非 production（本機開發與測試）**不休眠**。持有員工角色且有 passkey 的帳號強制 `passkey_required=1`、不可關閉、不可刪最後一把 | 授角色不被擋、不會「授了卻登入不了」；規則只在 UniAuth 登入端與 standing 推導各執行一次，請求路徑零成本 |
| **A2** | **只做帳號層級**（選項 4）。**不做**每個 session 的 `amr`／`signInRef`（選項 1、1b）、**不做**近期 passkey step-up 當敏感動作保護（選項 2）；既有的 `requireRecentSignIn`（產品）與 UniAuth 帳號中心的 10 分鐘窗口維持 | 不需要產品 token 多帶 claim、不需要 `product_signins` 表與每請求驗證 |
| **A3** | 「`checkSession` 合併後快取無權限 60 秒」**被取代**：鏡像在產品的 `users` 列，撤銷延遲＝事件遞送（數秒、所有 isolate 同時）；事件遺失時上限一個 access token 壽命（15 分鐘） | 見 [11](11-standing-sync.md) §2–§7 |
| **A4** | **支援 Firefox 員工**：UniBooks 補「託管頁登入」fallback（`/account/authorize?require=passkey`），設計見 §D.1 | 這條路也修好 `passkey_required` 帳號在不支援 ROR 的瀏覽器登入不了的洞；成本是一次導向，不是每請求 |
| **B1** | 顯示名稱與頭像**全域**放 UniAuth，**誰看得到頭像也是**（本人／好友／所有人，`avatarVisibility`；產品依它判斷，「好友」由有好友關係的產品認定）。產品不再提供改名／換頭像入口，導向 UniAuth 帳號中心；鏡像在 refresh 的 `getStanding.user.profileVersion` 改變時更新 | 不用為了各產品覆寫而增加同步欄位與 RPC |
| **B2** | 產品內「刪除」＝**離開本產品**：刪產品資料並明講「CycleUni 帳號仍保留」，附連結到 UniAuth 刪除整個帳號；之後再登入視為新使用者（清掉 `deletedAt`） | 不新增 RPC；UniAuth 側帳號刪除另有既有流程與 `account.deleted` 事件 |
| **C0** | **接受**增補「平台層級處分」；[00-concept](00-concept.md) §9、[01-schema](01-schema.md) 的「UniAuth 不存 `is_banned`」改寫為「UniAuth 不存**產品**停權，但存**平台**處分」（那兩份文件的文字修訂另案） | 產品停權仍留在產品，平台處分補上跨產品的洞 |
| **C1** | 發動者：**`platform_admin` 與 `user_support`**，新權限 `users.ban`（加進 `user_support` 的權限，`platform_admin` 本來就含所有 admin 權限）。**不新增 `trust_safety` 角色**。對員工帳號仍要 `staff.manage`（現行規則）。`users.lock` 持有者仍只能建立／解除 `security_lock` | 不增加角色目錄與 UI；用既有角色機制 |
| **C2** | 申訴＝**只提供聯絡方式**（`appeal_url` 空時用 `clients` 設定的預設 email），**沒有申訴流程、沒有第二位覆核** | 不建立工單／佇列／事件 |
| **C3** | **不做** `requestPlatformSanction`（沒有新 RPC、`sanction_requests` 表、`sanction.request_decided` 事件與審核佇列）。產品管理員仍用產品本地停權，需要平台處分時以 email 轉交客服 | 這是整個處分功能裡最重的一塊（RPC＋表＋事件＋後台佇列），而且低頻；日後有量再做 |
| **C4** | 平台處分生效（三種 kind 都一樣）時，**軟隱藏**該使用者在 UniBooks 的刊登：由鏡像狀態（`ua_status='locked'` 且未過期）在查詢述詞中過濾，**解除或到期自動恢復**，不寫刊登資料、不發事件；進行中的訂單不自動取消，交產品既有流程。UniCou 的名冊／討論內容不隱藏（另案） | 不需要任何額外寫入或事件；到期靠本地時間判斷 |
| **C5** | 保留：**處分列在結束後保留 2 年**（含內部備註，只員工可見；**2026-12-12 修訂（Claude 決定，使用者可推翻）**：已刪帳者改為「刪帳與處分結束較晚者」之後 **1 年**，常數 `DELETED_ACCOUNT_SANCTION_RETENTION`；沒有結束日的永久 `ban` 不再「永久保留」，改為**站務至少每 2 年複審**，`account_sanctions.reviewed_at`（`0001_init.sql`，原 0016 已併入）與稽核 `admin.sanction_reviewed`，不新增 cron）；使用者**刪除帳號**時，僅對「刪除當下有生效中 `ban`」的人保留「加鹽的 email 雜湊」**1 年**，只用於擋重新註冊。隱私影響與 About 文案見 §D.4 | 最小化：雜湊只針對被停權者、期限短、不可逆；處分紀錄的 2 年用於申訴與累犯判斷 |
| **P1** | **學號不再離開 UniAuth 的授權碼通道，也不存在 `auth_sessions`**：`exchangeCode` 的 `ctx.schoolClaims` 只剩 `affiliation`（粗略的身分別）；`student_no` 不再寫入也不再讀取 `auth_sessions`（migration `0015` 清掉既有值，欄位留著、恆為 NULL）。只有本人操作的 `getSchoolStatus` 仍回學號。驗證：UniBooks、UniCou 都不讀 `schoolClaims`（UniCou 的 `applySchoolProfile` 是它自己的本地校園 SSO 路徑，UniAuth 模式的託管登入只讀 `ctx.nonce`／`ctx.amr`）。**使用者可推翻**：若 UniCou 要照其 05 U-1 用 `schoolClaims.studentNo` 建立驗證，須先決定（建議改走 `getSchoolStatus` 或 UniAuth 內部處理，不經授權碼）；`affiliation` 是否也停送同理 | 資料最小化：沒有人讀的個資不傳、不存；授權碼經瀏覽器重導，session 列最長多留 31 天 |
| **P2** | **刪帳＝刪列**：`deleteAccount` 在同一個 `db.batch` 刪 `auth_sessions`（原本只設 `revoked_at`）、`user_consents`、`user_products`。**保留**：`account_sanctions`（安全／防規避；`internal_note` 仍在）與 `audit_events`（只有識別碼，由既有每日 cron 的 365 天清除，沒有新增排程）；`users` 列的 `locale`、`created_at`、`last_login_at`、`activated_at` 保留（不識別個人，且 `cleanup` 的未確認註冊判斷依賴後兩者）。`account.deleted` 的收件者在 batch **之前**讀 `user_products` 並傳給 `publishEvent`（否則刪完就沒有收件者）。**使用者可推翻**：是否連 `internal_note` 一併清掉；是否把 `last_login_at` 也清掉 | 隱私文字說「刪除帳號會刪除個人資料」，登入連線（含 IP 雜湊、user agent、學校）與「用過哪些產品」不該留在匿名列 |
| **P3** | **90 天清除要通知產品**：`clearInactivePii` 清除後發新事件 `school.pii_cleared {userId, clearedAt}`（無任何個資、無快照），**每人一則、每次執行用 `sendBatch`（每批 ≤ 100 則）送出**，只送給持有學校資料副本的產品（目前只有 UniBooks，且只送給 `user_products` 有 UniBooks 的人）；UniCou 沒有學校鏡像，不送。Queue 拒收的批次寫進 `event_outbox`。契約檢查以明確的 `PENDING_EVENTS` 白名單記錄「UniBooks 尚未加此型別」，不編輯其他 repo。**使用者可推翻**：改為 bump `standing_version`（已被 0011 刻意排除）或讓產品自己排程清除 | 產品副本（UniBooks `region_verifications.edu_email／student_number`）原本比 UniAuth 久留 |
| **P4** | **稽核保留不變**：`audit_events` 已有 365 天的每日 `DELETE`（`cleanup`），不加新排程；刪帳後 `actor_id` 仍是同一個 id（指向已匿名的列），**隱私文字不得說稽核「不再可辨識你」**，只能說列上的個人資料已刪除 | 實際行為與 [13](13-privacy-text-gaps.md) 一致 |
| **P5** | **學校信箱驗證頁的「回到產品」**：驗證信連結多帶 `from=<clientId>`（只在 `unibooks`／`unicou` 時採用）；頁面從已內嵌的 `about` 網址取網站根（`https://unicou.app/about/` → `https://unicou.app/`）顯示「回到 {產品}」連結。不新增設定、不要求 App 新增原生註冊（UniCou 已確認 Q10：App 使用者自己切回，由 App 回前景時重讀）。舊信（無 `from`）不顯示連結，只有「前往帳號」 | 取代寫死 UniBooks 的純文字；零新設定、零 RPC |

**未委託、仍待使用者決定**：A5（UniCou 何時接 `getStaffScopes`）、A6（本地 passkey 2FA 使用者遷移期）、B3（學校主檔）、B4（語系）、B5（`is_banned` 欄位）、B6（機構／書展角色）、B7（回滾窗口長度，已由 Claude 代決 2026-12-12，見決定表）、C6（處分信，已由 Claude 代決 2026-12-12，見決定表）、C7（舊 ban 資料顯示）、C8（`security_lock` 自助解除）。


## 0. 原則提案（B 的依據，A、C 也用）

| 放 UniAuth | 留在產品 |
| --- | --- |
| 身分（email、username、顯示名稱、頭像來源、語系預設）| 任何引用產品資料的東西（刊登、訂單、課程、名冊、聊天）|
| 憑證（密碼、Google／Apple、passkey）與第二因素 | 產品自己的通知偏好、推播裝置、介面語言／地區 |
| 條款同意 | 產品專屬的處分（只在該產品生效的停權、刊登下架、課程移除）|
| 學校資格（宣告、驗證、學生證審核）| 產品專屬角色（機構管理員、書展工作人員、課程助教）|
| 站務員工權限（`staff_roles`）| 產品自己的 session（product token／refresh family）|
| 平台層級處分（影響所有產品的鎖定／停權）| 派生的鏡像欄位（學校鏡像、顯示名稱鏡像）|

判斷句：**「換一個產品，這件事還是同一個答案嗎？」是 → UniAuth；否 → 產品。**

---

## A. 產品員工的 passkey

使用者的問題：passkey 全都走 UniAuth，為什麼 UniBooks 還要為管理員另做一套 passkey？——**他說得對，不應該另做。**

### A.1 現況

**UniAuth 自己的後台**：`middleware/admin.ts: requireStaff` 在 `ENVIRONMENT === 'production'` 時要求 `session.amr` 含 `passkey`（所有員工，不只平台管理員），沒有就回 `auth.errSecondFactorRequired`。session 的 `amr` 存在 `auth_sessions.amr`（`services/sessions.ts: createSession／readSession`）。

**產品登入 RPC 回傳的證據**（已讀程式驗證）：

| 路徑 | 回傳的 `ctx.amr` / `authTime` | 位置 |
| --- | --- | --- |
| `signInWithPassword`、`signInWithIdToken`、`rebind` | `amr: ['pwd']／['google']／['apple']`，`authTime = now` | `rpc/index.ts: productResult` |
| `signInWithPasskey` | `['passkey']` | 同上，`recordSignIn(..., ['passkey'])` |
| `exchangeCode`（託管頁流程）| 託管頁那個 session 的 `amr`：密碼後再 passkey 為 `['pwd','passkey']`（`routes/auth.ts: startSession(c, user, first, ['passkey'])` → `createSession(..., [amr, ...extra])`）| `services/authorize.ts: exchangeCode` |
| 帳號 `passkey_required=1` 時的密碼 RPC（已連結的 Google／Apple 不受限） | **失敗**：`auth.errSecondFactorRequired`（RPC 不 defer，直接 fail closed，請產品把人導去託管頁）| `services/signin.ts: completeSignIn` |

**所以 UniAuth 其實每次都回了 `amr`，缺口在 UniBooks**：

- `server/src/lib/uniauth.ts: UniAuthExchange` 只型別了 `user`、`consentsRequired`，`ctx` 落在 `[key: string]: unknown`，從來沒被讀。
- `services/accounts/uniauthPasskeys.ts: uniauthPasskeyExchange` 只取 `exchange.user` 與 `consentsRequired`，丟掉 `ctx`。
- `services/accounts/tokens.ts: issueTokens／mintPair` 發的 access／refresh 只有 `user_id`、`auth_time`（`auth_time` 在 `issueTokens` 是**產品自己的 now**，不是 UniAuth 的 `ctx.authTime`），沒有 `amr`；refresh 輪替（`rotateRefreshToken`）沿用 `auth_time`。
- 授權：`middleware/auth.ts: resolveUser` 每個請求讀本地列＋`effectiveStaff → getStaffScopes`（`staffAuthority.ts`，只快取「有權限」60 秒，**無權限不快取**，所以每個一般使用者的每個已驗證請求 = 1 次 RPC）。`requireStaff／requireAdmin` 只看 `isStaff／isAdmin`，沒有 passkey 條件。
- `checkSession` 目前只被 `assertTermsAccepted` 呼叫（成功才快取 60 秒；失敗放行），而且只讀 `consentsOutdated`，**完全忽略 `status`**（見 §C）。

**UniBooks 還留著一套本地第二因素（仍在作用，不是死碼）**：`routes/accounts.ts: finishUniauthSignIn` 對非 passkey 的 UniAuth 登入仍呼叫本地 `beginSecondFactor`（`services/accounts/passkeys.ts`）；只要 `users.passkey_2fa=1` 且本地 `passkeys` 表有資料，就要求一把**本地 passkey**。本地 `webAuthnConfig` 的 `rpID = new URL(req.url).hostname`，也就是舊的 `unibooks.app` 憑證，**仍能驗證**（未驗證：實機跑過）。`PUT /auth/passkeys/2fa` 在 uniauth 模式只允許「關」不允許「開」（`allowEnable: !uniauthEnabled`）。含意：
- 遷移前就開了兩步驟的使用者（`migrate/unibooks.ts` 只把他們列進 `passkeyOwners` 報告，**沒有**在 UniAuth 設 `passkey_required`）今天**唯一的第二因素就是這套本地的**。直接刪掉它而不先在 UniAuth 補上，等於把他們的第二因素拿掉。
- 它和 UniAuth 的 `passkey_required` 是兩套互不知道的開關。

**UniCou**：`middleware/secondFactor.ts: requireSecondFactor` ＋ `services/accounts/passkeys.ts`（UniCou 自己的 passkey、RP＝頁面 origin、`session_second_factors`、`ADMIN_PASSKEY_REQUIRED`）。UniCou 的平台／超級管理員仍讀本地 `users.role／admin_scope`；`AUTH_BACKEND=uniauth` 時校方管理者只來自 `getStaffScopes`（學校職務第二期，每個後台請求問一次）。第二因素同樣是第二套。

**Firefox／ROR 的限制**（[02-rpc-api.md](02-rpc-api.md) §3.5、[04-deployment.md](04-deployment.md) §85）：產品頁面（`unibooks.app`）要用 `cycleuni.com` 的 passkey 靠 Related Origin Requests；Chrome／Edge 128+、Safari 18+ 支援，**Firefox 不支援**，部分密碼管理器也不支援。產品要用 `getClientCapabilities().relatedOrigins` 偵測，不支援就隱藏 passkey 並導向託管頁。**UniBooks 目前沒有任何導向託管頁的流程**（`grep exchangeCode|account/authorize` 在 `UniBooks/server/src`、`client/src` 只在型別檔 `lib/uniauth.ts:138` 出現；UniAuth 的 `/account/authorize` 只被 UniCou 的 App 流程設計用到，未驗證 UniCou 實際是否已接）。結果：

> Firefox 上的 UniBooks 員工若帳號是 `passkey_required=1`，密碼／Google 的 RPC 會回 `errSecondFactorRequired`，passkey 在頁面又被隱藏 → **根本登入不了 UniBooks**（連當一般使用者都不行），只能換瀏覽器或去 `cycleuni.com/account`（那裡 origin 就是 RP，Firefox 可用）。這個洞和員工政策無關，現在就存在。

### A.2 選項

**選項 1：產品記下 `amr`（自我證明）。** UniBooks 讀 `ctx.amr`，寫進自己的 token claim（隨 refresh 沿用，像 `auth_time`）；`requireStaff／requireAdmin`（或 `resolveUser`）在 production 要求 claim 含 `passkey`，否則 403 `auth.errSecondFactorRequired`。
- 優點：不動 UniAuth；做法最小；UniBooks 已有 `requireRecentSignIn` 的 claim 模型可比照。
- 缺點：是**產品自己證明、自己執行**。對抗「被偷的 UniBooks cookie」其實一樣有效（claim 有簽章，偷到的人拿不到 passkey session 也偽造不了），但**政策散在各產品**，產品可以忘記做；UniAuth 無法撤銷、無法稽核「這個員工 session 是否 passkey」。這就是使用者質疑的「UniBooks 自己的 passkey 功能」的變形（不是自己的憑證，但還是自己的規則）。

**選項 1b：UniAuth 發參照（真正由 UniAuth 執行）。** 登入 RPC／`exchangeCode` 回傳一個不透明的 `signInRef`（UniAuth 新表 `product_signins`：`ref_hash, user_id, client_id, amr, auth_time, expires_at, revoked_at`）；產品把它放進自己的 token（`ua_ref`）；之後 `checkSession({userId, ref, wantStaff:true})` 由 UniAuth 判斷：**只有 `ref` 的 amr 含 passkey（且符合最近性政策）才回傳產品員工權限**，否則 `staff` 為空並帶 `staffBlockedReason:'passkey_required'`。
- 優點：政策只在 UniAuth 寫一次；UniCou 同樣受惠；UniAuth 可撤銷某個 ref（員工被鎖、換 passkey）；可稽核；也能做「近期」判斷而不信任產品的時鐘。
- 缺點：新表＋新 claim＋RPC 簽名變動；每個產品 session 多一列 D1（可與 §B 的「跨產品裝置清單」共用，是優點也是工作量）；`checkSession` 每請求要快取（§A.4）。

**選項 2：step-up（近期 passkey）。** 員工權限（或特別敏感的操作，如批次下架、改角色頁）要求**最近 N 分鐘內做過一次 passkey**，沒有就把人導到 UniAuth 託管頁做 passkey，回來帶新的 `amr／authTime`。
- 需要的新東西：(a) `/account/authorize` 目前只有 `prompt=login`（2 分鐘新鮮度）與 `max_age`，**沒有「要求 passkey」的參數**，要加（例如 `require=passkey`，頁面強制走 passkey 而非密碼）；(b) UniBooks 目前沒有 authorize 重導向與 callback，要新做（PKCE＋state＋`exchangeCode`，UniAuth docs §4.1 已設計）。
- 好處：這條路在 **Firefox 上能用**（儀式發生在 `cycleuni.com` 本身，不需要 ROR）——它同時修好上面那個 Firefox 登入洞。
- 壞處：使用者體驗多一次跳轉；是「動作層級」的保護，不是「帳號層級」。

**選項 3：員工權力只在 UniAuth 後台。** 產品不再有站務後台，所有管理動作都在 `/account/admin`。
- 優點：只有一套 passkey 規則（`requireStaff`），完全沒有產品端工作。
- 缺點：UniBooks 的管理後台是**操作產品資料**的（刊登、訂單、檢舉、聊天審核、地區統計；`routes/admin/*`），UniAuth 無法也不該長出這些畫面。只適用於「帳號層」的事（學生證審核、學校驗證、鎖定——這三樣**已經**在 UniAuth 後台）。不能當唯一方案。

**選項 4：員工帳號＝強制 `passkey_required` 的帳號（UniAuth 在登入端執行）。** 持有任何員工角色（UniAuth 後台角色或 `unibooks_*`／`unicou_*`）的帳號，在 production 由 UniAuth 強制 `passkey_required=1` 且不可關閉。因為產品 RPC 對這種帳號**本來就**拒絕「只有第一因素」的登入（`completeSignIn` fail closed），任何成功的產品登入必定是 passkey 登入（`signInWithPasskey`）或託管頁二步驟。產品 token 因此「天生」是 passkey 背書，產品不需要記 `amr`、不需要自己的 passkey。
- 優點：零產品變更；規則在憑證所在的地方執行；與使用者的直覺一致（「員工 = 一定要 passkey 的帳號」）。
- 缺點：(a) 帳號層級而非 session 層級——登入後 14 天 refresh 期間沒有再次證明（可與選項 2 搭配）；(b) **Firefox 員工連一般登入都失敗**，除非 UniBooks 補上託管頁流程（選項 2 的 b）——這個洞選項 1／1b 也同樣存在；(c) 授予角色當下，該帳號既有的產品 session（沒有 passkey 的）要被撤銷（目前 UniBooks 不比對 `tokenVersion`，見 §B.5，只能靠 `staff.changed` 事件＋產品把權限降到無）；(d) 沒有 passkey 的人被授角色時要怎麼處理（拒絕授予，還是授予但休眠）要決定。

### A.3 Firefox／ROR 對各選項的影響

| 選項 | Firefox 上的 UniBooks 員工 |
| --- | --- |
| 1、1b | 無法用 passkey → 無法取得含 passkey 的 session → **失去員工權限**（若帳號沒有 `passkey_required` 仍可用密碼當一般使用者；有則完全登入不了）。要救必須另有「託管頁登入」流程 |
| 2 | 可以：step-up 導到 `cycleuni.com`，儀式在 RP 自己的 origin。這是 Firefox 唯一的產品內路徑 |
| 3 | 可以：員工在 `cycleuni.com/account/admin` 工作（但只能做帳號層的事）|
| 4 | 與 1／1b 相同，除非補上託管頁流程 |

**結論**：任何方案都需要 UniBooks 補一條「託管頁登入／step-up」（authorize＋callback）。這是 Firefox（以及不支援 ROR 的密碼管理器）使用者的唯一出路，也是 `passkey_required` 帳號在產品內登入的唯一出路，**不論員工政策怎麼選都值得做**。

### A.4 對「每請求一次 `getStaffScopes`」成本的影響

> **（已被決定表 A3 與 [11-standing-sync.md](11-standing-sync.md) 取代）**：以下是當時的分析；實際採用的是「事件＋refresh 重驗＋產品本地鏡像」，請求路徑 0 RPC，不做 `checkSession` 合併與 60 秒快取。`staff.blockedReason:'passkey_required'` 在新設計中是 `staff.dormant:true`。

現況（已驗證）：一般使用者的每個已驗證請求 = 本地 D1 讀＋**1 次 RPC**（`getStaffScopes`，無權限不快取）；另外每人每分鐘約 1 次 `checkSession`（條款閘，只快取「已同意」）。

建議把兩者**合併成一次 `checkSession`**，UniBooks 的 `resolveUser` 只打這一個：

```ts
checkSession({ userId, ref?, wantStaff?: boolean }) → {
  status, tokenVersion, consentsOutdated, user?,
  staff?: { roles, permissions, blockedReason?: 'passkey_required' },   // 僅 wantStaff 且 status==='ok'
  restriction?: { kind, reasonCode, publicNote, expiresAt, appealUrl }  // §C
}
```

- UniAuth 側多 2 次 D1 讀（`loadGrants`），只有 `wantStaff` 才做；仍在同一 colo 的 service binding。
- UniBooks 側快取整包 60 秒（isolate 記憶體），**含「沒有權限」**。與現行「不快取拒絕」相比的取捨：新授予的員工在別的 isolate 最多 60 秒後才生效（收到 `staff.changed` 的 isolate 立即生效）；換來每個請求 0 次 RPC（穩定使用者約 1 次／分鐘／isolate）。這個權衡是 UniAuth [07 §6](07-admin-roles.md) 當初建議「不要快取拒絕」所擔心的；因為授權變動頻率極低、且事件會清快取，**我認為可接受**，但列為待決 A3。
- 停權／鎖定也一起進來（`status`、`restriction`），這正好補 §C 最大的洞。撤銷（`account.locked`、`staff.changed`）一樣清快取。
- UniAuth 故障時：現行「員工權限 fail closed、條款 fail open」保持；**新增**的 `status` 檢查建議**fail open 但短 TTL 記住上次結果**（否則 UniAuth 一掛，整個 UniBooks 都登出）——[00-concept §7](00-concept.md) 已有同樣建議。

### A.5 建議

1. **不要在產品內另做 passkey。** 刪掉 UniBooks 本地第二因素（`beginSecondFactor`、`verifySecondFactor`、`setPasskeyTwoStep`、`passkeys` 表、`users.passkey_2fa`）與 UniCou 的 `passkeys.ts`／`secondFactor.ts` 的**憑證與開關部分**，**但要先**：對 `passkeyOwners`（UniBooks 本地 `passkey_2fa=1` 者）在站內提示「到 CycleUni 帳號重新註冊 passkey」，註冊成功後由 UniAuth 設 `passkey_required`（或明確讓他們選擇不設）。
2. **員工政策用選項 4 為基礎＋選項 2 補強**：
   - UniAuth：持有員工角色的帳號在 production **強制** `passkey_required`（不可自行關閉；授予角色時若沒有 passkey，建議**授予但權限休眠**：`productStaff／loadGrants` 回空並帶 `blockedReason:'passkey_required'`，帳號中心與後台提示去註冊——避免「沒有 passkey 的人被授角色就卡住」，待決 A1）。
   - UniBooks（與日後 UniCou）：補「託管頁登入／step-up」流程（導向 `/account/authorize`，UniAuth 加 `require=passkey` 參數），用於 Firefox／不支援 ROR 者，以及敏感動作的近期 passkey。
3. **選項 1b 當第二階段**：若使用者要「session 層級」的證據（近期 passkey、UniAuth 可撤銷某個產品 session），再做 `signInRef`＋`checkSession` 合併；它同時是 §B「跨產品登入裝置清單」的基礎。選項 1（產品自記 `amr`）只當過渡，**不建議長期**。
4. **選項 3 只當補充**：帳號層的事（學生證、學校驗證、鎖定、角色）本來就在 UniAuth 後台，不要再在產品複製畫面。
5. 把 `getStaffScopes` 併入 `checkSession`（§A.4），保留 `getStaffScopes／checkStaff` 供單次精確查詢（例如寫入前複核）。

### A.6 待決問題（A）

- **A1**：員工沒有 passkey 時被授予角色：拒絕授予、授予但休眠（建議）、還是允許（只在後台入口擋）？非 production（本機開發與測試）是否豁免？
- **A2**：要「帳號層級」（選項 4，簡單）還是需要「session／近期層級」（選項 1b／2，較重）？哪些動作算敏感、需近期 passkey（改角色、批次下架、檢視學生證、停權）？近期窗口多久（5／10／30 分鐘）？
- **A3**：`checkSession` 合併後快取「無權限」60 秒（授予最多延遲 60 秒）可以嗎？停權的可接受延遲是 60 秒、15 秒，還是一定要事件（事件會清快取，但跨 isolate 仍有窗口）？
- **A4**：Firefox 員工要不要支援？（不支援＝明講請用 Chrome／Safari，成本最低；支援＝先做託管頁流程。）
- **A5**：UniCou 的平台／超級管理員何時改接 `getStaffScopes`（校方管理者已改接；平台仍用本地 `role／admin_scope`）？其 `requireSecondFactor`／`ADMIN_PASSKEY_REQUIRED` 要等這一步一起退役。
- **A6**：本地 passkey 2FA 使用者（`passkeyOwners`）的遷移期：強制重新註冊的期限？期間是否保留本地舊 passkey 驗證？

---

## B. 什麼搬到 UniAuth、什麼留在產品

### B.1 分類說明

- **已搬**：uniauth 模式下已由 UniAuth 處理，產品只是轉送或鏡像。
- **應搬**：uniauth 模式下仍在產品本地運作，但依 §0 原則屬於 UniAuth。
- **切換後移除**：uniauth 模式下是死碼或殘留，穩定後（回滾窗口過了）應刪。
- **留在產品**：符合 §0 右欄。

### B.2 UniBooks（`server/src`，`AUTH_BACKEND=uniauth`）

| 項目（檔案：路由／表）| 現況（已讀程式）| 分類 | 遷移路徑 |
| --- | --- | --- | --- |
| `routes/accounts.ts` `POST /register`、`/register/resend`、`/verify/*`（學校）、`/school-requests` 以外的學校驗證、`PUT /me/school` | 都有 `uniauthEnabled` 分支轉 RPC；`/verify-registration`、`/verify`、`/password/reset/confirm`、舊學生證上傳在 uniauth 回 404 | 已搬（本地分支 → 切換後移除）| 回滾窗口後刪本地分支與 `services/accounts/{oneTimeTokens,edu,schoolData(寫入部分)}` 的本地決策碼；鏡像表保留（見下）|
| `POST /login`、`POST /google`（本地分支與 `users.google_id`、`passwordHash`）| uniauth 走 `signInWithPassword／signInWithIdToken`；本地分支仍在；**遷移後的列仍帶舊 `password_hash`／`google_id`**（`mirrorUser` 只建 `passwordHash:null` 的新列）| 切換後移除 | 回滾窗口後：清空 `password_hash`、`google_id`；刪本地 `/login`、`/google` 分支與 `services/accounts/{passwords,google}.ts` |
| `POST /refresh`（`rotateRefreshToken`）| **只讀本地列的 `isActive／isBanned`**，不呼叫 `checkSession`，不比對 `tokenVersion`；UniAuth 改密碼、登出所有裝置、鎖定都不會讓 UniBooks 的 14 天 refresh 失效（只有 `account.locked` 事件會刪 refresh token，**access token 仍可用到 15 分鐘到期**，因為 `resolveUser` 也只看本地列）。[00-concept](00-concept.md) §50、[02-rpc-api](02-rpc-api.md) §3.2 設計要求 refresh 時 `checkSession` 並比對 `tokenVersion`，**目前未實作** | 應搬（缺口）| 見 §A.4／§C：把 `checkSession` 併進請求與 refresh，保存 `auth_token_version`；不一致就撤銷 family |
| `POST /logout`（`all_devices`）、產品 session | 產品自己的 refresh family | 留在產品（目前只管本產品）| 若要「登出所有裝置＝所有產品」，需 UniAuth 側 `revokeAll`（[02](02-rpc-api.md) §3 已列為規劃中）；見下「裝置清單」|
| 登入裝置／session 清單 | UniBooks 沒有；UniAuth `GET /me/sessions` 只列 **UniAuth 瀏覽器 session**，不含產品 session | 應搬（缺口）| 選項 1b 的 `product_signins` 順便提供跨產品裝置清單與單一撤銷；優先度低 |
| `/passkeys/register*`、`GET／PATCH／DELETE /passkeys`、`/passkeys/login/*` | uniauth 時轉 RPC（`services/accounts/uniauthPasskeys.ts`），形狀不變；管理類呼叫仍由 UniBooks 先 `requireRecentSignIn` | 已搬（薄轉送）| 長期建議只留「登入」兩支（需要在頁內 passkey 登入）；註冊／管理改導向 UniAuth 帳號中心（Firefox 也能用，也少一份 UI）|
| `PUT /passkeys/2fa`、`POST /passkeys/2fa/verify`、`beginSecondFactor`（`finishUniauthSignIn` 內呼叫）、`passkeys` 表、`users.passkey_2fa` | **仍在作用**（本地 `unibooks.app` 憑證可驗證；未驗證實機），與 UniAuth `passkey_required` 並存；遷移**未**設 `passkey_required` | 切換後移除（先遷移使用者，見 §A.5）| §A.5 第 1 點；之後刪路由、服務與欄位 |
| `POST /password`（改密碼）| uniauth 轉 `changePassword`；再 `revokeAllTokensForUser` | 已搬 | — |
| `POST /password/remove` | **沒有 uniauth 分支**：讀本地 `passwordHash`（鏡像新列為 null → `errNoUsablePassword`；遷移列有舊 hash → 會移除**本地**的 hash，UniAuth 的密碼不受影響，行為誤導）；其 `isStaffRole(user.role)` 判斷讀**被忽略的**本地角色 | 應搬／移除 | uniauth 模式下回 404 或導向 UniAuth 帳號中心（UniAuth 有 `DELETE /me/password`，但**沒有** RPC）|
| 改 Email：`PATCH /me` 的 `email`、`POST /email/change/confirm`、`ott.pendingEmailChange` | **沒有 uniauth 分支**：本地改 `users.email`；下次登入 `mirrorUser` 又用 UniAuth 的 email 蓋回（`existing.email !== email` 時 update）→ 本地與 UniAuth 不一致、來回跳動；且需要本地 `passwordHash`（只有遷移列有）| 應搬（缺口）| uniauth 模式拒絕（409＋連結到 UniAuth 帳號中心，UniAuth 有 `POST /me/email`＋確認連結）；之後刪本地流程 |
| 顯示名稱：`PATCH /me` 的 `first_name`／`last_name`，`users.name`／`avatar_url` | `mirrorUser` 登入時把 `name` 設成 UniAuth `displayName`、不動 `first_name／last_name`；本地改名會在下次登入被蓋回；`avatar_url` 只在建列時從 UniAuth 帶入，之後不更新（未驗證：是否有其他同步點）| 應搬（待決 B1）| 顯示名稱、username、頭像**全域**放 UniAuth（`PATCH /me`、`PUT /me/username` 已有，**沒有 RPC**，`updateProfile`／`setUsername` 在規劃中）；誰看得到也由 UniAuth 決定（`avatarVisibility`），UniBooks 自己的 `show_avatar` 尚未併入 |
| `DELETE /me`（`deleteAccount`）| 只刪／匿名化**UniBooks 的資料**；**UniAuth 帳號不受影響**，人還能登入。之後登入：本地列 `deletedAt` 已設、`isActive=0` → `accountDisabled` → 永遠 403 `auth.errAccountDisabled`（未驗證實機）。反方向（UniAuth `DELETE /me` → `account.deleted` → `deleteAccount`）已實作 | 應搬／語意要決定（待決 B2）| 見 B.4 |
| `users.role`、`staff_managed_regions`、`PATCH /admin/managers/:id` | uniauth 模式不讀；`managers` 回 409／空頁 | 已搬（欄位切換後移除）| 回滾窗口後刪欄位與 `/admin/managers`；`uniauth-staff.md` 已有 cutover 順序 |
| `student_id_verifications`（表、R2_PRIVATE 圖）、`routes/admin/studentIdVerifications.ts`、`region_verifications`、`user_schools`、`school_prompted_at` | 審核與驗證在 UniAuth；後兩者與 `school_prompted_at` 是**唯讀鏡像**（SQL 不能呼叫 RPC）；`student_id_verifications` 是舊表；管理路由回 409／空頁 | 已搬（鏡像留；舊表與 R2 圖切換後移除）| 依 `docs/uniauth-school-data.md`；舊表保留期限待定 |
| `schools`（學校主檔）、`/school-requests`、`routes/admin/schools.ts` | 主檔在 UniBooks 仍可編輯（改 `code／region` 被 409 擋）；UniAuth 也有 `schools` | 部分應搬（待決 B3）| 本文不處理主檔歸屬；建議長期由 UniAuth 主檔＋產品只存政策旗標（`requires_verification` 等）|
| `/me/notifications`、`/me/push-devices`、`site-language`、`site-region` | 純產品設定 | 留在產品 | 語系見待決 B4：UniAuth `users.locale` 用於**帳號信件**預設；產品介面語言各自保存 |
| `organization_admins`、`book_drive_staff` | 綁產品資料（機構、書展）的角色，不是站務員工 | 留在產品 | `uniauth-staff.md` 已明列留本地；UniAuth 角色目錄不含 |
| **每產品停權**：`PATCH /admin/users/:id` 的 `is_active=false`（區域管理員只能處理其管轄區都有驗證的人、員工帳號不可停；`disconnectUser`）| **這才是 UniBooks 實際的「停權」寫入點**。`users.is_banned`、`ban_reason` 欄位**沒有任何寫入者**（`FORBIDDEN_USER_FIELDS=['password','role']` 不擋它，但路由也不寫它；程式內只見讀取與以 0 建立；未驗證舊資料）| 留在產品 | 見 §C；注意 UniBooks 的 `is_active=0` 同時代表「註冊未啟用」「管理員停用」「自刪」三種（`oneTimeTokens.ts:263` 以 `!isActive && !isBanned && !deletedAt && !lastLoginAt && !googleId && !passwordHash` 判斷「待啟用」）|
| `/me`（`serializeUser`）| 學校狀態以 `getSchoolStatus` 即時讀；角色以 `effectiveStaff` | 已搬 | — |
| `merge`（`account.merged`）| 產品搬自己的資料並 `ackMerge` | 留在產品（資料）／UniAuth（身分）| — |

### B.3 UniCou（`api/src`）

| 項目 | 現況（已讀程式）| 分類 | 遷移路徑 |
| --- | --- | --- | --- |
| `/auth/login｜google｜apple｜rebind` | uniauth 走 RPC，建立本地 session family（`startUniauthSession`）| 已搬 | — |
| `/auth/refresh`（`rotateRefresh`）| 本地；**不呼叫 `checkSession`**（`api/src` 內只有型別宣告）；每個請求 `loadAuthUser` 讀本地 `role／is_active／is_banned／token_version`；`account.locked` → `revokeAllForUser`（**遞增 `token_version`**，access token 立即失效，比 UniBooks 好）| 應搬（缺口，但比 UniBooks 小）| §C：改為讀 UniAuth 的處分；UniAuth 改密碼不影響 UniCou（未驗證）|
| `/auth/reauth`（`reauthenticate`／`proveAccountOwner`）| **本地證明**（本地密碼／本地 identity）；鏡像列 `passwordHash: null` → 密碼證明對 UniAuth 帳號不可能成功；Google／Apple 證明是否走 UniAuth 未驗證 | 應搬（缺口，未驗證）| 改用 `/account/authorize?prompt=login&max_age=`（[02](02-rpc-api.md) §4.3 已設計）|
| `routes/identities.ts`（`/identities/google｜apple｜sso`、`DELETE`、`/merge`）| 本地連結 identity、本地 `mergeAccounts`；uniauth 模式沒有分支（未驗證是否另有守門）；UniAuth 擁有 `user_identities` 與 `/me/merge` | 應搬／移除 | uniauth 模式回 409＋導向 UniAuth 帳號中心；`account.merged` 事件路徑保留 |
| `routes/passkeys.ts`、`requireSecondFactor` | UniCou 自己的 passkey 與二步驟 | 切換後移除（§A）| §A.5 |
| `users.role`、`admin_scope`、`school_id`（站務角色）| 校方管理者：UniAuth 的學校角色（`school_owner`／`school_it`／`school_academic`），UniCou 每個後台請求問 `getStaffScopes`；平台／超級管理員：本地 | 校方已搬；平台仍在本地 | `migrate/staff-roles.ts` 把 `admin_scope='school'` 轉成 `school_owner`；平台管理員何時搬待決 A5 |
| `DELETE /me`（`deleteAccount`）| 只動 UniCou 資料；擁有課程者拒絕；UniAuth 帳號不受影響 | 同 UniBooks（待決 B2）| 見 B.4 |
| `/me/terms` | `acceptInUniauth` | 已搬 | — |
| `is_banned`／`is_active`（`PATCH /admin/users/:id`，`schemas/admin.ts:32-33`）| UniCou 的產品停權 | 留在產品 | §C |
| 通知偏好、裝置 token、課程／名冊／點名 | 產品資料 | 留在產品 | — |
| `locale` | `mirrorUser` 單向從 UniAuth 帶入（zh-HK 折成 zh-TW）| 已搬（鏡像）| — |

### B.4 需要使用者決定的語意：「刪除帳號」

今天有兩條路：(a) UniAuth 刪除 → 事件 → 各產品刪（已實作）；(b) 產品內 `DELETE /me` → 只刪該產品。(b) 造成：UniAuth 帳號還在、人還能登入、但該產品永遠 403（UniBooks）或行為未驗證（UniCou：`mirrorUser` 會把被刪列的 email 蓋回去；`deletedAt` 是否擋得住未驗證）。選項：

1. **產品內的「刪除」改名「離開本產品」**：明確只刪產品資料，登入時拒絕改為可重新加入（清掉 `deletedAt`、當新使用者），UniAuth 帳號保留。
2. **產品內的刪除＝導向 UniAuth 刪除整個帳號**（需要近期登入；不新增 RPC，或新增 `requestAccountDeletion`）。
3. 兩者並存，UI 分清楚。

建議 3（產品資料刪除與帳號刪除是不同的法律／使用者意圖），**預設把產品內按鈕留給「離開本產品」並說明 CycleUni 帳號不會被刪**，待決 B2。

### B.5 建議的遷移順序

1. **先補洞，不搬東西**（正確性）：
   - UniBooks：uniauth 模式封閉未閘的帳號路由（`/password/remove`、`PATCH /me` 的 email／`/email/change/confirm`、`/passkeys/2fa` 的「開」已封）。
   - UniBooks／UniCou：把 `checkSession` 併入請求與 refresh（§A.4／§C）。
   - 修 UniBooks→UniAuth 遷移對 `is_active=0` 的處理（§C.6）。
2. **UniCou 接 `getStaffScopes`**，退役本地角色欄位與 `requireSecondFactor`（§A）。
   - 現況：校方管理者已接（學校職務第二期）；平台管理員、本地第二因素尚未退役。
3. **本地憑證清理**（回滾窗口後）：清 `password_hash`、`google_id`、`passkeys`、`passkey_2fa`，刪對應路由。
4. **身分欄位**：UniAuth 補 `updateProfile`／`setUsername` RPC（或導向帳號中心），產品改名入口導走；頭像上傳在 UniAuth（`/me/avatar` 規劃中）。
5. **裝置清單／登出所有產品**：隨選項 1b。

### B.6 待決問題（B）

- **B1**：顯示名稱／頭像是**全域一份**（建議），還是允許各產品覆寫（例如 UniBooks 用暱稱、UniCou 用本名）？UniCou 課堂場景可能需要本名，UniBooks 可能想要匿稱——這是產品需求，不是技術問題。
- **B2**：產品內「刪除」的語意（見 B.4）。
- **B3**：學校主檔最終由 UniAuth 單一擁有（建議）還是維持兩邊各有一份？
- **B4**：`users.locale`（UniAuth 信件語言）與產品介面語言要不要統一？
- **B5**：UniBooks `users.is_banned`／`ban_reason` 欄位沒有寫入者——是歷史遺留可以刪，還是有我沒看到的寫入點（例如舊腳本／直接 SQL）？
- **B6**：`organization_admins`、`book_drive_staff` 是否永遠留在產品（建議是）？
- **B7**：回滾窗口多長（決定何時清本地憑證與欄位）？

---

## C. 平台層級停權

### C.1 現況（已讀程式）

**UniAuth 今天有的（只有「鎖定」）**：

| 面向 | 現況 | 位置 |
| --- | --- | --- |
| 狀態 | `users.is_active`（0＝鎖定／刪除流程／遷移）、`users.lock_reason`（**單一自由文字，≤200，內部用**）。**沒有**類型、期限、使用者可見文字、申訴資訊、發起人／時間欄位（發起人在 `audit_events`）| `db/migrations/0001_init.sql`；`services/admin.ts: lockUser／unlockUser`（`:76`、`:97`）|
| 發動 | `POST /admin/users/:id/lock`（需 `reason`）／`unlock`，權限 `users.lock`；**對任何持有員工角色者，要 `staff.manage`**（`routes/admin.ts: onlyAdminsMayTouchStaff`）；不能鎖自己 | `routes/admin.ts:45-66` |
| 生效 | 同一個 batch：`is_active=0`、`token_version+1`、撤銷所有 `auth_sessions`；寫 `admin.user_locked`；發 `account.locked` | `services/admin.ts:76-95` |
| 登入被拒 | 密碼／Google／Apple／passkey 在**驗證憑證成功後**才拋 `auth.errAccountDisabled`（不洩漏帳號存在）；回應**不帶原因**；`readSession` 對 `is_active=0` 回 null，所以已登入的瀏覽器看到的是「未登入」而不是「被鎖定」| `services/signin.ts: completeSignIn`；`services/passkeys.ts:326`；`services/sessions.ts: readSession` |
| 解鎖 | `unlockUser`：`is_active=1`、`lock_reason=NULL`、`token_version+1`、寫 `admin.user_unlocked`；**不發事件** | `services/admin.ts:97` |
| 授權 | 鎖定帳號 `loadGrants` 回空（不再有任何員工權限）；`getProfiles／resolveUsername／acceptConsents` 視為不存在 | `services/staff.ts`；`rpc/index.ts` |
| `checkSession` | 回 `status:'locked'`（**不帶原因**）；用 `is_active` | `services/sessions.ts: checkSession` |
| 稽核 | `audit_events`：`admin.user_locked`（`detail.reason`）、`admin.user_unlocked` | `services/audit.ts` |

**產品今天怎麼處理 `account.locked`／鎖定**：

| | UniBooks | UniCou |
| --- | --- | --- |
| 事件 | `queues/uniauthEvents.ts`：`dropStaffCache`＋`revokeAllTokensForUser`（**只刪 refresh token**）| `queues/uniauthEvents.ts`：`revokeAllForUser`（遞增 `token_version`＋撤銷 refresh）|
| 已發的 access token | **仍有效到 15 分鐘到期**（`resolveUser` 只讀本地 `isActive／isBanned`）| **立即失效**（`tv` 不符 → `errSessionRevoked`）|
| 事件延遲或遺失 | 事件走 Queue，失敗進 `event_outbox`，由 `OutboxRetry` alarm 退避重送（第一次 1 分鐘後）、每日 cron 兜底，最長 7 天；**期間 refresh 仍照常輪替**（`rotateRefreshToken` 不問 UniAuth）| 同樣依賴事件（`rotateRefresh` 不問 UniAuth；未驗證其內部是否檢查 `token_version`——access 路徑有）|
| `checkSession` | 只在條款閘呼叫，**忽略 `status`**；`checkSession` 對鎖定帳號回 `consentsOutdated:false`，所以被鎖的人**通過**條款閘 | **完全不呼叫** |
| 下一次登入 | 被 UniAuth RPC 拒絕（`errAccountDisabled`）| 同 |
| 本地列 | **不變**（鎖定不寫本地 `isActive`），所以靠本地旗標判斷的功能（刊登可見、推播、排程信件、`/users/:id`）**照常把此人當正常使用者** | 同 |

### C.2 缺口

1. 只有一種處分（鎖定），且是「安全鎖定」語意；**沒有政策停權、沒有暫時停權（期限）**。
2. **沒有使用者可見的原因與申訴資訊**；使用者只看到「帳號已停用」。內部備註與使用者文字混在同一欄（`lock_reason`）。
3. **產品不能在下一個請求拒絕**：UniBooks 最長 15 分鐘（access token）＋事件延遲期間 refresh 持續；兩個產品都不問 `checkSession.status`。
4. 平台處分不影響產品本地的「這個人還能被看見／被通知」判斷（刊登、推播、信件排程）。
5. 解鎖沒有事件；也沒有「誰可以解」的分級（鎖定與解鎖共用 `users.lock`；`user_support` 可以解別人鎖的）。
6. 產品管理員**沒有管道**請求平台層級處分（只能自己停用該產品帳號）。
7. 沒有期限與自動解除。
8. **（匯入工具已修正，見 [03](03-unibooks-migration.md)：一律匯入為啟用，待啟用註冊匯入為未確認，產品停用／停權列入報告；已匯入過的環境仍需 C.4 第 4 點的修正腳本）遷移瑕疵（會直接違反「每產品停權留在產品」）**：`migrate/unibooks.ts` 對每個未刪除使用者 `is_active = u.is_active === 0 ? 0 : 1`（`:85`），而 UniBooks 的 `is_active=0` 同時是「待啟用的註冊」「產品管理員停用」「自刪」。結果是**產品層的停用被匯入成 UniAuth 的平台鎖定**（該人在 UniCou 也被拒），且「待啟用的註冊」被當成已啟用但鎖定的帳號（`activated_at = created`）。`is_banned` 沒被讀（`03-unibooks-migration.md` 表也寫「不搬」），但如上 UniBooks 實際用的是 `is_active`。未驗證：正式資料是否已匯入。
9. 平台層級處分與「被停權者刪帳號再註冊」：刪除會把 email 改成 `deleted-<id>@deleted.invalid`，沒有保留可擋重註冊的雜湊。
10. UniAuth 後台的「使用者詳情」是否顯示 `lock_reason`／誰鎖的：顯示給員工沒問題；但這個欄位與使用者視圖沒有區隔。

### C.3 設計

**處分類型**（一張表統一表達，產品以「是否有生效中的處分」判斷）：

| `kind` | 語意 | 預設 | 期限 | 使用者看到 |
| --- | --- | --- | --- | --- |
| `security_lock` | 疑似被盜、釣魚、緊急止血；等使用者證明身分才解 | 立即、無期限 | 無 | 通用文字＋「用忘記密碼／聯絡客服取回」；**不顯示內部原因** |
| `ban` | 政策違規的永久停權 | 立即、無期限 | 無（可解除）| 原因代碼＋公開說明＋申訴方式 |
| `suspension` | 暫時停權（到期自動解除）| 立即 | 必填 `expires_at` | 同 ban，加上到期時間 |

**欄位（建議 schema，`0001_init.sql`（歷史上的 0012）；原 0011 留給 `standing_version`，見 [11](11-standing-sync.md) §3.1；本表須加讓 `standing_version` 遞增的 trigger）**：

```sql
CREATE TABLE account_sanctions (
  id            TEXT PRIMARY KEY NOT NULL,              -- uuidv7
  user_id       TEXT NOT NULL REFERENCES users (id),
  kind          TEXT NOT NULL CHECK (kind IN ('security_lock','ban','suspension')),
  reason_code   TEXT NOT NULL,                          -- 固定目錄：security, fraud, harassment, spam, illegal, tos, other
  public_note   TEXT,                                   -- 使用者看得到，≤300；寫入時提醒「這是對使用者說的」
  internal_note TEXT,                                   -- 只有員工看得到；絕不進 RPC／事件／使用者 API／稽核 detail
  appeal_url    TEXT,                                   -- 空＝用 clients/settings 的預設申訴方式
  starts_at     INTEGER NOT NULL,
  expires_at    INTEGER,                                -- suspension 必填；其他可選
  created_by    TEXT,                                   -- 員工 user id；產品請求則為 NULL＋requested_by_client
  requested_by_client TEXT,                             -- 'unibooks'|'unicou'（§C.5）
  lifted_at     INTEGER,
  lifted_by     TEXT,
  lift_reason   TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX ix_sanctions_user_active ON account_sanctions (user_id) WHERE lifted_at IS NULL;
CREATE INDEX ix_sanctions_expiry ON account_sanctions (expires_at) WHERE lifted_at IS NULL AND expires_at IS NOT NULL;
```

「生效中」＝`lifted_at IS NULL AND starts_at <= now AND (expires_at IS NULL OR expires_at > now)`。

**如何維持現有約十幾個讀 `is_active=1` 的地方不用改**（`readSession`、`loadGrants`、`getProfiles`、`resolveUsername`、`acceptConsents`、`authorize`、passkey／SSO／學校流程等）：把 `users.is_active` 當作**物化旗標**——「沒有任何生效中的處分、也沒被刪除」＝1。建立處分時同一 batch 設 `is_active=0`（沿用 `lockUser` 的 session 撤銷、`token_version+1`）；解除、到期時，**只有在沒有其他生效中處分且 `deleted_at IS NULL`** 才設回 1。到期處理：cron（已有每 10 分鐘的 `drainOutbox` 排程）掃 `ix_sanctions_expiry`，並在 `completeSignIn`／`checkSession` 遇到「已到期但尚未被 cron 解除」時**即時解除**（避免最多 10 分鐘的假封鎖）。`lock_reason` 欄位保留一版（相容），之後由處分表取代。

**生效順序與產品判斷（聯集）**：產品拒絕 ＝ 平台處分生效 **或** 產品本地處分生效。平台處分**不複製**成產品的本地停權列（避免解除時兩邊不同步），產品的本地停權也**不寫回** UniAuth。

**產品如何在「下一個請求」拒絕**：
- `checkSession` 擴充（§A.4）：`status` 維持 `'ok'|'locked'|'deleted'|'not_found'`（任何生效中處分＝`'locked'`，與既有契約相容；產品今天沒有人依賴它），並新增 `restriction?: { kind, reasonCode, publicNote, expiresAt, appealUrl }`（**永遠不含 `internal_note`**）。
- UniBooks `resolveUser` 併入同一次 `checkSession`（60 秒快取）；`status !== 'ok'` → 401/403 `auth.errAccountDisabled` 並在 `extra` 帶 `restriction`；refresh 輪替同樣檢查（直接解掉「事件延遲期間 refresh 照常」）。UniCou 同樣在 `authenticate` 與 refresh 加（需新增 `checkSession` 呼叫與快取，其餘已有 `token_version` 即時失效）。
- 事件是快路徑：`account.locked` 沿用名稱，**改為帶完整 standing 快照**（含 `restriction`）；新增 `account.unlocked`、`sanction.created`、`sanction.lifted`（皆帶快照；**到期不發事件**，產品以本地時間判斷）。舊版消費者忽略多出的欄位。**事件投遞失敗時**由 refresh 的 `getStanding` 兜底，延遲上限＝一個 access token 壽命（15 分鐘）。精確 payload 見 [11](11-standing-sync.md) §4。
- 本地副作用（刊登可見、推播、排程信件）：產品增加本地欄位 `platform_restricted_at`（事件／`checkSession` 設，`account.unlocked` 清），並把 `accountDisabled` 與**十幾個**直接讀 `isActive／isBanned` 的 SQL 述詞（UniBooks：`jobs/index.ts`、`queues/push.ts`、`queues/email.ts`、`routes/accounts.ts: /users/:id`、`drives.ts`、`admin/organizations.ts` 等）收斂成同一個 helper。**是否因平台停權而隱藏刊登**是政策問題（待決 C4），預設建議：`security_lock` 隱藏（可能被盜）、`ban`／`suspension` 隱藏並暫停進行中訂單的推播，不自動取消訂單（交產品流程處理）。

**使用者在登入頁看到什麼**：憑證驗證成功後（維持防列舉），`auth.errAccountRestricted`（HTTP 403）帶 `extra: {kind, reasonCode, publicNote, expiresAt, appealUrl}`；託管頁、產品 RPC 轉送（UniBooks `unwrapAuth` 會帶 `extra`）都顯示同一組文字（i18n 以 `reasonCode` 查，`publicNote` 附在後面）。已登入瀏覽器：`readSession` 回 null 時目前顯示「未登入」；建議託管頁登入後的錯誤才是解釋的地方，不另外做「被鎖定頁」（避免洩漏）。`security_lock` 的文字固定通用，**不顯示 `publicNote`**。

**誰可以發動／解除**（權限目錄新增）：

| 動作 | 建議權限 | 備註 |
| --- | --- | --- |
| 建立 `security_lock`、解除 `security_lock` | `users.lock`（現有）| `user_support` 保留；對員工帳號仍要 `staff.manage` |
| 建立 `ban`／`suspension` | 新 `users.ban`（**已決定 C1**：`platform_admin`＋`user_support`，不新增 `trust_safety`）| 必填 `reason_code`＋`public_note`；對員工帳號要 `staff.manage` |
| 解除 `ban`／`suspension` | `users.ban`；**不需要第二位覆核（已決定 C2）** | 稽核必填 `lift_reason` |
| 看 `internal_note` | `users.read` 以上 | 不進任何產品 API |
| 產品管理員「請求」平台處分 | **不做（已決定 C3）** | 以 email 轉交客服 |

**稽核**：`admin.sanction_created／lifted／expired`（`actorKind`: `admin`／`system`；`detail`: `kind`、`reasonCode`、`expiresAt`，**不含** `internal_note`、`public_note` 全文）；產品請求另寫 `sanction.requested`。保留期限：處分列與稽核一起保留（待決 C5）。

### C.4 與「每產品停權」的互動、以及遷移

- 每產品停權不動：UniBooks 的 `PATCH /admin/users/:id is_active=false`（及其區域範圍規則）、UniCou 的 `is_banned／is_active`。兩者都是**產品自己的欄位、原因、申訴**，產品自己顯示。
- 聯集：平台處分擋所有產品；產品處分只擋該產品。解除平台處分**不會**解除產品停權，反之亦然。產品 UI 的使用者詳情可並列顯示「平台處分（唯讀）」與「本產品停權」。
- **UniBooks 既有停權使用者的遷移**（修 §C.2 第 8 點）：匯入工具必須
  1. 對 UniBooks `is_active=0` 且**非**待啟用（有 `passwordHash` 或 `googleId` 或 `lastLoginAt`）、未刪除者：UniAuth **匯入為 `is_active=1`**（不是鎖定），UniBooks 本地列保持 `is_active=0`（＝產品停權，登入時 `finishUniauthSignIn` 的 `accountDisabled` 擋下）。
  2. 待啟用的註冊（`is_active=0` 且無密碼無 Google 無登入）：**不匯入**（或匯入為 `activated_at IS NULL` 的邀請列，依 `createInvite` 語意；建議不匯入，使用者重新註冊）。
  3. `is_banned=1`、`ban_reason`：留本地，不進 UniAuth（維持現狀）；匯入報告列出數量供人工確認。
  4. 若正式環境已用舊邏輯匯入：用一支修正腳本，把「UniBooks 本地 `is_active=0` 且 UniAuth `is_active=0` 且 UniAuth 無 `admin.user_locked` 稽核列」的人改回 UniAuth `is_active=1`（先匯出名單人工確認；**未驗證是否已發生**）。
  5. 若真有人在 UniBooks 已被處分且政策上要升級為平台處分，那是人工逐案建立 `ban`，不是批次轉換。
- **（已決定 C3：不做）產品管理員請求平台處分**（C.5）：新 RPC `requestPlatformSanction({userId, reasonCode, note})`（`note` 是給審核者看的內部文字）寫入 `sanction_requests`（`client_id`＝綁定決定，不可偽造），在 UniAuth 後台以 `users.ban` 持有者的佇列處理；處理結果用 `sanction.request_decided` 事件通知該產品（不含內部備註）。不直接賦予產品管理員 `users.ban`。

### C.5 RPC／事件變更摘要

| 項目 | 變更 |
| --- | --- |
| `checkSession` / `getStanding` | `status:'locked'` 涵蓋所有生效處分；`restriction` 與 `staff`（含 `dormant`）放在新的 `getStanding`（[11](11-standing-sync.md)），`checkSession` 保留相容，不再擴充；不做 `ref` |
| `getProfiles` 等 | 「已鎖定視為不存在」維持（含 `ban`／`suspension`）|
| 事件 | `account.locked` 帶完整快照（含 `restriction`）；新增 `account.unlocked`、`sanction.created`、`sanction.lifted`（到期不發事件）；~~`sanction.request_decided`~~（C3 不做）。見 [11](11-standing-sync.md) §4 |
| 新 RPC | ~~`requestPlatformSanction`~~（C3 不做）；新增 `getStanding`（見 [11](11-standing-sync.md)）|
| 錯誤碼 | 新 `auth.errAccountRestricted`（保留 `auth.errAccountDisabled` 給刪除／遷移用）；Web／產品 i18n 補 `reasonCode` 文字 |
| Admin API | `POST /admin/users/:id/sanctions`、`POST /admin/sanctions/:id/lift`、`GET /admin/users/:id/sanctions`、`GET /admin/sanction-requests`；舊 `lock／unlock` 保留為 `security_lock` 的捷徑 |

### C.6 需要的測試

- UniAuth：建立／解除／到期各類型；多個處分並存時 `is_active` 物化正確（解除一個不誤復原）；到期後即時與 cron 兩條路都解除；`completeSignIn` 與 passkey 路徑在憑證正確時回 `errAccountRestricted` 並帶正確 `extra`、憑證錯誤時**不洩漏**；`internal_note` 不出現在任何 RPC／事件／使用者 API／稽核 detail（以序列化結果掃描）；`checkSession.restriction` 形狀；`users.lock` 持有者不能處理員工帳號、不能建立 `ban`；`account.locked／unlocked` 事件收件者與 `event_outbox` 重送；鎖定員工後 `loadGrants` 為空且解除後恢復；`requestPlatformSanction` 不可偽造 client、不直接生效。
- 遷移：UniBooks 匯入工具對「停用」「待啟用」「已刪」「`is_banned`」四類各一筆斷言輸出的 `is_active` 與是否匯入。
- 產品（各自 repo）：UniBooks `resolveUser` 在 `status:'locked'` 時下一個請求即 401/403（快取過期與事件清快取兩種）；refresh 在 UniAuth 鎖定時拒絕（不靠事件）；事件延遲情境；`account.unlocked` 清本地旗標；本地停權與平台處分聯集（解除其一不誤開放）；UniCou 同。

### C.7 待決問題（C）

- **C0（改變已決定事項）**：確認增補「平台層級處分」，並接受 [00-concept](00-concept.md) §9、[01-schema](01-schema.md) 的「UniAuth 不存 `is_banned`」改寫為「UniAuth 不存**產品**停權，但存**平台**處分」。
- **C1**：誰可以發動平台 `ban`／`suspension`？只有 `platform_admin`、新角色 `trust_safety`、還是 `user_support` 也行？員工帳號一律要 `staff.manage`（延續現行規則）可以嗎？
- **C2**：有沒有申訴？申訴管道是 email／表單／UniAuth 內建流程？`ban` 的解除是否需要第二位員工覆核？
- **C3**：產品管理員要不要有「請求平台處分」的管道（`requestPlatformSanction`）？還是只能自己停用產品帳號、由平台人員另行發現？
- **C4**：平台處分是否**自動隱藏該人在 UniBooks 的刊登**（以及 UniCou 的名冊／討論內容）？`security_lock` 與 `ban`／`suspension` 要不要不同？進行中的訂單怎麼辦（自動取消？通知對方？維持）？
- **C5**：資料保留：處分列保留多久？被處分者**刪除帳號**後是否保留可擋重註冊的雜湊（email 雜湊）與處分紀錄？這是隱私與防濫用的取捨，需法務／政策。
- **C6**：`suspension` 到期後是否通知本人（信）？處分建立時是否寄信（目前鎖定不寄）？
- **C7**：UniBooks 若真有舊的「停權」資料在 `is_banned／ban_reason`（B5），要不要一併顯示在後台作為歷史？
- **C8**：`security_lock` 的解除路徑：只能員工解，還是本人通過「忘記密碼＋信箱驗證」自助解？

---

## 待決事項總表

| # | 主題 | 決定什麼 | 我的建議 |
| --- | --- | --- | --- |
| A1 | 員工與 passkey | 沒有 passkey 就被授角色怎麼辦；非 production 是否豁免 | **已決定**：授予但權力休眠；非 production 不休眠 |
| A2 | 保護層級 | 帳號層還是 session／近期層 | **已決定**：只做帳號層，不做 per-session amr／step-up |
| A3 | 快取 | 無權限快取與停權延遲 | **已決定（取代）**：產品本地鏡像＋事件，無 TTL 快取，見 [11](11-standing-sync.md) |
| A4 | Firefox | 是否支援員工在 Firefox 使用 UniBooks | **已決定**：支援，託管頁登入 fallback（§D.1）|
| A5 | UniCou | 何時接 `getStaffScopes`、退役本地 passkey／角色 | **已決定（Claude 代為決定，2026-12-12，使用者可推翻）**：在真人資料遷移的同一個切換日把 UniCou 的 `UA_STANDING` 從 `legacy` 切到 `mirror`（程式已接好，0 行碼；切換前先跑 `migrate/staff-roles.ts` 並確認 `[standing] mismatch` 為 0）；本地 `role`、`admin_scope`、`passkeys.ts` 的退役併入 B7。UniCou 管理端只有 Web（使用者確認），不需要 App 託管登入。**現況**：UniCou 沒有 `ua_staff` 鏡像；校方管理者改由每個後台請求呼叫 `getStaffScopes`（學校職務第二期），平台管理員仍讀本地欄位 |
| A6 | 本地 passkey 2FA | `passkeyOwners` 遷移期限與方式 | **已決定（Claude 代為決定，2026-12-12，使用者可推翻）**：不設獨立期限、不強制重新註冊；遷移日人工寄一封通知信（名單來自 `passkey-owners.json`），窗口內保留 UniBooks 本地 2FA，B7 清理時一併刪除。一般使用者的 2FA 是選用，期限到了只是回到「只有密碼」；員工的 passkey 已由 UniAuth 強制 |
| B1 | 顯示名稱／頭像 | 全域還是各產品可覆寫 | **已決定**：全域 |
| B2 | 產品內「刪除」 | 離開本產品／刪整個帳號／並存 | **已決定**：「離開本產品」，說明 CycleUni 帳號仍在並附刪除連結（§D.5）|
| B3 | 學校主檔 | 單一擁有者 | **已決定（Claude 代為決定，2026-12-12，使用者可推翻）**：UniAuth。產品只留政策旗標；UniCou 的學校實體（節次、SSO、名冊）是另一個概念，不受影響。注意：UniAuth 沒有單筆新增／修改學校的路由，只有批次匯入（`/admin/schools/import`）；兩個產品都還沒消費 `school.changed`。上線前最小做法：UniBooks 在 uniauth 模式鎖住主檔欄位的編輯；同步消費可上線後。**要使用者確認**：主檔只能用批次匯入編輯是否可接受 |
| B4 | 語系 | `users.locale` 與介面語言是否統一 | **已決定（使用者，2026-12-12）：統一，以 UniAuth 為準**。UniCou 已完成：新欄位 `ua_locale` 如實保存（含 `zh-HK`），`users.locale`（`zh-TW`／`en`）只在 UniAuth 的值改變時才被覆寫，使用者在 App 內的選擇在那之前保留。寫回：新增產品可呼叫的 `setLocale` RPC（進行中），UniBooks 與 UniCou 在使用者改語言時呼叫，兩邊才真正同步 |
| B5 | UniBooks `is_banned` | 欄位是否可刪 | **已決定（使用者，2026-12-12）：刪，先在分支上處理**。UniBooks 分支 `feat/remove-is-banned` 已完成（讀寫全部移除、migration `0016`、797 個測試通過），未合併。**前置條件：C7**（匯入遷移會把本地被停權者變成啟用帳號，欄位一刪就解封）。套用 migration 到 production 前先查 `SELECT COUNT(*) FROM users WHERE is_banned=1` |
| B6 | 機構／書展角色 | 是否留產品 | **已決定（使用者，2026-12-12）：留在產品** |
| B7 | 回滾窗口 | 何時清本地憑證與欄位 | **已決定（Claude 代為決定，2026-12-12，使用者可推翻）**：**窗口＝從「真人資料切換完成日」起算 30 天**；第 30 天一次清本地 `password_hash`、`google_id`、舊登入分支與 `AUTH_BACKEND`／`UA_STANDING` 旗標；`users.role`、`staff_managed_regions` 等欄位再多留一個版本才 drop。窗口越長，回滾越會丟掉 UniAuth 已寫入的資料，舊雜湊也是資安負債。**現況下最簡單的做法（產品尚未上線、D1 沒有真人資料，使用者 2026-12-12 說明）：** 切換發生時若產品**還沒有任何真人使用者**，窗口是 0 天——不需要 D1 備份、副本演練或回滾路徑，切換後做完冒煙測試就可以直接清；30 天只在「切換當天已有真人」時才適用 |
| C0 | 改變已決定事項 | 接受新增平台處分 | **已決定**：接受 |
| C1 | 發動權 | 誰能 ban／suspend | **已決定**：`platform_admin`＋`user_support`（權限 `users.ban`），不新增角色；員工帳號要 `staff.manage` |
| C2 | 申訴 | 有無申訴、覆核 | **已決定**：只提供聯絡方式，無流程、無覆核 |
| C3 | 產品請求 | 要不要 `requestPlatformSanction` | **已決定**：不做 |
| C4 | 隱藏刊登 | 平台處分是否隱藏 UniBooks 刊登 | **已決定**：三種 kind 都軟隱藏，由鏡像狀態過濾，解除自動恢復 |
| C5 | 保留 | 處分與重註冊防護的保留期限 | **已決定**：處分列結束後 2 年；僅有生效 ban 者刪帳後保留加鹽 email 雜湊 1 年（§D.4）|
| C6 | 通知 | 處分／到期是否寄信 | **已決定（Claude 代為決定，2026-12-12，使用者可推翻）：上線時一律不寄處分信，程式不變。** 理由（低負載）：本人下次登入時託管頁已顯示類型、原因與聯絡方式（C2），寄信多一個信件型別、觸發點與測試，且信件文字屬 M4（法務）範圍，內容未定前不該先寫死。若 M4 之後決定要寄：只寄 `ban`、`suspension`（類型、對本人的說明、結束日、聯絡方式；用中性字句，不承諾申訴結果）；`security_lock` 與到期**永遠不寄**（鎖定原因可能是信箱疑似被盜，寄信等於通知攻擊者）；約 100–130 行加測試，無 migration、無 RPC |
| C7 | 舊 ban 資料 | 是否顯示歷史 | **已決定（使用者，2026-12-12）：B5 套用前，把 UniBooks 被停權的人轉成 UniAuth 的 `ban` 處分並設 `is_active=0`（實作中）**。討論過程：討論代理發現，目前遷移把 `is_banned=1` 的人以啟用帳號匯入，只靠本地欄位擋；欄位刪除後這些人等於被解封，UniCou 與 CycleUni 帳號中心也擋不住。建議：B5 套用前，把 `productBanned` 名單轉成 UniAuth 的 `ban` 處分並設 `is_active=0`（擴充 `migrate/unibooks.ts` 約 30–50 行；`public_note` 用固定通用句，不照搬舊自由文字）。這**推翻**先前代為決定的「匯入皆啟用」（§C.4）|
| C8 | 鎖定自助解除 | 本人能否自助解 `security_lock` | **已決定（Claude 代為決定，2026-12-12，使用者可推翻）：不做自助解除，只由員工解除**。`security_lock` 一律由員工或帳號合併造成；經信箱解除的流程正好對「信箱疑似被盜」失效。隱私文字不得提自助解除（13 §6）。0 行碼 |

### 建議的實作順序（若全部採用建議）

1. **先修正確性洞（小、獨立）**：UniBooks→UniAuth 匯入對 `is_active` 的處理（§C.4）；UniBooks 未閘的帳號路由。
2. [11-standing-sync.md](11-standing-sync.md) U1–U3、B1–B3（standing 鏡像；取代原本的「`checkSession` 合併＋60 秒快取」與「採用 `checkSession.status`」）。
3. UniAuth：`account_sanctions`（`0012`）＋`auth.errAccountRestricted`＋後台頁；產品以 `ua_status`／`ua_restriction` 拒絕與隱藏刊登（§D.3）。
4. 託管頁登入 fallback（UniAuth `require=passkey`；UniBooks start／callback，§D.1）。
5. 員工 `passkey_required` 強制與休眠授權（§D.2）；UniBooks／UniCou 本地 passkey 退役（A6 待決）。
6. UniCou 接 standing（A5 待決）。
7. ~~選項 1b~~（已決定不做）。

---

## D. 已決定事項的設計補充（decided by Claude on 2026-12-11, user may override）

### D.1 UniBooks 的「託管頁登入」fallback（A4）

**觸發**：(a) 登入頁偵測 `PublicKeyCredential.getClientCapabilities().relatedOrigins` 不為真（Firefox、部分密碼管理器），而該帳號需要 passkey；(b) 任何產品 RPC 登入回 `auth.errSecondFactorRequired`（`passkey_required` 帳號用密碼／Google／Apple）；(c) 使用者按「用 CycleUni 登入」。三者都導向同一條路：

1. `GET {API}/auth/uniauth/start?require=passkey&next=/path`（`{API}` 為 UniBooks 現有的 API 前綴，未驗證實際字首）。伺服器產生 `state`、PKCE `verifier`、`nonce`，**存在簽章的短效 HttpOnly cookie**（`__Host-` 前綴、10 分鐘、`SameSite=Lax`、內容用 `SECRET_KEY` 做 HMAC；`next` 只接受以單一 `/` 開頭的站內路徑，擋開放重導向），**不寫 D1／KV**。回 302 到 `https://cycleuni.com/account/authorize?client_id=unibooks&redirect_uri={origin}/{API}/auth/uniauth/callback&state=…&code_challenge=…&code_challenge_method=S256&nonce=…&require=passkey`。
2. UniAuth 託管頁（[02](02-rpc-api.md) §4.1 的靜態頁）：已登入且 session 的 `amr` 含 `passkey` → 直接 `POST /authorize`；否則顯示 passkey 步驟（儀式發生在 `cycleuni.com` 自己的 origin，**不需要 ROR，Firefox 可用**）。**UniAuth 要新增**：`POST /authorize` 欄位 `require: 'passkey'`；`services/authorize.ts: authorize()` 在 `session.amr` 不含 `passkey` 時回 `auth.errSecondFactorRequired`（伺服器端證明，與 `prompt=login` 的 `REAUTH_WINDOW` 同一類檢查）；`web` 的 authorize 頁在收到該錯誤時進入 passkey 步驟。`ctx.amr` 已會隨 `exchangeCode` 回傳。
3. `GET {API}/auth/uniauth/callback?code&state`：比對 cookie 的 `state`、清掉 cookie、`AUTH.exchangeCode({code, codeVerifier, redirectUri})`，其餘同現有 `finishUniauthSignIn`（`mirrorUser` 寫入結果裡的 `standing`、處理 `consentsRequired`、發產品 session），最後 302 到 `next`。`error` 參數或 state 不符 → 302 到登入頁並帶 `?sso_error=`。
4. 需要在 UniAuth 的 `CLIENT_REDIRECT_URIS`（`api/wrangler.jsonc`）為 `unibooks` 登記這個 callback（`redirect_uri` 必須精確相等）。

**測試**：PKCE 驗證失敗、`state` 不符與重放、`next` 開放重導向（`//evil`、`https://…`、`/\evil`）、cookie 旗標、未註冊的 `redirect_uri`、`session.amr` 缺 `passkey` 時 `require=passkey` 被擋、不支援 ROR 的瀏覽器走此路、`consentsRequired` 非空時導向條款頁。**成本**：每次登入多一次整頁往返，只在 fallback 時發生；請求路徑 0 影響。UniCou 的 App 流程（[02](02-rpc-api.md) §4.2）同形，細節隨 A5。

### D.2 員工 passkey 的執行點（A1／A2）

> **2026-12-22 更新**：A1／A2 的「員工一定要 passkey」已由使用者改為「密碼以外都可以」，現行規則見 [07](07-admin-roles.md) §7.1；下文與其衝突之處以該節為準。

- **授角色**（`grantRole`）：不檢查 passkey，直接寫入；快照的 `staff.dormant=true`、roles 為空，帳號中心與後台對該使用者提示「註冊 passkey 後角色才生效」。**非 production 不休眠**（`ENVIRONMENT !== 'production'`）。
- **註冊第一把 passkey 且持有員工角色**：同一批設 `passkey_required=1`，並 `token_version+1`（把註冊前、沒有 passkey 背書的產品 session 作廢；註冊當下那個 session 也會被作廢，使用者要用 passkey 重新登入，這是刻意的）。產品在下一次 refresh 看到 `tokenVersion` 上升就撤銷 family。
- **持有員工角色者**：不可把 `passkey_required` 關掉、不可刪最後一把 passkey（`auth.errStaffPasskeyRequired`；現行 `deletePasskeyFor` 在刪到最後一把時會自動把 `passkey_required` 關成 0，對員工要改成拒絕）。
- **登入端執行一次**：`passkey_required=1` 的帳號，產品 RPC 的密碼／Google／Apple 登入本來就 fail closed（`completeSignIn`），成功的產品登入必定是 passkey 登入或託管頁二步驟，所以產品 token 天生有 passkey 背書，**產品不記 `amr`、不做自己的 passkey**。產品端沒有任何 per-request 判斷（只看快照的 `dormant`）。
- 這同時是 UniBooks／UniCou 退役本地 passkey 的前提；退役的時程（A6）與 UniCou 切換（A5）待使用者決定。

### D.3 平台處分的簽發、顯示與產品端效果（C1／C4）

- 簽發：`platform_admin` 與 `user_support`（權限 `users.ban`）；`security_lock` 沿用 `users.lock`；員工帳號一律要 `staff.manage`；不做產品請求流程（C3）。後台 API 與表 schema 見 §C.3／§C.5（migration 編號改 `0012`）。
- 產品端：鏡像欄位 `ua_status='locked'`、`ua_restricted_until`、`ua_restriction`（[11](11-standing-sync.md) §3.2）。**拒絕**：`resolveUser` 對鎖定中者回 403 `auth.errAccountDisabled`，`extra` 帶 `restriction`（`security_lock` 不帶 `publicNote`）。
- **UniBooks 刊登軟隱藏（C4）**：在目前直接讀 `users.isActive`／`isBanned` 的地方（§C.3 列的 `jobs/index.ts`、`queues/push.ts`、`queues/email.ts`、`routes/accounts.ts: /users/:id`、`drives.ts`、`admin/organizations.ts` 與刊登列表查詢）收斂成一個共用述詞 helper：

```sql
-- 平台處分生效中（ms 時間，傳入 now）：
(users.ua_status = 'locked' AND (users.ua_restricted_until IS NULL OR users.ua_restricted_until > :now))
```

  刊登可見＝賣家**本地未停權**且**不滿足上式**。不寫入任何刊登資料，所以解除（鏡像更新）或到期（時間經過）時**自動恢復**，不需要事件或排程。進行中的訂單不自動取消（交產品既有流程）；推播與排程信件對上式為真者略過。
- 註：這些列表查詢的 SQL 述詞要能用 index／join 賣家的 `users` 列；實際查詢計畫未驗證，實作時用 `EXPLAIN` 確認不引入全表掃描。

### D.4 保留期限與隱私影響（C5）

- **處分列**（`account_sanctions`，含 `internal_note`）：處分結束（解除或到期）後保留 **2 年**，由每日 cron 刪除；**帳號被刪除不會立刻刪處分列**（帳號列是軟刪除，`user_id` 仍有效），刪帳時說明與備註清除、處分結束，並於**刪帳與處分結束較晚者之後 1 年**刪除（2026-12-12 修訂）。永久 `ban` 每 2 年複審一次（`reviewed_at`）。
- **重註冊防護**：帳號被刪除當下，若該帳號有**生效中的 `ban`**，才寫入 `banned_email_hashes(hash PRIMARY KEY, sanction_id, created_at, expires_at)`，`hash = HMAC-SHA256(SANCTION_HASH_KEY, 小寫正規化 email)`（`SANCTION_HASH_KEY` 是 Worker secret，不在資料庫，所以只拿到資料庫無法對照 email）；`expires_at = 刪除時間 + 1 年`，cron 清除。`suspension`、`security_lock`、已解除的 `ban` **不**保留雜湊。檢查點：email 即將成為「已驗證」的當下（註冊確認、第一次 Google／Apple 建立帳號），命中則以通用的 `auth.errAccountRestricted` 拒絕；註冊回應本身維持一致（不洩漏）。實際檢查點與現有 `register`／`activate` 程式碼的對應**尚未讀碼驗證**，由處分任務（U4）確認。
- **About 隱私文案（建議，法務確認前不要發布）**：「若你的帳號因違反使用規範被停權，之後又刪除了帳號，我們會保留你電子郵件地址經不可逆雜湊後的值最長 1 年，只用來防止同一地址被用來重新註冊；不保留明文地址，也不用於其他目的。處分紀錄（類型、原因代碼、對你顯示的說明、起訖時間，以及員工內部備註）在處分結束後保留 2 年，用於處理申訴與判斷重複違規，之後刪除。」
- **隱私影響**：(1) 使用者行使刪除權後仍有個資（處分紀錄與雜湊）保留至多 2 年／1 年；(2) 雜湊雖不可逆，但對「是否被停權過」仍是可比對的識別碼（持有 secret 者可驗證某 email）；(3) `internal_note` 可能含第三方資訊，**最小化**做法：只有 `users.read` 以上員工可見、不進任何 RPC／事件／稽核 detail；(4) 是否符合適用法規（個資法／GDPR 的正當利益與保存期限）**未經法務確認**，這是上線前須做的事，而不是本文已解決的事。

### D.5 B1／B2 的落地

- **B1**：產品移除 `PATCH /me` 的 `first_name`／`last_name`／頭像上傳（uniauth 模式回 409＋UniAuth 帳號中心連結）；`users.name`、`avatar_url` 為鏡像，只由 `mirrorUser` 與 refresh 時 `getStanding.user.profileVersion` 變動更新（[11](11-standing-sync.md) §7.3）。UniAuth 側 `updateProfile`／`setUsername` 的 RPC 不做（導向帳號中心即可，省 RPC 面）；頭像上傳在 UniAuth 帳號中心（`/me/avatar` 仍屬規劃中，未實作）。
- **B2**：產品內「刪除帳號」的確認畫面改為「離開 UniBooks」：說明刪除本產品資料、**CycleUni 帳號與其他產品不受影響**，並附連結到 UniAuth 帳號中心的刪除頁。`deleteAccount`（產品側）保持只刪產品資料；`mirrorUser` 遇到 `deletedAt` 已設的列時，視為新使用者（清掉 `deletedAt`、`isActive=1`、重建預設設定），不再永遠 403。UniCou 同（擁有課程者仍須先處理課程，既有規則）。
