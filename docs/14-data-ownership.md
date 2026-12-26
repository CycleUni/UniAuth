# 資料歸屬表：一個欄位該放 UniAuth、UniBooks 還是 UniCou

> 用途：新增欄位或資料時，查這份表決定放哪裡，以及哪些東西**不得**離開 UniAuth。事實依據是 2026-12-12 讀程式的結果（括號內是位置），不是記憶。
> 範圍：UniAuth `api/src`（migration 目錄 `api/src/db/migrations`，目前 `0001_init.sql`、`0002_seed_geo.sql`、`0003_outbox_claim.sql`、`0004_cleanup_indexes.sql`、`0005_display_name_from_parts.sql`、`0006_users_created_index.sql`、`0007_passkey_default_name.sql`、`0008_show_avatar.sql`、`0009_drop_allowed_origins.sql`、`0010_drop_client_settings.sql`、`0011_audit_partial_indexes.sql`、`0012_users_unconfirmed.sql`、`0013_avatar_visibility.sql`、`0014_avatar_visibility_validate.sql`，D1 時期的 0001–0016 已合併進 `0001_init.sql`）、UniBooks `server/src`（至 `0015_ua_standing`）、UniCou `api/src`（至 `0003_ua_standing`）。UniBooks／UniCou 都在 `feat/uniauth-integration` 分支，**2026-12-18 讀本機檢出的 `wrangler.jsonc`：UniBooks（`feat/uniauth-integration`）是 `AUTH_BACKEND: "local"`、`UA_STANDING: "legacy"`；UniCou（`fix/design-review-p0`）是 `AUTH_BACKEND: "uniauth"`，沒有設 `UA_STANDING`（預設值未驗證）；UniAuth 自己的 `UA_STANDING` 是 `mirror`**（會隨分支與部署變動，以各 repo 現況為準）；本文的「產品端」描述的是 uniauth 模式的程式行為，不是已上線狀態。
> 相關：[01](01-schema.md)（schema）、[06](06-school-verification.md)、[07](07-admin-roles.md)、[08](08-account-boundary.md)（邊界討論）、[11](11-standing-sync.md)（快照與事件）、[13](13-privacy-text-gaps.md)（隱私文字缺口）。標「未驗證」者是我沒能從程式確認的。
> **隱私缺口修正（2026-12-12，決定見 [08](08-account-boundary.md) P1–P4）：** 授權碼不再帶學號且 `auth_sessions.student_no` 不再寫入（0015 清舊值）；刪帳會刪除 `auth_sessions`、`user_consents`、`user_products`；90 天清除後發 `school.pii_cleared` 給 UniBooks。下表與 §3–§5 已照新行為改寫，已修正處標「（已修正）」。

## 1. 原則與決策清單

1. **UniAuth＝你是誰、能不能登入、持有哪些身分與角色。** 帳號身分、憑證、帳號層級狀態、學校宣告與驗證、站務角色、平台層級處分。
2. **產品＝你在產品裡做什麼。** 刊登、訂單、聊天、課程、點名、通知偏好、介面語言。誰看得到頭像由 UniAuth 決定，產品照著做（UniBooks 自己的 `show_avatar` 尚未併入）。
3. **每產品的限制留在產品；全平台的處分在 UniAuth。** 產品可有自己的停權（UniBooks `is_active=0`、UniCou `is_banned`；UniBooks 的 `is_banned` 已在 0016 刪除，匯入時轉成 UniAuth 的 `ban` 處分），平台處分是 `account_sanctions`，由快照傳給產品。
4. **產品只拿到「做事需要的最小集合」。** 快照與事件不帶校園信箱、學號、內部備註、別的產品的角色；要敏感值只能由本人操作時呼叫 `getSchoolStatus`。
5. **產品裡的 UniAuth 資料只是鏡像**（`ua_*` 欄位、學校鏡像表），永遠以 UniAuth 為準，產品不得自己決定寫入。

**新欄位 X 放哪裡？**

