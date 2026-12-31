# 上線與切換手冊（可勾選）

本文是**執行順序**，不重述設計。每個指令與名稱都來自 [04](04-deployment.md)、[03](03-unibooks-migration.md)、[08](08-account-boundary.md)、[11](11-standing-sync.md)、`api/wrangler.jsonc`、`scripts/`，以及 UniBooks `docs/uniauth-staff.md`、UniCou `docs/06-standing-mirror.md` §13。**所有密鑰值一律用 `<…>` 佔位，不要寫進本文、不要貼進聊天或 commit。** 標 **（未驗證）** 的是文件與程式裡找不到根據、需要你當場確認的事。

記法：`UA_STANDING` 有兩處，不要混淆。**UniAuth 的**（`api/wrangler.jsonc` 的 `vars`，目前 `mirror`）決定事件是否帶 standing 快照；**產品的**（UniBooks `server/wrangler.jsonc`、UniCou `api/wrangler.jsonc`，目前 `legacy`）決定請求路徑用舊 RPC 還是本地鏡像。回滾旗標兩處各自有效。

## 0. 前置條件與負責人

- [ ] 指定一位**切換指揮**（唯一能喊停的人），一位 **Cloudflare 帳號管理員**，一位 **UniBooks 負責人**，一位 **UniCou 負責人**。寫在切換紀錄第一行。
- [ ] Cloudflare：執行者能對 `cycleuni.com` zone 與同帳號部署 Worker、建立 Hyperdrive／KV／R2／Queues、`wrangler secret put`。驗證：`wrangler whoami` 顯示正確帳號；`wrangler hyperdrive list` 看得到（或能建立）`uniauth`；Neon 專案已建立（04 §2.1）。
- [ ] 管理員**已註冊 passkey**或綁定 Google／Apple（production 沒有這些的 session 進不了 `/account/admin`，04 §5.2）。第一位平台管理員用 04 §5.2 的 SQL 設定。產品設定不在後台改，見 04 §5.1。
- [ ] Mailjet：帳號與 API key 已有；`services@cycleuni.com` 已在 Mailjet 驗證為寄件者；`cycleuni.com` 的 SPF／DKIM／DMARC DNS 已由網域管理者設好（04 §3）。
- [ ] Cloudflare Turnstile：**一個共用 widget**，hostname 含 `cycleuni.com`、`unibooks.app`、`unicou.app`（04 §5.3）；site key 與 secret 備好。
- [ ] Google Cloud client ID（Web：UniAuth 託管頁、UniBooks、UniCou；UniCou iOS／Android）與 Apple Services ID／bundle ID 備好，且「已授權的 JavaScript 來源」含 `cycleuni.com`（04 §4）。
- [ ] 法務（見 §7）：上線前至少收到對制裁保留 2 年的書面意見，否則該功能的隱私文字不得發布。
- [ ] 三個 repo（UniAuth、UniBooks、UniCou）都在**乾淨的、已通過各自 `npm run check`／測試**的 commit 上；UniBooks、UniCou 依專案規則，上線用分支，不在 main 直接改。記下三個 commit hash。
- [ ] 選定切換時段：避開學期初高峰；確認 UniBooks 可進維護模式（§4、§5 步驟 0 需要）。

## 1. 備份與回滾總則

> **前提（使用者 2026-12-12 說明）：產品尚未上線，資料庫沒有真人資料。** 在庫裡出現真人資料（§5 步驟 3 匯入真實使用者）**之前**，下面的匯出＋書籤與 Neon 副本 branch 演練**不是上線阻擋項**，可略過，直接 migrate。**從匯入真人那一刻起**，它們就是必做。**不變的是切換順序**（已被封禁的人先轉成 ban、再套產品 0016、最後切旗標；§4、§5 步驟 3–5）。

**庫裡有真人資料之後，每次對 Neon production 套 migration 之前**都做這兩件事（§5 會逐步引用）：

- [ ] 匯出：`pg_dump "$DATABASE_URL" --no-owner -Fc -f backup-<UTC 時間>.dump`（`DATABASE_URL` 為 Neon 直連字串）。預期：檔案產生且大小合理；`pg_restore -l backup-*.dump | grep -c 'TABLE DATA'` 不為 0。備份含個資，存在受控位置，不進 git。**（未驗證：沒有對 Neon 實跑過。唯讀，沒有風險。）**
- [ ] 還原點：在 Neon 主控台從 production 建一個 branch（名稱含 UTC 時間），**抄進切換紀錄**。還原是把 production 重設到那個 branch／時間點（Neon 的 restore），**之後的所有寫入（含新註冊、密碼變更）都會消失**；只在資料毀損時用，指揮官核可。**（未驗證）**

各步驟的回滾方式：

| 動作 | 回滾 | 不可逆之處 |
| --- | --- | --- |
| 產品 `UA_STANDING=mirror` | 改回 `legacy` 並重新部署（欄位只加不刪，舊程式保留，11 §11） | 無 |
| UniAuth `UA_STANDING=mirror` | 改成 `legacy`（舊形狀事件、不送新事件型別，04 §5.2）。產品端不需動 | 已送出的快照事件收回不了（消費端以版本去重，無害） |
| 產品 `AUTH_BACKEND=uniauth` | 改回 `local`。本地 `users.role`、`staff_managed_regions` 原樣保留（UniBooks uniauth-staff 〈Cutover order〉5） | 切換後在 UniAuth 改的角色、新註冊、改的密碼**不會回到本地**，要手動補 |
| 任何 migration（目前 `0001_init.sql`、`0002_seed_geo.sql`、`0003_outbox_claim.sql`…） | **沒有反向 migration**；migration 只加不改（expand／contract，04 §2.1）。還原靠 Neon branch／時間點還原（上面的還原點）。觸發器異常：新增一支 `DROP TRIGGER trg_standing_…` 的 migration（11 個名稱見 `0001_init.sql`），並改用 11 §3.1 的 `bumpStanding` 後備（需要程式改動，不是旗標） | 0012 把 `is_active=0` 的帳號回填成 `security_lock`（見 §4 步驟 3，**必須先修資料再套**）；0013 刪了 `ix_audit_action` |
| UniBooks 使用者匯入 | 刪除這批 id 的 `user_products`、`user_identities`、`users` 列重跑（03 〈步驟〉回復） | 匯入後新增的帳號要排除再刪 |
| 學校驗證匯入 | 刪 `school_verifications`（`id LIKE 'ub-rv-%'`）、清單內的 `student_id_requests`、`user_schools` 與 R2 搬入物件（03） | — |
| 員工角色匯入 | `DELETE FROM staff_roles WHERE granted_by='migration'`（id 為 `mig-<role>-<scope>-<userId>`；執行前先 `SELECT` 確認筆數） | 觸發器會 bump `standing_version`，無害 |
| 一次性 passkey SQL（04 §5.2） | 無。它升了 `token_version`，那些員工的產品 session 會被撤銷，要重新登入 | **不可逆**，但影響只是重新登入 |
| 寄出的信、被刪的學生證照片、使用者已同意的條款 | 無 | **不可逆** |
| `RP_ID` | **上線後不能改**（改了所有 passkey 失效） | — |

- [ ] 指揮官確認：以上「不可逆」項目都已知悉。

## 2. 預發佈部署（直接用 production 資源，尚未公開）

> **沒有 staging 環境**（使用者決定）。產品公開之前，部署與驗證都在 production 的網址與資源上用測試帳號做；方案、什麼可以做、什麼仍要保護、測試帳號命名與清理，寫在 [04](04-deployment.md) §9。這一節的資源都是**真的**（將來公開後繼續用的那一份），所以庫裡有真人資料之後，每一次對 Neon production 套 migration 前都先做 §1 的匯出＋還原點（沒有真人資料之前可略過）。標 **（未驗證）** 的遠端指令沒有實跑過，只有三個專案的 `wrangler deploy --dry-run` 實測通過（2026-12-12）。三個專案的 `wrangler.jsonc` 都沒有 `env` 區塊。**前提（使用者 2026-12-12 決定，§7 M5）：真人要保護。** UniBooks 有真人使用者，所以預發佈**不**把產品的 `AUTH_BACKEND` 改成 `uniauth`（它是全域旗標，改了就是所有人切換；04 §9.2a）。產品對真人維持 `AUTH_BACKEND=local`、`UA_STANDING=legacy`，直到真實資料匯入 UniAuth 並對帳通過才切換。預發佈驗證只在 UniAuth 本身與本機雙 Worker 做。