- [ ] 它是否要在**所有產品**一致（登入、帳號狀態、角色、學校驗證、條款）？是 → UniAuth。否 → 下一題。
- [ ] 只有**一個產品**的功能會讀寫它？是 → 該產品，不進 UniAuth、不進快照。
- [ ] 兩個產品都想要，但**語意可以不同**（例如顯示名稱、介面語言）？先問使用者決定（[08](08-account-boundary.md) B1／B4），預設各自保存；不要偷偷放進 `users`。
- [ ] 它是**憑證、個資或敏感備註**（密碼、金鑰、學號、信箱、內部備註、學生證）？→ UniAuth，且要寫進 §3 的「不離開」清單並**補測試**。
- [ ] 產品要在 SQL 裡 JOIN／過濾它（刊登頁、管理員篩選）？→ 在 UniAuth，產品存**唯讀鏡像**；寫進快照（並更新 `standing.ts` 與 §2），不要產品自行決定。
- [ ] 寫進 UniAuth 後，要不要跟著**帳號刪除、保留期限**？在 §4 補一列；`deleteAccount` 不會自動清新表。
- [ ] 會不會改變產品看到的狀態？會 → 要有 `standing_version` 觸發器（migration 0011 的做法），否則鏡像不會更新。

## 2. 資料歸屬表

欄位：項目｜真實來源｜產品端副本（同步方式、過時風險）｜離開 UniAuth？（快照／事件／RPC）｜保留與刪除｜備註。

### 2.1 UniAuth 資料表（Neon Postgres，Hyperdrive `UNIAUTH_DB`）

| 項目 | 來源 | 產品端副本 | 離開 UniAuth？ | 保留／刪除 | 備註 |
| --- | --- | --- | --- | --- | --- |
| `users`：`email`、`email_verified_at`、`username`、`display_name`、`given_name`、`family_name`、`avatar_url`、`show_avatar`、`locale` | UniAuth | UniBooks `users.email`、`name`（`mirrorRow` 每次登入若不同則覆寫）；`avatar_url`、`first/last_name` **只在建列時**複製。UniCou `users.email/display_name/locale` 每次登入覆寫，`zh-HK` 折成 `zh-TW`（`unicouLocale`） | **是**：`AuthUser`（登入結果、`getStanding`（狀態 ok）、`checkSession`）。**事件不帶** profile | 刪帳：email 改 `deleted-<id>@deleted.invalid`、名稱 `Deleted user`、其餘 NULL（`deleteAccount`） | `profileVersion` ＝ `updated_at`。UniBooks 頭像、名與姓之後不更新（見 §5） |
| `users`：`password_hash` | UniAuth | 無（`mirrorUser` 建列 `passwordHash: null`；遷移列仍有舊 hash，見 [08](08-account-boundary.md) B.2） | **否**，只給 `hasPassword` 布林 | 刪帳設 NULL | 守門測試薄弱，見 §3 |
| `users`：`is_active`、`lock_reason`、`deleted_at`、`is_platform_admin`、`passkey_required` | UniAuth | `ua_status`、`ua_restriction`、`ua_staff`（見 2.3）；`passkey_required` 只在 `AuthUser.passkeyRequired` | 狀態：**是**（`status`＝ok／locked／deleted，`restriction`）。`is_platform_admin` **否**（只在後台顯示為角色）。`lock_reason` **否（快照）**，但**員工後台會顯示**，見 §5 | `is_active` 是「有處分」的具現旗標；`lock_reason` ＝內部備註前 200 字（`sanctions.ts:206`），解除時清空；**刪帳不清** | `lock_reason` 是 `internal_note` 的第二份副本 |
| `users`：`token_version`、`standing_version`、`updated_at`、`school_prompted_at` | UniAuth | `ua_token_version`、`ua_version`；`school_prompted_at` 鏡像在 UniBooks `users.school_prompted_at` | **是**：`tokenVersion`、`version`、`school.promptedAt` | `standing_version` 由觸發器自動加（0011），只在真正變動時 | 只升不降；產品以 MAX／版本閘門套用 |
| `users`：`last_login_at`、`activated_at`、`invite_expires_at`、`created_at` | UniAuth | 無 | 否 | 保留到帳號列消失；未確認註冊 14 天清（`cleanup`） | 產品自有 `last_login_at` 是各自的 |
| `user_identities`（Google／Apple／SSO 的 `subject`、`email`） | UniAuth | 無（UniBooks 本地 `users.google_id` 是 local 模式遺留；UniCou 有自己的 `user_identities` 表，見 2.2） | 否 | 刪帳全刪 | 合併時搬給倖存帳號 |
| `passkeys`（`public_key`、`counter`、`aaguid`…） | UniAuth | 無（UniBooks 本地 `passkeys`、UniCou `user_passkeys` 是舊憑證，遷移不匯入） | **否**。`listPasskeys` 只回 `id/name/deviceType/backedUp/時間`，不含 `public_key` | 刪帳全刪；員工的新增／刪除會 bump 版本 | RP ID 是 `cycleuni.com` |
| `one_time_tokens`（`token_hash`、`payload`） | UniAuth | 無 | 否（原始 token 只在信件連結） | 到期後 1 天由 cron 刪；刪帳全刪 | `payload` 內有 `school_email` 的校園信箱、`email_change` 的新信箱 |
| `user_consents`、`terms_versions`、`platform_settings('terms.*')` | UniAuth | UniBooks `ua_terms`＋`ua_state`、UniCou `ua_terms`＋`ua_state`（版本閘門套用） | **是**：本人是否持有該產品文件與 `cycleuni` 的目前版本，及目前版本與發佈時間；`consent.changed` 事件 | `user_consents`：刪帳時刪除（已修正，08 P2）；未確認註冊被清時也一併刪 | 條款版本歷史永久保留 |
| `platform_settings`（`username.cooldown_days`、`signup.paused`） | UniAuth | 無 | 否 | — | |
| `user_products`（`client_id`、`first/last_seen_at`） | UniAuth | 無 | 否（用來決定事件寄給誰） | 刪帳時刪除（已修正，08 P2；事件收件者在同一個 transaction 內、刪除前讀取）；未確認註冊清除時也刪 | 收件者清單在 batch 前讀出再傳給 `publishEvent` |
| `clients`（id、名稱、條款文件；其餘是部署設定） | UniAuth | 無 | 否 | — | 設定資料 |
| `auth_sessions`（含 `school_id`、`student_no`、`affiliation`、`ip_hash`、`user_agent`） | UniAuth | 產品另有各自的 refresh／session | 否；`school_id` 與 `affiliation` 隨授權碼進 `ctx`，**學號不再**（已修正，08 P1，見 §3） | 到期後 1 天刪（`cleanup`）；**刪帳時整列刪除**（已修正，08 P2） | `student_no` 欄位已不寫入也不讀取，恆為 NULL（0015 清舊值） |
| 短效：`auth_codes`（DO，60 秒）、`webauthn_challenges`（DO）、`sso_flows`（DO，10 分鐘）、rebind／merge 的 `link_tokens`（KV，10 分鐘） | UniAuth | 無 | 否 | 到期自動 | **01 §3 把 `sso_flows` 寫成 KV，程式是 DO**。`auth_requests`：`api/src` 找不到表或 KV 鍵，保存方式**未驗證** |
| `merge_requests` | UniAuth | 無 | 否（`account.merged` 事件帶兩個 id） | 完成後 30 天刪 | 01 §1 總表沒列此表與 `terms_versions`、`event_outbox` |
| `regions`、`cities`、`schools`、`school_domains` | UniAuth | UniBooks `schools`（自己的表，另有政策旗標；id ＝ `region-code` 推得）、UniCou `schools`（自有表，同步方式**未驗證**） | **是**（公開資料）：`getSchool`、`matchSchoolByEmail`、`school.changed` 事件 | 永久 | 主檔歸屬是 [08](08-account-boundary.md) 待決 B3 |
| `school_sso`（`client_secret_sealed`） | UniAuth | UniCou 有自己的 `school_sso`（local 模式） | **否** | 刪學校時連動 | 管理後台 API 是否回傳 sealed 值**未驗證** |
| `user_schools`（宣告的學校） | UniAuth | UniBooks `user_schools`（唯讀鏡像） | **是**：`school.declared`、快照 `school.declared` | 刪帳全刪 | UniBooks 鏡像只能被 UniAuth 的答案覆寫 |
| `school_verifications`：`method`、`verified_at`、`expires_at`、`is_active`… | UniAuth | UniBooks `region_verifications`（鏡像） | **是**（快照 `school.verifications`，不含信箱與學號） | 失效滿 90 天清敏感欄位；刪帳整列刪 | |
| `school_verifications.edu_email`、`student_number`；`student_id_requests.student_number`、`reject_reason` | UniAuth | UniBooks `region_verifications.edu_email/student_number` 也存一份（`syncSchoolMirror`）；UniBooks `drive_claims.student_number` | **只有本人操作路徑**：`getSchoolStatus`。快照、事件、批次 `getSchoolStatuses`、授權碼 `ctx` 都不帶。`reject_reason` 會隨 `school.student_id_decided`（rejected）事件出去 | 見 §4；90 天清除後發 `school.pii_cleared`（08 P3） | 見 §3、§5 |
| `student_id_requests.image_key` ＋ R2 `uniauth-student-ids` | UniAuth | 無（UniBooks 舊表／私有 R2 是遷移前資料） | **否**：R2 只在 `school-review.ts:187`（後台圖片端點）讀 | 決定或取消即刪圖；審核中最久 30 天；刪帳刪 | |
| `staff_roles` | UniAuth | UniBooks／UniCou `ua_staff`（JSON；每產品只存自己的角色） | **是**，只給該產品自己的角色與範圍（`dormant` 時為空） | 刪帳全刪（並發 `staff.changed`） | UniBooks 的 `users.role`、`staff_managed_regions` 在 uniauth 模式不讀 |
| `account_sanctions`：`kind`、`reason_code`、`public_note`、`appeal_url`、起訖 | UniAuth | `ua_restriction`、`ua_restricted_until`、`ua_status` | **是**：`restriction`（`security_lock` 的 `publicNote` 恆為 null） | 帳號存在：解除後 2 年刪（`purgeEndedSanctions`，`SANCTION_RETENTION`）；**未解除的永久 `ban` 不自動刪，改為站務至少每 2 年複審**（`reviewed_at`，0016；`BAN_REVIEW_INTERVAL`）；刪帳不刪列（有意保留，08 P2），但刪帳時 `internal_note`、`public_note` 清為 NULL，仍生效的處分被結束（`lifted_at`＝刪帳時間、`lift_reason='account_deleted'`），**刪帳後改為「刪帳與處分結束較晚者」之後 1 年**刪（`DELETED_ACCOUNT_SANCTION_RETENTION`；Claude 2026-12-12 決定，使用者可推翻） | |
| `account_sanctions.internal_note` | UniAuth | 無 | **否**（`standing.ts` 不 SELECT；測試守住）。`users.lock_reason` 只存原因代碼（已修，遷移 `0014` 清舊資料）| 同上；刪帳時清為 NULL | `GET /admin/users/:id/sanctions` 只對有 `users.ban`／`users.lock` 者回傳 |
| `audit_events` | UniAuth | 產品有各自的 `audit_events`（UniBooks／UniCou） | 否 | 365 天（`cleanup`）；`ip_hash` 每天換鹽；**刪帳不刪**（只有識別碼，08 P4） | `actor_id` 刪帳後仍指向匿名列 |
| `mail_sent` | UniAuth | 無 | 否 | 7 天 | |
| `event_outbox` | UniAuth | 無 | 內容是**完整事件（含快照）**，只送給對應產品的 Queue | 成功即刪；最久 7 天 | 重送用同一個 `eventId`，鏡像不會倒退 |