- [ ] 子模組：`git submodule update --init`（`vendor/cycleuni-logo`；沒有它 `sync:brand` 會失敗）。預期：`git submodule status` 的 hash 前面沒有 `-`。
- [ ] 依賴：`cd web && npm ci`；`cd ../admin && npm ci`；`cd ../api && npm ci`。
- [ ] 檢查 `api/wrangler.jsonc` 頂層 `vars`：`ENVIRONMENT=production`、`SITE_ORIGIN=https://cycleuni.com`、`RP_ID=cycleuni.com`（**公開後不能改**）、`TURNSTILE_SITE_KEY`＝**真的 widget** 的 site key（不是 Cloudflare 的測試金鑰）、`GOOGLE_CLIENT_IDS`／`APPLE_*`（04 §4）、`MAILJET_SANDBOX` **不設**（信是真的寄出，預發佈期間也是）、`MAIL_SUPPORT` 依 §7 的決定。UniBooks `server/wrangler.jsonc`、UniCou `api/wrangler.jsonc` 同理。
- [ ] 建置：在 repo 根 `npm run build:production`。預期：成功，`verify:assets` 通過。守門驗證（一次）：把 `TURNSTILE_SITE_KEY` 暫時改成 `TODO_x` 再建，預期失敗，驗完改回。
- [ ] 建 R2（**未驗證**）：`wrangler r2 bucket create uniauth-student-ids`。預期：成功。**私有檢查**：Dashboard → R2 → 該 bucket → Settings：沒有 Custom Domain、**Public Development URL（r2.dev）為 Disabled**。
- [ ] 建 Queues（**未驗證**；**DLQ 必須先建**，否則綁了 `dead_letter_queue` 的 Worker 部署會失敗；主佇列可等首次部署自動建）：`wrangler queues create` 各一次：`uniauth-mail-dlq`、`uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq`，以及 UniCou 自己的 `unicou-push-dlq`、`unicou-export-dlq`。`wrangler queues list` 應看到它們。
- [ ] 確認三個 DLQ 的 consumer 綁定：UniBooks `server/wrangler.jsonc` 的 `uniauth-events-unibooks` consumer 有 `"max_retries": 5` 與 `"dead_letter_queue": "uniauth-events-unibooks-dlq"`，UniCou `api/wrangler.jsonc` 的 `uniauth-events-unicou` 有 `uniauth-events-unicou-dlq`，UniAuth 的 mail consumer 有 `uniauth-mail-dlq`；部署後在 Dashboard → Queues → 各佇列的 Consumers 看到 Dead letter queue 欄位。
- [ ] KV 與 Durable Object 隨首次 `wrangler deploy` 依名稱建立（`UNIAUTH_KV`；`CodeStore` migration tag `v1`）。部署後 `wrangler kv namespace list` 看得到。
- [ ] 部署前 dry run（**已實測通過**，2026-12-12）：`cd api && wrangler deploy --dry-run`。預期：列出 production 的 bindings（Hyperdrive `UNIAUTH_DB`、KV、R2 `uniauth-student-ids`、DO、3 個 queue producer、6 個 ratelimit）與 vars（`ENVIRONMENT="production"`、`RP_ID="cycleuni.com"`），2 條 `cycleuni.com` route，無錯誤，沒有 `MAILJET_SANDBOX`。UniBooks（`server/`）、UniCou（`api/`）同樣 `--dry-run`（UniCou 的 assets 目錄 `build/site` 沒建置時顯示 0 個檔案，不影響 dry run）。
- [ ] 密鑰（**未驗證**；逐個貼入，**不要用指令列參數帶值**）：`wrangler secret put SECRET_KEY`（≥32 字元隨機字串；`openssl rand -base64 48` 可產生，輸出不要留在終端紀錄）、`TURNSTILE_SECRET`（真 widget 的 secret）、`MAILJET_API_KEY`、`MAILJET_SECRET_KEY`。預期：`wrangler secret list` 列出這四個名稱。
- [ ] 部署（**未驗證**）：先照 [04](04-deployment.md) §2.1 建好 Neon 資料庫與 Hyperdrive（`--caching-disabled true`，id 填進 `wrangler.jsonc`），再 `cd api && DATABASE_URL='<Neon 直連字串>' npm run deploy`（先 migrate 再 deploy）。首次沒有舊資料所以沒有東西可備份；**之後每次有新 migration 前先做 §1**。預期：`schema_migrations` 列出 0001、0002。再部署兩個產品（UniAuth 要先存在；各產品的部署指令見各自文件）。
- [ ] `SECRET_KEY` 輪替演練（**破壞性演練，只在 §8 公開關卡之前**；一次即可）：照 04 §8 在 production 走完，確認 §8 步驟 5 的 `COUNT(*)` 為 0（沒有 SSO 設定就沒資料可驗，標註「空跑」）。演練完刪掉 `SECRET_KEY_PREVIOUS`，把結果寫進紀錄。
- [ ] 第一位平台管理員與測試帳號：照 04 §5.2 設定你**自己的真實帳號**為平台管理員（不登記進測試清單，公開前不清）；測試帳號**只靠 id 清單辨認**（M6，使用者 2026-12-12 決定，沒有信箱網域或樣式標記，04 §9.3）：每建一個（含社群登入的）就**立刻**把 `users.id` 寫進切換紀錄的「測試資料清單」。
- [ ] 登記產品（04 §5.1）：`api/wrangler.jsonc` 的 `CLIENT_REDIRECT_URIS`、`CLIENT_GOOGLE_AUDIENCES`、`CLIENT_APPLE_AUDIENCES` 有 `unibooks` 與 `unicou`（`CLIENT_GOOGLE_AUDIENCES` 不含 `unicou`，04 §4），`CLIENTS_OFF` 空白。測試用的額外項目 §8 要移除。

## 3. 預發佈驗證（production，測試帳號）

> 全部用 04 §9.3 的測試帳號，信箱只用你自己控制的。**驗證範圍只在 UniAuth 本身（託管頁、後台、郵件、passkey）；涉及產品旗標的項目（§3.2 的「產品」冒煙、事件端到端）不在預發佈做**，改在本機雙 Worker（04 §6）做接線驗證，production 的產品冒煙放在 §5 步驟 5 的切換窗口（有回滾）。標 **破壞性** 的項目只能在 §8 公開關卡之前做，做完**當場恢復**並記進紀錄。這些驗證原本要在另一個環境做，現在直接在 production 做，所以 **RP_ID=cycleuni.com、真的 Turnstile widget、真的 Google／Apple、真的郵件**都在驗證範圍內（04 §9.5）。

### 3.1 資料庫與觸發器

- [ ] 在 **Neon 副本 branch** 上演練 migration：從 production 開一個 branch（[04](04-deployment.md) §9.2），`DATABASE_URL='<branch 的直連字串>' npm run migrate` **（未驗證）**。第一次部署（production 還沒有庫）則直接在 production 套用（空庫，§2 的部署）。預期：全部成功、無錯誤。
- [ ] 觸發器數量：`psql "$DATABASE_URL" -c "SELECT COUNT(*) AS n FROM pg_trigger WHERE tgname LIKE 'trg_standing%'"`。預期 **n = 11**（Postgres 版把同一張表的 INSERT／DELETE 併成一個觸發器）。（本機 Postgres 測試驗證過，Neon 上沒有驗證過，所以這項是**阻擋項**。）
- [ ] 寫入測試：挑一位測試使用者，`SELECT id, standing_version FROM users WHERE id='<測試 id>'` 記下 v；在管理後台對他做一次 `school_prompted_at` 或授予一個角色（例如 `POST /admin/staff`）；再查一次。預期：`standing_version` 增加（> v）。再對同一欄位做 no-op 更新，預期**不增加**。任一不符＝觸發器在遠端行為異常 → **停止**，走 §1 的 DROP TRIGGER 路線。

### 3.2 RPC 與事件

- [ ] 部署 production 版的 UniBooks、UniCou，但**旗標維持 `AUTH_BACKEND=local`、`UA_STANDING=legacy`**（service binding 指向 `uniauth`，只是接上、不啟用；真人照舊用產品自己的登入）。**不要**在這裡把旗標改成 `uniauth`：它是全域的，會讓所有真人改走 UniAuth（04 §9.2a）。以下「從產品走…」的各項，在 production 要等 §5 步驟 5 的切換窗口才做；現在改在**本機雙 Worker**（04 §6，`--var AUTH_BACKEND:uniauth`，本機 Postgres，`MAILJET_*` 清空）與各產品自己的自動化測試做。
- [ ] Service-binding RPC 冒煙：從產品走註冊、密碼登入、Google 登入（真 token）、忘記密碼、改密碼；`/account/api` 的 `audit_events` 出現 `auth.login`。預期：全部成功、產品拿到 `standing`。
- [ ] **5 MiB 學生證圖片**：用產品的學生證上傳（`submitStudentIdVerification`）送一張**剛好 ≤ 5 MiB**的 JPEG（例如 5,242,000 位元組）。預期：成功，`status:'pending'`，R2 有物件。再送 5 MiB + 1 位元組，預期 `school.errImageTooLarge`。再送副檔名與內容不符的檔案，預期 `school.errImageType`。**這一步要經過真的 service binding**（本機測試只驗了邏輯；跨 Worker 傳輸大 `Uint8Array` 的實際行為 **未驗證**）。
- [ ] 審核端點讀圖：後台 `/admin/student-id-requests/{id}/image` 回得到圖；審核決定後 R2 物件消失、`SELECT COUNT(*) FROM student_id_requests WHERE image_key IS NOT NULL AND status != 'pending'` 為 0。
- [ ] 事件端到端：對一位已在兩產品登入過的測試帳號，在 UniAuth 後台 (a) 授予／撤銷 `unibooks_admin` → UniBooks 收到 `staff.changed`（consumer log），鏡像的 `ua_staff` 更新；(b) 建立 `suspension` 制裁 → 產品鏡像 `ua_status='locked'`，產品請求回 403 `auth.errAccountDisabled` 且帶 `restriction`；(c) 解除 → 恢復。每一步都在秒級內反映（11 §2）。
- [ ] **隱私修正檢查（docs/14、08 P1–P3）**：(a) 先部署新程式再套 migration `0015`（`npm run deploy` 是先 migrate 後 deploy，所以套完後再跑一次 `UPDATE auth_sessions SET student_no = NULL WHERE student_no IS NOT NULL`，或等 31 天自然過期）；`SELECT COUNT(*) FROM auth_sessions WHERE student_no IS NOT NULL` 預期 0。(b) 用測試帳號刪帳：`SELECT COUNT(*) FROM auth_sessions／user_consents／user_products WHERE user_id = '<id>'` 預期各 0，`account_sanctions` 與 `audit_events` 仍在，兩個產品都收到 `account.deleted`。(c) **UniBooks 消費者（已實作，UniBooks `d7b6c8a`）**：先部署 UniBooks 消費者再讓 UniAuth 發事件；部署前送出的事件會被忽略，部署後照 UniBooks `docs/uniauth-school-data.md` 跑一次補清 SQL；`drive_claims.student_number` 在活動結束 30 天後由清理工作清除。
- [ ] 去重與重送：對同一事件重送兩次（或 `wrangler queues` 重新投遞），產品鏡像版本不倒退、不重複副作用。
- [ ] `event_outbox` 重送：暫時讓某 events queue 的 consumer 不存在或拒收（**破壞性，只在 §8 關卡之前**；做完恢復 consumer），觸發事件 → `SELECT COUNT(*) FROM event_outbox` 增加；恢復後依 `OutboxRetry` 的退避（第一次 1 分鐘後，之後 5、30、120、360 分鐘）降回 0。

### 3.3 Passkey 與 Related Origins

- [ ] `curl -s https://cycleuni.com/.well-known/webauthn`。預期：JSON `origins` 只含啟用中產品的 https 來源（≤ 5 個不同網域）、**不含** `cycleuni.com` 自己；CDN 最長快取 5 分鐘，改了 `CLIENT_ORIGINS` 並部署後要等。
- [ ] 在 **Safari 18+**（macOS／iOS）、**Chrome 128+**、**實體安全金鑰**（YubiKey 之類，跨平台）各做：在產品網站（非 `cycleuni.com` origin）用 passkey 登入一位 `passkey_required` 帳號。預期：成功；`PublicKeyCredential.getClientCapabilities()` 的 `relatedOrigins` 為 true。
- [ ] **Firefox**（不支援 ROR）：同一帳號從產品網站登入。預期：產品登入頁顯示「用 CycleUni 登入」，導向 `https://<站>/api/v1/auth/uniauth/start?...&require=passkey` → UniAuth `/account/authorize` 頁做 passkey → 回到產品且帶 `role`。若未顯示或登入失敗 → 員工無法在 Firefox 登入（Flutter App 沒有這條路，見 §7）。
- [ ] 帳號層規則（[07](07-admin-roles.md) §7.1）：授予員工角色給**只有密碼**的帳號，預期「休眠」（快照 roles 為空，`staff.dormant`）；新增第一把 passkey 或連結 Google 後生效、舊 session 被撤銷；移除最後一種被拒（`auth.errStaffPasskeyRequired`）；只連結 Google 的員工用密碼登入被拒（`auth.errStaffPasswordSignIn`），用 Google 登入可進後台並完成敏感操作的再次確認。
- [ ] `.well-known` 歸屬（04 §10）：`curl -I https://cycleuni.com/.well-known/assetlinks.json` → 200、`content-type: application/json`、`cache-control: public, max-age=3600`，內容含 `https://cycleuni.com` 與 `https://unibooks.app`；`curl -I https://cycleuni.com/.well-known/change-password` → 302、`location: /account`；`curl -I https://cycleuni.com/.well-known/nonexistent` 不是 UniAuth 的回應（官方網站上線後由它回；上線前為網域原本的回應）。確認 About／官方網站與其他專案**沒有**提供這三個路徑，且沒有宣告 `/.well-known/*`。`curl -I https://unibooks.app/.well-known/assetlinks.json` 列出 `https://cycleuni.com`；`curl -I https://unicou.app/.well-known/assetlinks.json` 同樣檢查（UniCou 專案提供，內容相同，04 §10）。可選：Chrome 的 `chrome://password-manager/settings` 或在 unibooks.app 登入頁看是否出現 cycleuni.com 的已存憑證。
- [ ] 1Password 等密碼管理器：記錄結果即可（可能不支援 related origins，04 §5.1），不阻擋。

### 3.4 信件、佇列、限流、Turnstile

- [ ] 信件冒煙（**信是真的寄出**，production 沒有 sandbox；只用你自己的測試帳號與信箱）：用真信箱走註冊（驗證信）與忘記密碼（重設信），分別寄到 Gmail、Outlook、校園信箱。預期：收件匣（非垃圾信）、連結為 `https://cycleuni.com/...`、寄件者 `services@cycleuni.com`、顯示名稱 `CycleUni`。在收到的信「顯示原始郵件」確認 `spf=pass`、`dkim=pass`、`dmarc=pass`。
- [ ] 郵件佇列退避與 DLQ：**破壞性，只在 §8 關卡之前**：用測試帳號、暫時移除 `MAILJET_API_KEY`，寄一封 → 訊息重試（退避至多 1 小時、共 5 次）後進 `uniauth-mail-dlq`（等待太久時改看 `wrangler queues` 的 backlog／retry 計數，不必等滿）；補回密鑰後重試即寄出（04 §3）。
- [ ] 三個佇列各確認一次有訊息被消費：mail（上一項）、events-unibooks、events-unicou（§3.2）。三個 DLQ 的深度在驗證結束時為 0（`uniauth-mail-dlq`、`uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq`）。
- [ ] 限流 sanity：對一個用 `UNIAUTH_LIMIT_10_PER_MIN` 的端點（例如 `services/limits.ts` 的郵件頻率）一分鐘內連打 > 10 次。預期：超額回 **429 `common.errThrottled`**，下一分鐘恢復。用 `UNIAUTH_LOGIN_IP_LIMIT`（6000/分）不需壓測，只確認校園 NAT 場景下單 IP 登入不會誤擋（以文件數字為準）。
- [ ] Turnstile 真 widget（production 用的就是真的）：在託管頁（`cycleuni.com/account`）**與**產品網域（`unibooks.app`、`unicou.app`）各做一次註冊或登入，widget 為真實挑戰。預期：三邊都成功；若產品側回 `auth.errTurnstileFailed` ＝ widget 沒有共用同一組 key/secret，或 widget 的 hostname 清單少了某個網域（04 §5.3）。

### 3.5 自動檢查與效能

- [ ] `npm run check`（repo 根）。預期：通過。其中 `check:contract` 必須**真的比對**：看輸出沒有 `skipped`（三個 repo 要並排在同一個父目錄，或設 `UNIAUTH_SIBLINGS`）。有 drift 就先修再繼續。
- [ ] 效能預算：`cd api && npm test`（含 `perf-budget.test.ts`）通過。**真實流量下的效能未驗證**（09、11 §12 的節省數字是估算）；在 production 步驟 6 觀察 `getStanding` 呼叫量。
- [ ] 第三階段整體結論寫入切換紀錄：全部勾完＝ **Go**；§3.1 觸發器、§3.3 的 Chrome／Safari 與 §3.4 的 Turnstile 任一失敗＝ **No-go**。

## 4. 資料演練（在副本上完成，production 只重跑一次）

- [ ] 匯出 UniBooks users（03 步驟 1）：`wrangler d1 execute <unibooks-db> --remote --json --command "SELECT * FROM users" > users.json`。
- [ ] 產生 SQL 與報告：`node api/scripts/migrate-unibooks.mjs users.json import.sql`。預期：結束碼 0（有錯誤為 1，修來源資料重跑）；報告的 `pending`、`productDisabled`、`bannedConverted`、`skipped`、`passkey-owners` 都有數字。
- [ ] 套到 Neon **副本 branch**（04 §9.2，沒有 Worker 綁定；不是 production branch）：`psql "<副本 branch 的直連字串>" -1 -f import.sql`。預期：成功。
- [ ] **筆數對帳**（每項寫進紀錄，差異必須能被報告解釋）：UniBooks `SELECT COUNT(*) FROM users` ＝ UniAuth `users` 新增數 ＋ 報告 `skipped`（合併後退役列、重複／格式錯誤 email）＋ 已刪除但匿名化匯入者（確認口徑，03 規則表）。另對：`user_identities`（provider='google'）數 ＝ UniBooks 有 `google_id` 者；`user_products`（unibooks）＝ 匯入使用者數。
- [ ] **`is_active` 修正檢查（08 §C.4 第 4 點）**：匯入工具已修正（`is_active=0` 一律匯入為 1）。UniAuth 的 schema 是一次建好的（`0001_init.sql`），**沒有**把 `is_active=0` 回填成 `security_lock` 的 migration；但 `is_active=0` 而沒有處分列的帳號，`statusOf` 會當作舊式鎖定（`locked`），所以匯入後仍要查：
  - [ ] `SELECT id, email FROM users WHERE is_active = 0 AND deleted_at IS NULL`。預期：空，或每一筆都能說出是**真的**平台鎖定（有 `account_sanctions` 列，或 `audit_events` 的 `admin.user_locked` 列）。若庫是空的（尚未匯入），此項標「不適用」。
  - [ ] 不是真鎖定的（UniBooks 本地 `is_active=0` 而 UniAuth 也 0、且無處分列、無稽核列）：匯出名單、**人工確認**後 `UPDATE users SET is_active = 1 WHERE id IN (…)`。指令由負責人逐案審過。