### 2.2 產品端資料（留在產品）

| 項目 | 來源 | 與 UniAuth 的關係 | 離開產品？ | 刪帳（收到 `account.deleted`） | 備註 |
| --- | --- | --- | --- | --- | --- |
| UniBooks：`listings`、`orders`、`order_items`、`reviews`、`conversations`＋訊息、`reports`、`chat_reports`、`subscriptions`、`course_wants`、`push_devices` | UniBooks | 以 UniAuth 的 `user.id` 為外鍵，無副本 | 否 | 有他人歷史（訂單、聊天、檢舉）→ 匿名化保留列、刊登改 `removed` 並清私人備註與照片；否則整列刪（`users.ts deleteAccount`） | 賣家是否被隱藏讀 `ua_*`（`restriction.ts`） |
| UniBooks：`show_avatar`、`notify_new_message_email`、`notify_push`、`email_language`、`site_language`、`site_region` | UniBooks | 純產品偏好，不進 UniAuth（[08](08-account-boundary.md) B.2） | 否 | 隨列匿名化或刪除 | UniAuth `users.locale` 只管帳號信件預設語言 |
| UniBooks：`is_active`（產品停用）；`is_banned`、`ban_reason` **在 migration 0016 刪除**（分支 `feat/remove-is-banned`，尚未套用） | UniBooks | 與平台處分並存；`is_active=0` 兼指「未啟用／管理員停用／自刪」；被本地停權者在 0016 之前由匯入轉成 UniAuth `ban` 處分（`ban_reason` 不複製） | 否 | — | 刪除前 `is_banned` 沒有寫入者（只在建列時寫 0） |
| UniBooks：`organizations`、`book_drives`、`drive_claims.student_number`、`organization_members.student_number`、`organization_admins`、`book_drive_staff` | UniBooks | 機構／書展角色不是站務角色，留產品。`drive_claims.student_number` 取自 `getSchoolStatus` | 否 | `deleteAccount` **未碰** `drive_claims`、`organization_members`（FK 行為**未驗證**） | 學號副本，見 §5 |
| UniBooks：local 模式遺留 `password_hash`、`google_id`、`passkeys`、`passkey_2fa`、`refresh_tokens`、`one_time_tokens`、`role`、`staff_managed_regions`、`student_id_verifications`＋`R2_PRIVATE` | UniBooks | uniauth 模式不讀（見 [08](08-account-boundary.md) B.5：回滾窗口後清除） | 否 | 刪帳時清 | 遷移列仍帶舊 hash／id |
| UniBooks：`ua_version`、`ua_checked_at`、`ua_status`、`ua_restricted_until`、`ua_restriction`、`ua_staff`、`ua_terms`、`ua_token_version`（`users`）＋`ua_state` | UniAuth（鏡像） | 只由 `services/accounts/standing.ts` 寫；版本閘門 | 否 | 隨列 | `ua_state` 只存目前條款版本 |
| UniBooks：`region_verifications`、`user_schools`、`school_prompted_at`（鏡像）；`schools` 政策旗標、`school_requests` | UniAuth／UniBooks | 鏡像表因 SQL 不能呼叫 RPC 而保留；政策旗標（`requires_verification` 等）是 UniBooks 的 | 否 | 刪帳刪鏡像列 | |
| UniCou：課程、`course_members`（含 `student_no`）、點名、活動、作業、群組、公告、互評、`friendships`、`personal_timetable_entries`、`device_tokens`（推播）、`export_jobs`、`files`、`grade_schemes`、`learning_alerts` | UniCou | 以 `user.id` 為外鍵 | 否 | 個資刪除（identity、好友、個人課表、裝置、連結、session）；課程紀錄保留並顯示「已刪除的使用者」；**擁有課程者**刪不掉 → 只設 `is_active=false` 並登出，**email、姓名仍留在列上**直到處理課程（`uniauthEvents.ts`） | **沒有 favourites 表**；UniCou 是課程／點名／作業系統 |
| UniCou：`default_student_no`、`course_members.student_no`、`notify_prefs_json`、`timetable_visibility`、`friend_requests_open` | UniCou | 學號是**使用者或教師在 UniCou 自行輸入／匯入**，不是 UniAuth 的學號；UniCou **不讀** `ctx.schoolClaims`（程式內無使用） | 否 | 刪帳時 `default_student_no` 與所有 `course_members.student_no`（含已移除的列）一併清空；被移除成員 30 天後、課程刪除 30 天後、課程封存 365 天後清空學號（UniCou `POLICY`，每小時清理；UniCou `d7bd04bd`、`658ae793`）。例外：仍擁有課程的人收到 `account.deleted` 只會被停用，學號留到帳號真正刪除為止 | 自填學號為 `claimed`、老師可確認或改派（UniCou docs/05 §15.1） |
| UniCou：`is_active`、`is_banned`（產品停權，`services/admin/users.ts:139` 有寫入者） | UniCou | 與平台處分並存 | 否 | — | 與 UniBooks 不同：這邊有人在寫 |
| UniCou：`role`、`admin_scope`、`school_id`（本地站務角色） | UniCou | UniAuth 有 `unicou_*` 角色與 `ua_staff`；本地欄位是否仍被讀**未驗證** | 否 | — | |
| UniCou：`ua_*` 欄位＋`ua_state`（0003） | UniAuth（鏡像） | `services/accounts/standing.ts` 唯一寫入者 | 否 | 隨列 | `ua_token_version` 與本地 `token_version`（UniCou 自己的 session 計數）不同 |
| UniCou：local 模式遺留 `password_hash`、`user_identities`、`user_passkeys`、`user_consents`、`schools`、`school_sso`、`sso_flows`、`refresh_tokens` | UniCou | uniauth 模式的 `mirrorUser` 建列 `passwordHash: null` | 否 | `user_identities`、`refresh_tokens` 刪帳時清 | |

## 3. 絕不離開 UniAuth 的清單

「離開」要分通道：**快照／事件／outbox／批次 RPC**（產品會存起來、經 Queue 傳）與**本人操作的 RPC**（`getSchoolStatus`）與**授權碼 `ctx`**。

| 資料 | 通道 | 實際狀態 | 強制位置 | 守門測試 |
| --- | --- | --- | --- | --- |
| `password_hash` | 所有 | 不離開，只有 `hasPassword` | `standing.ts`（只 SELECT `password_hash IS NOT NULL`）；`admin.ts getUserDetail` 濾掉 | **薄弱**：只有 `signin.test.ts:21`（登入結果不含字串 `password_hash`）。快照、事件沒有對應斷言——**缺口** |
| passkey `public_key`／憑證 | 所有 | 不離開 | `passkeys.ts listPasskeys` 回傳欄位白名單；後台 `SELECT` 白名單 | **無測試**——缺口 |
| `school_sso.client_secret_sealed`、`SECRET_KEY` 等 | 所有 | 不離開 | 密封（`seal.test.ts` 測密封本身） | 沒有「輸出不含」的測試；後台輸出**未驗證** |
| `internal_note` | 快照、事件、outbox、audit detail、登入拒絕 | 不離開 | `standing.ts` 的 SELECT 清單；稽核只記 `kind/reasonCode/expiresAt` | `sanctions.test.ts:314`（`privacy`）。**但該測試用 regex 先刪掉 `"lock_reason":"…"` 才斷言**，見 §5 |
| `users.lock_reason` | 快照、事件、RPC | 不離開；員工後台顯示（僅原因代碼，不含備註） | 同上 | `sanctions.test.ts` 對 `GET /admin/users/:id` 原始回應字串斷言不含備註（三種員工角色）；`me.test.ts` 斷言刪帳後為 NULL |
| `edu_email`、`student_number` | 快照、事件、outbox、批次 `getSchoolStatuses` | 不離開 | `standing.ts`（SELECT 不含）；`getSchoolStatuses` 只取 `method/expires_at` | `standing.test.ts:155`、`events-standing.test.ts:216`（含 outbox） |
| 同上 | 本人操作：`getSchoolStatus` | **會離開**（回給呼叫的那個產品，僅該人本人） | `rpc/index.ts getSchoolStatus` | `standing.test.ts:158` 斷言本人視圖含有 |
| `student_no`（校園 SSO 取得） | 授權碼 `exchangeCode` 的 `ctx.schoolClaims`；`auth_sessions.student_no` | **（已修正）不離開、不保存**：`schoolClaims` 只剩 `affiliation`；SSO 登入不再把學號寫進 `auth_sessions`（0015 清舊值）。兩產品都不讀 `schoolClaims`（UniCou 的 `applySchoolProfile` 是它本地 SSO） | `authorize.ts`、`sessions.ts`、`sso.ts profileOf` | `sso.test.ts` 斷言原始 exchange 結果不含學號、`auth_sessions.student_no` 為 NULL（移除修正後會失敗） |
| `affiliation`（校園 SSO 取得，`student`／`staff` 等） | 授權碼 `ctx.schoolClaims.affiliation` | **會離開**：兩產品都不讀；UniCou 的 05 U-2 計畫使用。粗略的身分別，保留（08 P1，使用者可推翻） | `authorize.ts` | `sso.test.ts` |
| 學生證照片 | 所有 | 不離開（RPC 只有上傳、無讀取） | 只有 `school-review.ts:187` 的後台端點讀 R2 | `school-review` 相關測試覆蓋權限範圍；「RPC 不能讀圖」**無專門測試** |
| 其他產品的角色、`is_platform_admin` | 快照、事件 | 不離開 | `standing.ts standingFor` 只留 `roleDef(r.role).product === product` | `standing.test.ts:83`、`events-standing.test.ts:219` |
| `reject_reason` | 事件 | **會離開**：`school.student_id_decided`（rejected）帶員工自由文字 | `school-review.ts:332` | 無（被 `events-standing.test.ts:217` 的 regex 排除不涵蓋） |
| `ip_hash`、`user_agent`（session／audit） | 所有 | 不離開 | 無對外輸出 | 無測試 |