- [ ] 產品停用人數：報告的 `productDisabled` 與 UniBooks 本地 `is_active=0`（非待啟用）列數一致；匯入後 UniBooks 本地列仍擋住他們（試一位：以他的密碼登入應被 `accountDisabled` 擋下）。
- [ ] **本地停權轉 ban 處分（決定 C7）**：報告的 `bannedConverted` 筆數 ＝ UniBooks `SELECT COUNT(*) FROM users WHERE is_banned=1 AND deleted_at IS NULL`（**要在 UniBooks migration 0016 之前查與匯出**）；UniAuth `SELECT COUNT(*) FROM account_sanctions WHERE id LIKE 'import-ban-%' AND kind='ban' AND lifted_at IS NULL` 與對應使用者 `is_active=0` 的筆數都等於該數；`SELECT COUNT(*) FROM account_sanctions WHERE id LIKE 'import-ban-%' AND internal_note != 'imported from UniBooks local ban'` 為 0；試一位：以他的密碼登入 UniAuth 應得 `auth.errAccountRestricted`（顯示通用的 `public_note`）。**前提**：UniAuth 已套完 migration（`account_sanctions` 在 `0001_init.sql`，沒有回填步驟，不會替轉換出的 ban 再補一筆 `security_lock`）。**順序**：①匯出 UniBooks users（含 is_banned）②跑匯入、套到 UniAuth（副本演練後正式）③核對上面筆數 ④之後才對 UniBooks 套 `0016`（分支 `feat/remove-is-banned`）。若先套了 0016，被停權者會以啟用帳號進來；補救只能從 UniBooks 在 0016 前的備份（UniBooks 自己的 D1 備份／Time Travel，那是它的庫）取回 `is_banned=1` 名單。
- [ ] **merged／deleted**：`email LIKE 'merged+%@invalid.unibooks'` 的列**不在** UniAuth `users`（抽查 3 筆）；`deleted_at` 不為空者已匿名化、email 已釋出（`SELECT COUNT(*) FROM users WHERE deleted_at IS NOT NULL` 與預期一致，且其 email 不是原值）。
- [ ] `passkey-owners.json` 的人數記下；通知信稿備好（§5 步驟 5 寄）。
- [ ] 學校驗證資料（03 〈學校驗證資料〉）：先確認 UniAuth 學校主檔已用 `POST /admin/schools/import` 匯入；匯出六個檔、`node api/scripts/migrate-unibooks-school.mjs exports out`，預期結束碼 0 或衝突全部有人工決定；套 `out/school-import.sql` 到副本。`out/school-photos.json` 非空時用 03 的 `wrangler r2 object get/put` 迴圈搬圖，搬完用 `SELECT id FROM student_id_requests WHERE status='pending' AND image_key IS NOT NULL` 與 bucket 物件比對，缺圖列入清單。
- [ ] **員工角色對應（每位現有 admin 在鏡像之前都要有角色）**：依 03 〈員工角色〉匯出（UniBooks `role != 'user'`＋`staff_managed_regions`；UniCou `role='admin'`＋`admin_scope`＋`school_id`；UniAuth users／regions／schools／staff_roles），`node api/scripts/migrate-staff-roles.mjs exports out`。預期：結束碼 0；`out/staff-report.json` 的 `conflicts` 空（或逐筆處理完）；`notes` 中「沒有地區 → 不授予」的 staff 名單交給 UniBooks 負責人確認是否合理。
- [ ] 對帳：**每一位**產品現有 admin（UniBooks `role='admin'`；UniCou `role='admin'`，含 `admin_scope='school'`）對應 `staff_roles` 有一列（`SELECT user_id, role FROM staff_roles WHERE granted_by='migration'`）。**不在名單者＝切到 mirror 後立即失去管理權，視為 No-go。**
- [ ] 決定誰是 `platform_admin`（`platformAdminCandidates` 只是候選，工具不會升級任何人）。
- [ ] 每位要使用員工功能的人已**註冊至少一把 passkey**（沒有的角色休眠，11／08 A1）。清單與完成度逐人打勾。

## 5. Production 切換（依序；每步一個停止條件）

**步驟 3（匯入真實資料）以後只能在 §8 公開關卡通過之後做**；步驟 0–2 在預發佈期間已做過或可重做。

通用規則：每步開始前確認上一步的 **Go** 條件；任何 **Stop** 條件成立，先回滾**本步**再通知指揮官，不要硬往下走。庫裡有真人資料之後，每次 migration 前都先做 §1 的匯出＋還原點（沒有真人資料前可略過）。

**步驟 0：凍結與基準**
- [ ] 公告維護窗口；UniBooks 進維護模式（匯入期間不接受新註冊／改資料，03 步驟 4）。
- [ ] 記錄基準：`SELECT COUNT(*) FROM users`（UniAuth）、`SELECT COUNT(*) FROM event_outbox`、三個 DLQ 深度。
- Go：基準記下；Stop：無法進維護模式。

**步驟 1：UniAuth migration（0008–0015）**
- [ ] §1 的匯出＋Time Travel 書籤（抄進紀錄；庫裡還沒有真人資料時略過）。
- [ ] 若 production 的 UniAuth 已有資料：確認 §4 的 `is_active` 修正已完成（0012 的回填不可事後撤銷成「沒發生過」）。
- 預發佈已做過：production 的 UniAuth 在 §2 就已 migrate 並部署。此步只處理**自那之後新增的 migration**（照上一項先備份）與重新驗證；沒有新 migration 就只做觸發器檢查。
- [ ] 若是第一次建庫：`cd api && DATABASE_URL='<Neon 直連字串>' npm run migrate`（順序見 §2「部署」）。預期：列出 applied 的 migration，無錯誤。
- [ ] 觸發器：同 §3.1 的 `SELECT COUNT(*)…` 在 **production** 重跑。預期 15；再用測試帳號做一次寫入測試（`standing_version` 增加）。
- Go：15 個觸發器、寫入測試通過。Stop：數量不符或不 bump → 走 `DROP TRIGGER` migration 與 `bumpStanding` 後備（需要程式改動），**不要繼續**。

**步驟 2：部署 UniAuth**
- [ ] repo 根 `npm run build:production`，然後 `cd api && wrangler deploy`（`npm run deploy` 會先 migrate 再 deploy，步驟 1 已做就等同）。預期：route 兩條生效。
- 預發佈已部署過：此步只在程式有變時重新 `build:production` 與 `wrangler deploy`，其餘照下一項重驗。
- [ ] 驗證：`curl -I https://cycleuni.com/account` 200；`/account/admin` 回應有**兩份** CSP（04 §5.6）；`curl https://cycleuni.com/.well-known/webauthn` 有輸出（可能還是空 origins，client 登記後才有）；用平台管理員的 passkey 登入 `/account/admin` 成功。
- [ ] 密鑰與變數：`wrangler secret list` 有 `SECRET_KEY`、`TURNSTILE_SECRET`、`MAILJET_API_KEY`、`MAILJET_SECRET_KEY`；`vars` 的 `SECRET_KEY_ID`、`ENVIRONMENT=production`、`UA_STANDING`（見下）。
- [ ] UniAuth 的 `UA_STANDING`：這是加法，舊產品對快照與新事件型別無感（11 §11 步驟 1），可直接 `mirror`；若想最保守先用 `legacy`，之後再切。
- Go：UniAuth 健康、管理後台可登入、無 5xx。Stop：5xx 或 passkey 無法登入管理後台 → `wrangler rollback`（回前一個 Worker 版本，**未在本專案驗證**，亦可重新部署前一個 commit 的建置）；資料庫已 migrate 的部分保留（加法，向下相容）。

**步驟 3：匯入資料（UniBooks 仍在維護模式）**
- [ ] 重新匯出 users（§4 前三項，用**最新**資料），套用到 production（**未驗證**；Neon 直連字串，不是 Hyperdrive；`-1` 讓整個檔案是一個交易，失敗就全部不套用）：`psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f import.sql`。套用前先做 §1 的還原點。重做 §4 的筆數對帳與 merged／deleted 抽查。
- [ ] 學校資料與照片（§4 倒數第三項）、員工角色（§4）依序套用；員工角色要在**使用者匯入之後**。
- [ ] `GET /admin/staff` 核對每位 admin。
- Go：對帳全部吻合、`conflicts` 為空。Stop：筆數無法解釋 → 回滾匯入（§1 表）或 Time Travel，**不要切產品**。

**步驟 4：登記 client（先讀再寫）**
- [ ] 在 `api/wrangler.jsonc` 的 `CLIENT_REDIRECT_URIS` 加上產品的 callback，**保留現有的全部項目**，走 PR 並部署：
  - `unibooks`：`https://<UniBooks 網站 origin>/api/v1/auth/uniauth/callback`（路徑依 UniBooks `docs/uniauth-staff.md` 〈Passkey and the hosted page〉）
  - `unicou`：`https://unicou.app/auth/callback`（網頁版 App、管理後台與 MCP 共用）、`https://unicou.app/api/v1/auth/sso/callback`（手機與桌面 App）
  - 每條須 https（localhost／127.0.0.1 才可 http）、不含 `#`、一個 client 最多 20 條。只登記 production 的 callback；測試用的 localhost 項目公開前移除（§8）。
- [ ] 同時設 `googleAudiences`、`appleAudiences`（04 §4、§5.1）；確認 `api/wrangler.jsonc` 的 `CLIENT_ORIGINS` 有產品的正式來源。
- [ ] 部署後在後台「產品」頁核對：原有項目全在、新項目已加。`curl https://cycleuni.com/.well-known/webauthn` 現在含產品 origin。
- Go：GET 對照無遺漏。Stop：少了舊項目 → 立刻用抄錄的值 PATCH 回去。

**步驟 5：部署產品（`AUTH_BACKEND=uniauth`、`UA_STANDING=legacy`）**
- [ ] 先確認產品的 consumer 已綁 `uniauth-events-unibooks`／`uniauth-events-unicou`（含 §2 的 DLQ 綁定）。
- [ ] 先**用 `AUTH_BACKEND=local` 部署**產品新版本（UniBooks uniauth-staff 〈Cutover order〉3；套產品自己的鏡像 migration：UniBooks `0015_ua_standing`、UniCou `0003_ua_standing`，**產品也要先做 D1 備份與書籤**）。確認一切如舊。
- 預發佈期間產品一直是 `local`（真人受保護），所以這裡就是「先 `local` 部署、確認一切如舊」的正常順序；**UniCou**：先確認 production `SELECT COUNT(*) FROM users` 只有員工與測試資料，若有真人且沒有使用者匯入工具（`docs/03` 只有員工角色；**未實作**），UniCou 不切、留在 `local`。
- [ ] **切換前條件（缺一不可）**：真實資料已匯入 production UniAuth 且 §4 對帳通過（含增量匯入）、UniAuth 的託管頁與郵件已驗證（§3）、本機雙 Worker 接線驗證通過、已選低流量時段、回滾人與步驟已確認（`AUTH_BACKEND` 改回 `local`、`UA_STANDING` 維持 `legacy`；窗口內在 UniAuth 發生的註冊與改密碼不會回到本地，要從 `audit_events` 列出並通知，§1 表）。UniBooks 的「維護模式」程式裡**沒有**（未實作），不要假設它存在。
- [ ] 切換後**立刻**用你自己的真實帳號與一個測試帳號做 §3.2 的產品冒煙（註冊、登入、Google 登入、忘記密碼、改密碼、`audit_events` 出現 `auth.login`），任一失敗就回滾。
- [ ] 再把 `AUTH_BACKEND` 改成 `uniauth`、`UA_STANDING` 維持 `legacy`，重新部署。UniBooks 退出維護模式。UniCou：`GET /api/v1/config` 的 `uniauth_hosted` 為 `true`。
- [ ] 寄通知給 `passkey-owners` 清單（原本開啟 UniBooks passkey 二次驗證的人需重新新增 passkey）。
- Go：一般使用者可密碼／Google 登入；`audit_events` 有 `auth.login`。Stop：`auth.login_failed` 異常飆升、5xx → 產品 `AUTH_BACKEND` 改回 `local`（資料與本地列未動）。

**步驟 6：影子觀察（`legacy` 下的 mismatch）**
- [ ] 產品 `UA_STANDING_SAMPLE` 預設 0.01（UniBooks uniauth-staff）：約 1% 請求比對鏡像與舊路徑結果。觀察至少一個完整日 + 一次學校尖峰：`wrangler tail <product-worker> --search "[standing] mismatch"`（或 Dashboard Logs 搜 `[standing] mismatch`）。
- [ ] 預期：mismatch 為 0。**有 mismatch 不能切 mirror**：逐筆查（常見原因：事件尚未送達、鏡像列未確認、角色休眠）。
- [ ] 同時確認 `getStanding` 呼叫量、DLQ 深度為 0、`event_outbox` 不增長。
- Go：mismatch 安靜（建議 ≥ 24 小時為 0）。Stop：mismatch 持續 → 留在 `legacy` 並查原因，不要切。

**步驟 7：每個產品員工登入測試（切 mirror 之前，必做）**
- [ ] UniBooks：用一位真的 admin 與一位區域 staff（各在 Chrome）登入，`/auth/me` 的 `role`、`managed_regions` 正確；用 Firefox 或 passkey-only 帳號走「用 CycleUni 登入」託管流程成功。
- [ ] UniCou（06 §13.5 第 4–5 步）：用真的 admin 從 `/admin/login/` 走：進 UniAuth 頁、做 passkey、回後台且 `GET /me` 的 `role` 為 `admin`。同時用被鎖定、被本地停權的測試帳號各走一次，確認回到登入頁並顯示限制訊息。**未完成就切 mirror，admin 會登不進來。**
- [ ] 被撤銷員工（在 UniAuth 撤銷後）在產品端權力在秒級內消失。
- Go：以上全部通過。Stop：任一員工無法登入 → 不切 mirror，查 `staff_roles`、passkey、`redirectUris` 登記。

**步驟 8：逐一切換 `UA_STANDING=mirror`（**一次一個產品**）**
- [ ] 先 UniCou 或先 UniBooks 由指揮官決定（建議先流量較小者）。把該產品 `UA_STANDING` 改為 `mirror` 並部署。
- [ ] 立即：員工登入（§步驟 7）再做一次、一般使用者登入、`wrangler tail` 看無新錯誤；Dashboard 查 `getStanding` 呼叫量降到預期（11 §12，**估算值**）。
- [ ] 觀察至少一個完整日，再切第二個產品。
- Go：錯誤率與切換前一致、無使用者回報被鎖／被降權。Stop：任何 403 `auth.errAccountDisabled` 異常增加、員工權力異常 → 該產品改回 `legacy`（立即生效，無資料遷移）。

**步驟 9：清理（回滾窗口之後，另案進行）**
- [ ] 回滾窗口＝切換完成日起 30 天（08 B7，Claude 2026-12-12 代決，使用者可推翻；**若切換時產品還沒有真人使用者，窗口為 0 天，切換後冒煙通過即可清**）。窗口過後才：刪產品的 `uniauthStanding.ts`、`staffAuthority.ts` 的快取、舊事件處理與 KV 去重、移除 `UA_STANDING` 旗標（11 §11 步驟 5）。`users.role`、`staff_managed_regions` 再留一個版本。**不屬於上線當天。**

## 5.1 升級：學校職務（學校管理員第二期）

已部署的環境依序做；UniCou 端另見其 `docs/runbook-launch.md` §4.4。

1. [ ] 跑 [16](16-hardening.md) §6 的「已存學校端點」查詢，查到的先請學校改好。
2. [ ] 部署 UniAuth（`npm run build:production`，再 `cd api && npm run deploy`：先 migrate 再部署）。新角色生效，`unicou_school_admin` 仍有效，舊版 UniCou 照常。
3. [ ] 先告知要轉換的學校管理員：拿到角色起，他們在 UniAuth 是站務人員（工作階段時限、§2 的二次驗證；有 passkey 者密碼後要過 passkey，只連 Google／Apple／學校者不能再用密碼登入），且立刻能用 UniAuth 的學校後台（`school_owner` 含登入設定、管理員、學生證審核、稽核）。**只用密碼的人角色休眠**（正式環境），要新增 passkey 或連結其他登入方式；UniCou 另要求後台以該方式登入（`ADMIN_PASSKEY_REQUIRED="1"`）。
4. [ ] 依 [03](03-unibooks-migration.md) 〈員工角色〉匯出、跑工具、讀報告、套 SQL，再看 `GET /admin/staff`。學校沒連到 UniAuth 會是衝突：先在 UniCou 連結再重新匯出。
5. [ ] 部署 UniCou（`0041` 只加欄位與索引並回填，舊版 Worker 照常）。
6. [ ] 平台管理員在 UniCou 使用者頁把留下的 `admin`／`school` 帳號改成教師。

**回復**：舊版 UniCou 仍讀 `role`／`admin_scope`，所以先回滾 UniCou（再視需要回滾 UniAuth）；第 6 步確定不回滾了才做。

## 5.2 升級：以學校密碼登入

沒有新的環境變數或 secret；部署時照常先 migrate（`0019_school_password.sql`）。要開某一校時（[18](18-school-password.md)）：

1. [ ] 請學校提供 HTTPS 位址、`password` grant 或 LDAPS（636，憑證須由公開 CA 簽發），並放行來自 Cloudflare 的連線（來源 IP 不固定，不能以 IP 白名單）。
2. [ ] 確認學校的帳號鎖定門檻高於 15 分鐘 5 次，並告知每校每分鐘上限 120 次。
3. [ ] 隱私權聲明先補上 [13](13-privacy-text-gaps.md) §4.2。
4. [ ] 後台以自己的帳密「測試」通過後再啟用。

## 6. 監控與警報

> 目前 repo **沒有**任何自動警報設定（沒有 Workers Observability 告警、Queues 告警、通知規則的 IaC）**（未驗證其他地方是否已設）**。`observability.enabled` 只有日誌，`head_sampling_rate=1`。下表「現況」欄標明哪些是手動。上線當天由專人輪流看。