`standing.ts` 檔頭引用 `test/standing-privacy.test.ts`，**該檔不存在**；實際的守門在 `standing.test.ts`、`events-standing.test.ts`、`sanctions.test.ts`。

## 4. 刪除與保留矩陣（程式實際行為）

| 項目 | 刪帳（UniAuth `deleteAccount`） | 其他清除 | 與 [13](13-privacy-text-gaps.md)／About 隱私頁的差異 |
| --- | --- | --- | --- |
| `users` 列 | 軟刪除：`email` 改占位、名稱 `Deleted user`、`password_hash`／`username`／頭像／名姓 NULL、`is_active=0`、`lock_reason=NULL`、`token_version+1` | 從未確認的註冊 14 天後、過期邀請到期後整列刪（`cleanup`） | `locale`、`last_login_at`（從未登入者補成刪帳時間）、`created_at` 仍在；`cleanup` 不處理 `deleted_at IS NOT NULL` 的列 |
| `user_identities`、`passkeys`、`one_time_tokens` | 全刪 | 到期 token：到期後 1 天 | 一致 |
| `staff_roles` | 全刪＋`staff.changed` | — | 一致 |
| 學校資料（`user_schools`、`school_verifications`、`student_id_requests`）＋R2 圖 | 全刪；圖先讀 key、列刪後刪物件，失敗由孤兒掃描補 | 失效驗證滿 90 天清信箱／學號／撤銷原因；已拒絕／已取消申請 365 天整列刪；審核中 30 天自動取消；孤兒圖每日掃 | 一致 |
| `auth_sessions` | **整列刪除**（已修正，08 P2） | 正常到期 ＋1 天後刪（最長 31 天） | 一致：學號不再寫入 `auth_sessions`（08 P1），刪帳也不留 IP 雜湊、user agent、學校 |
| `user_consents`、`user_products` | **刪除**（已修正，08 P2） | 未確認註冊清除時也刪 | 一致；`users` 列只剩 `locale`、`created_at`、`last_login_at`、`activated_at`（不識別個人，後兩者是 `cleanup` 的判斷依據） |
| `account_sanctions` | **不刪列**（有意，08 P2）；說明文字清為 NULL，生效中的處分以 `account_deleted` 結束 | 帳號存在：解除後 2 年；**刪帳後：刪帳與處分結束較晚者之後 1 年**（`DELETED_ACCOUNT_SANCTION_RETENTION`）；**永久 `ban`（`lifted_at IS NULL`）不自動刪，站務至少每 2 年複審（`reviewed_at`）**；未確認註冊清除時一併刪 | 與 13 §0.2 一致；About 隱私頁**沒有處分的段落** |
| `audit_events` | 不刪（有意，08 P4），新增 `account.deleted` | 365 天（既有每日 cron，未新增排程） | About §七「稽核…不再顯示可辨識你的資料」**不實**：`actor_id` 仍是同一 id，只是對應列已匿名 |
| `event_outbox`、`mail_sent`、`merge_requests` | — | 7 天、7 天、完成後 30 天 | 一致 |
| `banned_email_hashes`（重註冊防護） | **不存在** | — | 08 §D.4 寫了，程式沒有（三個 repo 皆無）；13 §0.1 已標明，文案不得提 |
| UniBooks 產品資料 | 收到 `account.deleted` → 同自刪：有他人歷史則匿名化，否則整列刪；訂單、聊天、刊登照片、推播裝置、鏡像表、passkey 處理如 §2.2 | — | `drive_claims.student_number` 與 `organization_members.student_number` 未見處理（未驗證） |
| UniCou 產品資料 | 同自刪：個資、好友、課表、裝置刪；課程紀錄匿名保留；**擁有課程者只停用並登出** | — | 該情況下 email／姓名保留在列上，隱私文字未涵蓋 |
| UniBooks `region_verifications.edu_email/student_number` 鏡像 | 隨帳號刪 | 90 天清除後 UniAuth 發 `school.pii_cleared`（無個資，每人一則，`sendBatch`；08 P3），**（已修正，UniAuth 端）**。**UniBooks 消費者已寫（UniBooks `d7b6c8a`，分支 `feat/uniauth-integration`）**：收到事件把已失效或過期的列的 `edu_email`／`student_number` 設 NULL（有效的列保留）；部署前送出的事件會被忽略，部署後要跑一次補清 SQL（UniBooks `docs/uniauth-school-data.md`） | 隱私文字可說 90 天清除會通知 UniBooks 清除副本，但有效中的列與部署前的資料要靠補清 SQL |