| 項目 | 看哪裡／怎麼查 | 門檻（建議，非文件規定） | 現況 |
| --- | --- | --- | --- |
| 三個 DLQ 深度：`uniauth-mail-dlq`、`uniauth-events-unibooks-dlq`、`uniauth-events-unicou-dlq` | Dashboard → Queues，或 `wrangler queues list` | > 0 即查 | **手動** |
| `event_outbox` 累積 | `SELECT COUNT(*) FROM event_outbox`（04 §7） | 持續 > 100 或 6 小時後不降 | **手動**；`OutboxRetry` alarm 退避重送、每日 cron 兜底，超過 7 天丟棄 |
| 5xx 比例 | Workers 的 Metrics／Logs（`uniauth` 與兩個產品） | 明顯高於基準 | **手動** |
| `auth.login_failed` 激增 | `SELECT COUNT(*) FROM audit_events WHERE action='auth.login_failed' AND at > <epoch-ms>`（`at` 為毫秒時間戳，欄位見 `0001_init.sql`） | 與 `auth.login` 的比例明顯上升 | **手動** |
| cron 工作失敗 | 日誌搜 `[cron] job=` ＋ `failed`（`lib/jobs.ts` 輸出 `[cron] job=<name> failed`；工作名：`drainOutbox`、`settleExpired`、`cleanup`、`purgeEndedSanctions`、`schoolHousekeeping`、`resealSchoolSecrets`） | 出現一次就查 | **手動**（程式已輸出可比對的字串，**沒有設定警報規則**） |
| standing mismatch | 產品日誌搜 `[standing] mismatch` | 切 mirror 前必須為 0 | **手動** |
| 學生證審核佇列、R2 殘留 | `SELECT COUNT(*) FROM student_id_requests WHERE status='pending'`；`… WHERE image_key IS NOT NULL AND status != 'pending'` 應長期為 0（04 §7） | — | **手動** |

- [ ] 在 Cloudflare Dashboard 為至少「Worker 錯誤率」「Queues 積壓」設通知規則並指定收件人（可選；做了就把規則名稱記進紀錄）。
- [ ] 建一個值班表：切換日與其後 7 天，誰看、多久看一次。

## 6.1 資料庫（Neon）或 UniAuth 停機：各產品的影響

依程式與 [11](11-standing-sync.md) §7 的規則整理，**沒有實際演練過**（演練前不要當作保證）。前提：UniBooks、UniCou 已用 uniauth 模式（鏡像＋`getStanding`）；`STANDING_MAX_AGE`＝30 分鐘（請求路徑多久重驗一次）、`STANDING_GRACE`＝6 小時（最後一次成功重驗後，refresh 仍照常輪替、員工權限保留的上限）、產品 access token 15 分鐘、UniAuth 登入 cookie 30 天。「UniAuth 停」與「Neon 停」對產品的效果相同（`getStanding` 都失敗）；Neon 停時 UniAuth 的靜態頁面（Static Assets）仍在，但所有要讀寫資料庫的 API 都回 5xx。

| 停機時間 | 已登入的一般使用者（產品內） | 員工（有產品角色） | 新登入、註冊、改密碼、重設信、SSO | UniAuth 帳號中心與管理後台 | 事件與排程 |
| --- | --- | --- | --- | --- | --- |
| **10 分鐘** | 照常。access token 15 分鐘內不需要 UniAuth；請求路徑的重驗失敗時沿用鏡像（鎖定中的人仍被拒，不因失敗解除） | 照常（距上次成功重驗 ≤ 6 小時，員工權限保留） | **不能**：全部要 UniAuth 的資料庫 | 不能（API 5xx）；頁面外殼可載入但沒有資料 | 不產生新事件（所有改變狀態的動作都需要資料庫）。已在 outbox 的事件延後；每日 cron（03:17 UTC）若落在期間會失敗，隔天補 |
| **1 小時** | 照常；access token 到期後 refresh 仍輪替（fail open，最後一次成功重驗在 6 小時內） | 照常 | 同上；已寄出的信件連結此時打不開 | 同上 | 同上。UniAuth 不能新增處分，所以不會有「應鎖未鎖」的新事件，但**停機前一刻已發生而事件還沒送達的鎖定**要靠 outbox（資料庫恢復後 alarm／cron 補送，7 天內不丟） |
| **6 小時** | 距上次成功重驗已滿 6 小時的 session：**refresh 被拒（401），要重新登入——但 UniAuth 也不能登入**，所以這些使用者被擋在產品外。仍在 access token 內的使用者撐到 token 到期 | 距上次成功重驗已滿 6 小時：**員工權限立即失效**（fail closed），refresh 被拒 | 同上 | 同上 | 同上；漏掉的每日 cron 隔天補（settleExpired／cleanup 等是冪等的；到期處分登入時也會惰性結算） |
| **24 小時** | 實際上所有靠 refresh 維持的 session 都被登出，無法重新登入；產品公開頁面（不需登入）不受影響 | 全部失去權限 | 同上 | 同上 | 錯過一次每日 cron（排程相關事項延後一天）。恢復後：Hyperdrive 重新連線，`OutboxRetry` alarm 與下一次 cron 補送；**`account.deleted`、`school.pii_cleared` 永不因超過 7 天而丟棄**，其他事件超過 7 天會記 `uniauth.outbox.expired` 後丟棄（產品仍會在 refresh 對帳） |

- 「6 小時」是**每位使用者各自**從他最後一次成功重驗起算，不是從停機起算：停機開始時剛好 refresh 過的人撐最久。
- 不受影響的：已簽發、尚未到期的產品 access token；產品自己的資料庫與不需登入的頁面；Queue（與 Neon 獨立）。
- **TODO（需要負責人提供事實）：** Neon 方案的 SLA 與自動容錯（是否有 HA 副本、冷啟動時間）、是否要在 6 小時前提供「維護公告」頁、`uniauth.outbox.expired` 警報的接收人。

## 7. 程式碼之外的未完成事項（上線前或上線後的責任歸屬）

- [ ] **法務確認（未完成）**：處分列結束後保留 **2 年**、`internal_note` 內容、刪除帳號後仍保留處分資料，是否合乎適用法規（08 §D.4(4)）。**「email 雜湊擋重新註冊」功能沒有實作**（`banned_email_hashes`、`SANCTION_HASH_KEY` 都不存在，11 §15）；若法務同意再做，要新增 migration、secret 與檢查點，且隱私文案才能提 1 年雜湊。在此之前**不要**在隱私權聲明宣稱有雜湊保留。
- [ ] **About 隱私權聲明**：發布前由法務核可 08 §D.4 的建議文案，且須同步寫明（04 §7）：學生證照片審核決定當下刪除（審核中最久 30 天）、稽核紀錄 365 天、信件編號 7 天、未確認註冊 14 天、處分紀錄結束後 2 年（已刪帳者 1 年；永久停權每 2 年複審）、已核准學校驗證保留到帳號刪除（數字以 [13](13-privacy-text-gaps.md) §8 為準）。**「批次與事件不含校園信箱與學號」**是已做的隱私決定（11 §14），文案要一致。**隱私權文字還缺哪些句子、建議草稿與程式依據，見 [13-privacy-text-gaps.md](13-privacy-text-gaps.md)（About repo 的法律文字沒有被改動）。**
- [ ] **支援信箱按產品區分（使用者 2026-12-12 決定 M1）**：CycleUni `support@cycleuni.com`、UniBooks `support@unibooks.app`、UniCou `support@unicou.app`。**已做**：`api/wrangler.jsonc` 的 `MAIL_SUPPORT=support@cycleuni.com`（帳號信件頁尾；測試設定一致；三種語言）。**上線前要做（程式碼之外）**：三個信箱都要真的建立並能收信（含 cycleuni.com 的 `account@` 寄件者、`unibooks.app`、`unicou.app` 的收信設定，例如 Cloudflare Email Routing）；沒建好就不要上線，否則使用者寫信會被退回。（以下是決定前的舊分析，保留作為背景。）舊現況：`MAIL_SUPPORT` 是空字串。**程式已能處理空值**：信件頁尾整行省略（空、空白、未設行為相同，`api/test/mail.test.ts` 驗證三種語言都沒有殘留的「有查詢？」或 `mailto:`），不會編造地址。要決定的是：上線時有沒有一個真的客服信箱？有 → 設 `MAIL_SUPPORT` 並重新部署；沒有 → 維持空，並知道以下三處**沒有任何聯絡管道**：(1) 所有帳號信件頁尾；(2) 制裁訊息：`web/src/i18n/*` 的 `restrictedLock` 寫「請聯絡客服」，但沒有給地址；(3) 申訴：見下一項。（docs/05 §17 第 4 點同一個問題。）**不要編造地址。**
- [ ] **申訴的聯絡方式（使用者 2026-12-12 決定 M2：按產品區分信箱）**：制裁有 https `appealUrl` 時照舊顯示連結且優先；**沒有時，託管頁（登入頁與 authorize 頁的訊息區）顯示登入所屬產品的 mailto**：`unibooks`→`support@unibooks.app`、`unicou`→`support@unicou.app`、`cycleuni` 或未知→`support@cycleuni.com`（`web/src/lib/products.ts` 的 `supportOf`、`restriction-view.ts` 的 `contact`；產品取自 authorize 的 `client_id` 或登入頁 `return` 內的 `client_id`；`security_lock` 的文字固定，因為它寫著「請聯絡客服」，下方附同一個產品信箱（不顯示原因與申訴連結）；地址不放進 URL 查詢字串；沒有新增 API）。已有 web 測試。**以下是決定前的舊分析**（其中 (b)(c) 已由此決定取代）：08 C2 決定「申訴只提供聯絡方式」。**程式裡只有每筆制裁可選填的 `appeal_url`（https，`account_sanctions.appeal_url`，`services/sanctions.ts` 的 `appealUrl`）**，託管頁在有值時顯示申訴連結（`web/src/lib/restriction.ts`）；**沒有**「`appeal_url` 空時用 client 的預設 email」這回事（`clients` 沒有這個欄位，舊版本這一項寫的是推測）。所以沒有 `appealUrl` 的制裁，被處分的人看不到任何聯絡方式。需要決定：(a) 每次建立制裁都由員工填 `appealUrl`（例如客服表單網址）；(b) 或上線前加一個預設申訴連結／信箱的設定（要改程式）；(c) 搭配 `MAIL_SUPPORT` 的決定。
- [x] **Flutter App 的員工託管登入：不需要**（2026-12-12 使用者確認：admin 一直只在 Web 後台，App 沒有 admin 操作；UniCou 06 §13.6 不做）。
- [ ] **管理後台的制裁畫面與託管頁的限制文字、`require=passkey` 步驟**：[11](11-standing-sync.md) §15 與近期 commit（`79c0034`、`cc5f5fc`）已記為完成。上線前仍要在 production 用測試帳號逐項點過一遍（§3，公開關卡之前）（建立／解除制裁、被處分帳號登入看到的文字與申訴連結、員工走 `require=passkey`）；缺漏的以 API（`POST /admin/users/{id}/sanctions` 等，需 `users.ban`／`users.lock`）代替並限定操作人。
- [ ] 登記後續追蹤（不阻擋上線）：
  - 密碼雜湊目前是 PBKDF2-SHA256 10 萬次（01 §0 約定：格式帶 `iter`，可據以判斷何時 rehash）；評估 Argon2 或提高迭代數。**升到 Workers 付費方案後**：先實測登入的 CPU 時間，再選「串接 6 輪共 60 萬次」或 Argon2。Workers 一次 `deriveBits` 最多 10 萬次，串接的結果不等於標準 PBKDF2，所以新做法要用自己的演算法名稱（例如 `pbkdf2_sha256_chained`），不能只把 `pbkdf2_sha256` 的次數調高；`parse`、`needsRehash`、`dummyVerify` 要一起改，舊雜湊在下次密碼登入時升級。
  - 全域限流器：目前限流是 Cloudflare ratelimit binding（每 colo、近似），沒有全域精確限流。
  - 對帳工作：沒有定期比對產品鏡像與 UniAuth 的 reconciliation job（現在靠 refresh 的 `getStanding` 與 `[standing] mismatch` 取樣）；11 §11 步驟 3 的暖機 cron（近 30 天活躍者）也是選配、未實作。
  - 清理舊程式碼（§5 步驟 9）、UniBooks 三張舊學校表在回滾窗口後刪除（03）。

### 仍待使用者決定的事項（2026-12-12 逐項讀 08、11 的決定表與程式後整理）

決定表在 [08](08-account-boundary.md)「決定表」與「待決事項總表」；[11](11-standing-sync.md) 沒有自己的決定表，只有指回 08 的 A5、B7（11 §11 步驟 5、§12 引用）。下列都是 08 明列「**待使用者決定**」的項目，**我沒有替任何一項做決定**。「程式已假設」欄是讀碼的結果：寫「是」代表現有程式在這一項上已經走某一個答案，推翻它需要改程式；「否」代表程式兩種答案都撐得住。

| # | 要決定什麼 | 08 的建議 | 程式已假設嗎？ | 依據與影響 |
| --- | --- | --- | --- | --- |
| A5 | UniCou 何時以 UniAuth 為員工角色來源、退役本地 `role`／passkey | 與 A 同一批 | **部分是** | UniCou 已有 standing 鏡像（`ua_staff`，`services/accounts/standing.ts`、`users.ts`）與託管登入；`UA_STANDING=mirror` 時員工權力來自鏡像。本地 `users.role`、`admin_scope`、`services/accounts/passkeys.ts`、`middleware/secondFactor.ts`（`ADMIN_PASSKEY_REQUIRED` 預設 `0`）都**還在**，沒有退役。決定「何時關掉本地」才是待決；切 `mirror` 前的員工登入測試見 §5 步驟 7 |
| A6 | UniBooks／UniCou 本地 passkey 2FA 的使用者遷移期限與方式 | 站內提示重新註冊，期滿再刪本地機制 | **部分是** | UniAuth 不遷移舊 passkey（RP ID 不同，`services/passkeys.ts` 檔頭）；遷移工具只輸出 `passkey-owners`，通知信由人寄（§5 步驟 5）。本地機制沒有被刪。沒有期限的程式 |
| B3 | 學校主檔的單一擁有者 | UniAuth | **部分是** | UniAuth 有 `schools` 與 `POST /admin/schools/import`、遷移腳本；UniBooks 本地 `schools` 仍可編輯（改 `code`／`region` 被 409 擋，08 B.2）。兩邊並存是目前的實際狀態 |
| B4 | `users.locale` 與各產品介面語言是否統一 | 不統一 | **UniCou 部分是（要注意）** | UniAuth 的 `locale` 用於帳號信件（`mail/`）。**UniCou 每次 refresh 把 `users.locale` 覆寫成 UniAuth 的值**（`services/accounts/standing.ts` `syncProfile`），而且把 `zh-HK` 收斂成 `zh-TW`（只認 `en`）；UniBooks 沒有這個覆寫。也就是 UniCou 事實上已偏向「統一」，且丟掉 zh-HK。請決定這是否是你要的 |
| B5 | UniBooks `is_banned` 欄位是否可刪 | 先確認沒有寫入者再刪 | **否（分支已完成，未合併、未套用）** | 使用者決定刪（08 B5）。UniBooks 分支 `feat/remove-is-banned`（migration `0016`）移除了讀寫；匯入工具已改成把 `is_banned=1` 轉成 UniAuth `ban` 處分（報告 `bannedConverted`，見 03、本檔 §4）。**`0016` 必須在匯入之後才能套用**；刪欄位仍是回滾窗口（B7）之後的事 |
| B6 | 機構／書展角色是否留在產品 | 留 | **是** | UniAuth 的角色目錄（`services/staff.ts`）沒有機構／書展角色，遷移工具也不處理；程式等於已選「留在產品」 |
| B7 | 回滾窗口多長（何時清本地憑證與欄位） | — | **否（Claude 2026-12-12 代決，使用者可推翻）** | 切換完成日起 30 天；產品尚未上線、沒有真人資料時窗口為 0 天（08 B7）。沒有任何程式依賴；`AUTH_BACKEND`、`UA_STANDING` 兩個旗標讓回滾隨時可行，清理（§5 步驟 9）排在窗口之後 |
| C6 | 處分／到期是否寄信 | — | **是（Claude 2026-12-12 代決，使用者可推翻）：上線時不寄，程式已是這樣** | `mail/types.ts` 沒有處分信，到期結算也不發信，維持不變；本人登入時託管頁會顯示原因與聯絡方式。之後若 M4（法務）要求通知：只寄 `ban`、`suspension`，`security_lock` 與到期永不寄（08 C6） |
| C7 | 舊 ban 資料（產品本地）是否顯示歷史 | 視 B5 | **匯入工具已做；production 尚未執行** | 匯入會把 UniBooks 本地被停權者轉成 UniAuth `ban` 處分（舊的 `ban_reason` 文字不複製）；實際轉換要等 production 匯入跑過（§4） |
| C8 | 本人能否自助解除 `security_lock` | 能（忘記密碼＋信箱驗證） | **是（目前不能）** | `services/sanctions.ts` 只有員工的 `unlockUser`／lift；沒有自助路徑，也沒有相關測試。選「能」要新增流程 |
| M1 | `MAIL_SUPPORT`：有沒有真的客服信箱 | — | **是（使用者 2026-12-12 決定）** | 按產品區分：`support@cycleuni.com`、`support@unibooks.app`、`support@unicou.app`；`MAIL_SUPPORT=support@cycleuni.com` 已設。信箱要先建好能收信（§7） |
| M2 | 申訴的聯絡方式 | 08 C2：只提供聯絡方式 | **是（使用者 2026-12-12 決定）** | 同 M1，按產品的信箱；`appealUrl`（https）優先，沒有時顯示該產品信箱（§7） |
| M3 | 「email 雜湊擋重新註冊」要不要做 | 法務同意才做 | **不做（Claude 代為決定 2026-12-12，使用者可推翻）** | 被停權的帳號刪不掉（`deleteAccount` 先過 `requireLiveUser`，停用帳號丟 `errAccountDisabled`），原 email 的列還在、email 唯一，同 email 本來就註冊不了；換 email 雜湊也擋不住。省一個 migration、一個 secret、每次註冊一次資料庫查詢。`banned_email_hashes`、`SANCTION_HASH_KEY` 不建；隱私權文字不得提雜湊保留（[13](13-privacy-text-gaps.md)） |
| M4 | 法務：處分保留 2 年、`internal_note`、刪帳後仍保留處分 | — | **預設已定，書面意見仍待法務（2026-12-12）** | 預設（法務沒回時）：已結束處分保留 2 年（`SANCTION_RETENTION`，1 行常數可改）；刪帳時一併清掉 `internal_note`／`public_note` 並收掉仍開啟的處分（實作中）；隱私文字用「假名化」說法，不寫「刪帳後稽核與你無關」。要問法務：(a) 2 年必要性；(b) 刪帳後是否還要保留處分骨架（類型、原因代碼、日期），不需要就直接刪列；(c) 清自由文字是否足夠；(d)「假名化」說法是否可接受。**2026-12-12 代理研究（非法律意見，條文取自全國法規資料庫，未經律師確認）**：個資法沒有規定停權紀錄保存年限，也沒有規定停權須寄信或設申訴管道，2 年要靠「處理申訴、判斷重複違規」的必要性自己說得通（個資法 5、11 III、19、20 條，施行細則 20、21 條）；`user_id` 加處分骨架仍屬可間接識別（個資法 2 I、施行細則 3 條），文案不得寫「已匿名」；法條沒有「假名化」一詞，建議寫「去除可直接辨識資訊、保留內部識別碼、仍屬個人資料」；當事人請求查閱 15 日、更正／刪除 30 日內答覆（13 條）。可選小改：永久 ban 改為定期複審、已刪帳且處分結束的列縮短或直接刪、隱私聲明補齊第 8 條告知事項。**三項小改已由 Claude 於 2026-12-12 決定並實作（使用者可推翻）**：(1) 永久 ban 改為定期複審：站務至少每 2 年複審，`account_sanctions.reviewed_at`（`0001_init.sql`，歷史上的 0016 已併入）、後台「待複審的停權」清單與「已複審」動作（稽核 `admin.sanction_reviewed`），不新增 cron，靠人定期看清單；(2) 已刪帳者的處分列改為刪帳與處分結束**較晚者**之後 **1 年**刪（`DELETED_ACCOUNT_SANCTION_RETENTION`），帳號仍存在者維持 2 年；(3) 13 §8、§9 把隱私文字需要的事實（目的、類別、期限、接收者、權利行使 support@cycleuni.com：查閱 15 天、更正／刪除 30 天）與個資法第 8 條清單集中。仍待律師：2 年是否過長、生效中 ban 刪帳後的保留、2025-11 修正條文（20-1 條等，施行日未定）適用版本、處分條款是否合乎定型化契約規定、未成年註冊同意 |
| M5 | 真人要不要保護；預發佈方案的前提 | — | **是（使用者 2026-12-12 決定，細節由 Claude 擬定）** | 真人要保護：產品對真人維持 `AUTH_BACKEND=local`、`UA_STANDING=legacy`，到資料遷移進 UniAuth 並驗證才切換；預發佈只用測試帳號、只在 UniAuth 本身與本機雙 Worker；旗標是全域的，所以切換是「匯入＋對帳＋窗口＋可回滾」的一次動作（04 §9.2a、§5 步驟 5）。UniCou：沒有使用者匯入工具（未實作），有真人就不切。UniCou 的 production 網址 `https://unicou.app`（已決定） |
| M6 | 測試帳號的標記與審計列清理策略 | — | **是（使用者 2026-12-12 決定）** | 取代「`uatest-` ＋ 刪 `at < 關卡時間` 的全部審計列」（那會刪掉真人的稽核紀錄）。**測試帳號只靠 id 清單辨認**（建立當下手動登記；沒有保留網域、信箱樣式或 `is_test` 欄位）；清理只刪屬於這些使用者 id 的列（含 `actor_id`／`target_id` 屬於它們的審計列），不以時間、不以信箱樣式刪（04 §9.3、§9.7）。不需要新程式 |