附：`cycleuni.com/.well-known` 的路徑歸屬（UniAuth 只擁有三條，其餘屬於官方網站或其他擁有者）見 [04](04-deployment.md) §10。

## 5. 已知邊界缺口（只列有驗證的）

1. **（已由分支 `feat/remove-is-banned` 處理，未合併）UniBooks 原本讀 `is_banned` 39 處**（`middleware/auth.ts`、`jobs/index.ts`、`queues/*`、`routes/accounts.ts`、`messaging/people.ts` 等），而該欄位**沒有任何寫入者**（只有建列寫 0，`accountDisabled()` 等仍檢查它）。平台處分走 `ua_*`，兩條並存；是否刪欄位是 [08](08-account-boundary.md) 待決 B5。UniCou 的 `is_banned` 有寫入者（`admin/users.ts:139`），程式內共 28 處引用（含寫入）。
2. **（已修正）`users.lock_reason` 洩漏內部備註**：修正後 `createSanction` 只寫 `reason_code`，遷移 `0014` 把舊列改為生效中處分的原因代碼（無則 NULL），`deleteAccount` 清為 NULL；以下為修正前的描述。每次建立處分都把 `internal_note`（沒有就用 `reason_code`）前 200 字寫進 `users.lock_reason`（`sanctions.ts:206`），`GET /admin/users/:id`（只需 `users.read`）原樣回傳，後台 `admin/src/scripts/users.ts:112` 顯示；`sanctions.test.ts` 的隱私測試先用 regex 刪掉這欄才斷言。→ 13 §0.3「只有 `users.ban`／`users.lock` 看得到」**不成立**（唯讀稽核員可看到前 200 字）。刪帳與永久停權也不會清它。
3. **（已修正：授權碼旁路停送；`getSchoolStatus` 副本由 `school.pii_cleared` 與 UniBooks 消費者處理）學號走兩條旁路到產品**（修正前的描述）：`getSchoolStatus`（本人操作；UniBooks 還存進 `region_verifications` 與 `drive_claims`）與授權碼 `ctx.schoolClaims.studentNo`（兩產品都不用）。後者已停止傳送，並且不再存進 `auth_sessions`（08 P1）；前者的副本以 `school.pii_cleared`（08 P3）通知 UniBooks 清除，UniBooks 消費者已實作（`d7b6c8a`）。UniBooks `drive_claims.student_number` 改為活動結束 30 天後清除（同一個提交），不由事件清除。