另外 [05](05-web-design.md) §17 還有幾項設計待決（zh-HK 條款頁、主題切換等），與上線順序無關，這裡不重複。

- [ ] 上線後第 1、7、30 天各做一次回顧：DLQ、`event_outbox`、`auth.login_failed`、`[cron] … failed`、mismatch，並把結果寫進切換紀錄。

## 8. 公開上線關卡（預發佈自由的終點）

沒有 staging，所以預發佈期間 UniAuth 的 production 資源就是試驗場，這是合理的**只因為** UniAuth 還沒有真人資料；產品（UniBooks 有真人）不在試驗場內，旗標不動（M5，04 §9.2a）。**關卡**是那個界線：通過之後 production 上會有真人的資料（§5 步驟 3 匯入真實使用者）與公開流量，預發佈的自由全部結束。**關卡時間**只用來記錄（epoch 毫秒，記進切換紀錄）；**不再用它當清理審計列的分界**（M6：清理只依測試帳號 id，04 §9.7）。全部勾完且切換指揮簽核＝**通過**；任一項 Stop＝**不通過**，不得進 §5 步驟 3。

- [ ] **1. 破壞性演練已完成且全部恢復。** 切換紀錄的「測試資料清單」逐項有「已恢復」：郵件重試與 DLQ（§3.4）、`event_outbox` 重送（§3.2）、`SECRET_KEY` 輪替（§2）、`wrangler rollback` 演練（若做了）。驗證：`wrangler secret list` 有 `SECRET_KEY`、`TURNSTILE_SECRET`、`MAILJET_API_KEY`、`MAILJET_SECRET_KEY`，**沒有** `SECRET_KEY_PREVIOUS`；三個 DLQ 的 consumer 綁定都在（§2）。Go：全部恢復。Stop：任一項沒恢復或沒記錄。
- [ ] **2. 設定定案。** `ENVIRONMENT=production`、`RP_ID=cycleuni.com`（此後**不能改**，改了所有 passkey 失效）、`MAILJET_SANDBOX` 未設、`TURNSTILE_SITE_KEY` 是真 widget 且 `npm run build:production` 通過。`/.well-known/webauthn` 的 origins 只有正式產品網域。Go：全部符合。Stop：任何一項不是正式值。
- [ ] **3. 備份與書籤（庫裡已有真人資料時才做）。** 清理之前做 §1 的匯出＋Time Travel 書籤，檔名與書籤抄進紀錄。Go：檔案存在、書籤有。Stop：做不出備份。沒有真人資料時略過（使用者 2026-12-12）。
- [ ] **4. 測試資料已清理（04 §9.7）。** 對 production 執行（**只依測試帳號 id 清單，不依時間、不依信箱樣式**；庫裡已有真人資料時才先在 Neon 副本 branch 整套跑過）：測試帳號與其 `account_sanctions`、`user_consents`、`user_products`、`user_identities`、`passkeys`、`auth_sessions`、`one_time_tokens`、`user_schools`、`school_verifications`、`student_id_requests`、`staff_roles`、`merge_requests`、屬於測試帳號 id 的審計列（`actor_id`／`target_id`）、測試 R2 物件、`CLIENT_REDIRECT_URIS`／`CLIENT_ORIGINS` 的測試項目，以及產品端的測試使用者與資料。Go：`SELECT COUNT(*) FROM users WHERE id IN <T>` 為 0；`audit_events` 筆數只減少預期的測試列；`users`、`staff_roles`、`user_products` 的筆數等於預期（匯入的真人＋真實管理員）；`GET /admin/clients` 只剩正式項目；`student_id_requests WHERE image_key IS NOT NULL` 與 R2 物件逐一對得上（沒有孤兒）。Stop：有殘留或筆數無法解釋。
- [ ] **5. 佇列乾淨。** 三個 DLQ 深度為 0、`SELECT COUNT(*) FROM event_outbox` 為 0（cron 之後再看一次）。Go／Stop：同上。
- [ ] **6. 資料匯入演練通過。** §4 在 Neon 副本 branch 上完成，筆數對帳每項有數字且差異可解釋、員工角色對帳無遺漏；副本與匯出檔已刪（04 §9.2）。Go：全部吻合。Stop：差異無法解釋。
- [ ] **7. 警報與值班。** §6 的「Worker 錯誤率」「Queues 積壓」通知規則已設且有收件人（規則名稱記進紀錄），值班表已建（切換日與其後 7 天）。Go：規則名稱在紀錄中且試發過一次通知。Stop：沒有任何警報（目前 repo 沒有警報設定，§6）。
- [ ] **8. 法務與文字（§7）完成。** 對制裁保留 2 年的書面意見已收到；About 的隱私權聲明依 [13](13-privacy-text-gaps.md) 補齊並發布；`MAIL_SUPPORT` 與申訴聯絡方式（M1、M2）已決定，或明確記錄「接受目前沒有聯絡管道」。Go：書面意見在手、文字已發布。Stop：書面意見未取得 → 隱私文字不得發布該功能，且**不得對真人使用制裁功能**；其餘項目可決定是否繼續。
- [ ] **9. 程式與版本凍結。** UniAuth、UniBooks、UniCou 都在乾淨的 commit 上且各自檢查／測試通過（§0），三個 commit hash 記下，實際部署的就是這三個。Go：hash 對得上。Stop：部署的與記錄的不同。
- [ ] **10. 簽核。** 切換指揮在紀錄寫下「關卡通過」與關卡時間。

**關卡之後不再允許：**

| 終止的事 | 之後怎麼做 |
| --- | --- |
| 破壞性演練（移除密鑰、讓 consumer 消失、輪替演練、壓測、`wrangler rollback` 演練） | 想驗就回到副本（04 §9.2）；production 只做 §5 與 §6 列出的步驟，每步有 Go／Stop |
| 新增測試帳號、用測試標記區分資料 | 冒煙測試只用你自己的真實帳號；真的必須另建測試帳號時，當日用完立刻刪除並記進紀錄 |
| 對有真人資料的 production 資料庫試驗性寫入 | 一律先在副本上跑，再對 production 套用，並先匯出＋書籤（§1）；庫裡還沒有真人資料時不受此限 |
| 在 production 暫時改設定（`MAILJET_SANDBOX`、關閉檢查）試試看 | 沒有這種選項：信是真的，改設定要有書面理由與回復步驟 |
| 用時間或樣式猜測哪些列是測試資料、依時間刪審計列 | 沒有了：關卡後 production 裡的每一列都視為真人資料；殘留的測試帳號只能用 04 §9.7 的 id 清單清理 |