> 編號對照：本節第 2 點（`lock_reason`）0014 已修；第 3 點如上；第 4 點（UniCou locale）**未修**。刪帳保留（§4 的 `auth_sessions`、`user_consents`、`user_products`）不屬於 §5 編號，由 08 P2 處理。
4. **UniCou locale**：`mirrorRow` 每次登入把 UniAuth 的 `locale` 覆寫進本地列，`zh-HK` 折成 `zh-TW`；UniCou `PATCH` profile 仍可改本地 `locale`（`profile.ts:48`），下次登入就被蓋回，也不寫回 UniAuth。UniCou 的 `locale` CHECK 只有 `zh-TW`／`en`。
5. **UniBooks 鏡像只部分更新**：`mirrorRow` 只覆寫 `email`、`name`；`avatar_url`、`first_name`、`last_name` 建列後不再更新（[08](08-account-boundary.md) B.2 已列）。
6. **`banned_email_hashes` 沒做**（`SANCTION_HASH_KEY` 同）；08 §D.4 與其隱私文案草稿仍把它當作已決定。
7. **UniCou 擁有課程者刪帳**：PII 留在被停用的列（§4）。
8. **UniBooks 刪帳不處理 `drive_claims`、`organization_members` 的學號**（§2.2；FK 與清除行為未驗證）。
9. **事件帶 `rejectReason` 自由文字**，且存在 outbox 最久 7 天；未列入任何保留說明。
10. 守門測試缺口見 §3（密碼 hash、passkey 公鑰、`lock_reason`、`ip_hash`）。

### 文件與程式的不一致（本次查到）

- 01 §3、§6：`sso_flows` 寫 KV，程式是 DO（`sso.ts:203`）；`auth_requests` 無對應實作。01 §1 總表沒有 `merge_requests`、`terms_versions`、`event_outbox`，也沒有 `users.standing_version`（0011）。
- `standing.ts` 檔頭引用不存在的 `test/standing-privacy.test.ts`。
- 13 §0.3（internalNote 可見範圍）曾受 `lock_reason` 影響，已由 `0014` 與寫入端修正（見 §5.2）。
- About 隱私頁 §七：學號「立即刪除」現在與程式一致（`auth_sessions` 不再留學號）；稽核「不再顯示可辨識你的資料」**仍不實**（`actor_id` 保留，08 P4），須改寫；§二 沒有處分的段落（13 已列）。
- 08 §B.3 UniCou 表中「不呼叫 `checkSession`」等描述來自 standing 實作前，現況以 `uniauthStanding`／`standing.ts` 為準，08 B 節整體偏舊。
- 需求描述中的「UniCou favourites／reviews」：UniCou schema 沒有 favourites 表，只有 `peer_reviews`（互評）。
