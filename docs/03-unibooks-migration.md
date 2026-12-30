# UniBooks 帳號遷移手冊

UniBooks 的帳號搬到 UniAuth，**保留使用者 id**（各表外鍵不動），密碼雜湊格式相容（`pbkdf2_sha256$100000$…`，原樣匯入）。UniCou 在原假設下沒有資料，不遷移（**沒有** UniCou 使用者匯入工具，只有員工角色）；若 UniCou production 其實有真人使用者，在有這個工具並驗證之前，UniCou 不切 `AUTH_BACKEND=uniauth`（見 [04](04-deployment.md) §9.2a）。

## 規則（`api/src/migrate/unibooks.ts`）

| UniBooks | UniAuth |
| --- | --- |
| `id` | 同一個 `id` |
| `email` | 轉小寫；**視為已確認**（待啟用註冊除外；UniBooks 要點信件連結或用 Google 才會建立帳號）；重複或格式錯誤的列列入報告，不匯入 |
| `password_hash` | 原樣 |
| `name`／`first_name`／`last_name` | `given_name`／`family_name` 照搬；`display_name` 由兩者組成（[01](01-schema.md) §2.1），兩者都空才取 `name`，再空則信箱前段 |
| `google_id` | `user_identities(provider='google', subject=google_id)` |
| `passkey_2fa=1` | `passkey_required=0`（passkey 不搬，RP ID 不同）；使用者清單輸出到 `*.passkey-owners.json`，通知他們重新新增後再開啟 |
| `is_active=0` | **一律匯入為 `is_active=1`**（UniBooks 的 0 是「待啟用的註冊」「產品管理員停用」「刪除中」，不是平台鎖定；產品層停權留在產品，見 [08](08-account-boundary.md) §C）。分三種：**待啟用註冊**（`is_active=0`、未停權、無密碼、無 Google、從未登入）→ `email_verified_at`／`activated_at` 為 NULL（UniAuth 視為未確認的自助註冊，14 天沒完成會被清掉），報告 `pending`；**產品停用**（其他 `is_active=0`）→ 匯入為啟用，id 列入報告 `productDisabled`，UniBooks 本地 `is_active=0` 繼續擋；**合併後退役列**（email 為 `merged+<id>@invalid.unibooks`）→ 不匯入，列入報告 `skipped` |
| `is_banned=1`（未刪除） | **轉成 UniAuth 的永久 `ban` 處分**（決定 C7：UniBooks migration `0016` 會刪掉 `is_banned` 欄，所以**匯入必須在 `0016` 之前跑**）。匯入 SQL 在 `users` 列之後加兩句，與 `createSanction` 的寫入一致：`INSERT OR IGNORE INTO account_sanctions`（決定性 id `import-ban-<userId>`、`kind='ban'`、`reason_code='other'`、固定的通用 `public_note`、`internal_note='imported from UniBooks local ban'`、無到期、`created_by='migration'`）與 `UPDATE users SET is_active=0, lock_reason='other', token_version=token_version+1`（只在 `is_active=1` 且該處分仍未解除時執行）。**舊的 `ban_reason` 自由文字完全不讀、不複製**（可能含個資）。插入處分會讓 `standing_version` 加 1，`is_active` 變動再加 1（共 2，與 `createSanction` 相同）。可重跑：不會產生第二筆處分，也不會把已被員工解除的 ban 重新套上。不寫稽核列、不發事件（匯入時沒有人登入、產品尚未接事件）。id 列入報告 `bannedConverted`（只有 id，沒有信箱或原因）。已刪除的列不轉（刪帳本來就結束處分） |
| `role`、通知與地區設定 | **不搬**，留在 UniBooks |
| `deleted_at` | 匿名化後以刪除狀態匯入（保留 id，釋出 email）|
| 條款同意 | 不搬；下次登入時依分層條款重新同意 |
| `avatar_url` | 只收 https，原網址 |
| 產品標記 | 每位使用者一筆 `user_products(unibooks)` |
| 學校驗證三組資料 | 見本文最後一節「學校驗證資料」|

username 不回填（UniBooks 沒有）。

## 步驟

```bash
# 1. 凍結前先演練：匯出 users
wrangler d1 execute <unibooks-db> --remote --json --command "SELECT * FROM users" > users.json

# 2. 產生 SQL 與報告（不寫任何資料庫；有錯誤時結束碼為 1，修正來源資料後重跑）。匯出與匯入都必須在 UniBooks migration 0016（刪 is_banned）之前，否則被停權者的 is_banned 已不存在、會被匯入為啟用
node api/scripts/migrate-unibooks.mjs users.json import.sql

# 3. 先套到本機或預備環境的 UniAuth 驗證登入
psql "$LOCAL_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f import.sql   # 本機 Postgres

# 4. 正式：UniBooks 進入維護模式 → 重新匯出 users（步驟 1–2）→ 套用到正式 UniAuth
psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f import.sql   # Neon 直連字串（未驗證）
```

套用後再做：

1. 把 UniBooks 切到 UniAuth：部署 `uniauth` Worker 後，把 UniBooks 的 `AUTH_BACKEND` 設為 `uniauth`。登入、註冊、忘記密碼、改密碼都由 UniBooks 頁面透過 Service Binding RPC 交給 UniAuth，**不跳轉**；使用者用原本的密碼／Google 登入即可。
2. 寄通知給 `passkey-owners` 清單。
3. 觀察 `audit_events` 的 `auth.login` 與 `auth.login_failed`。
4. 在 UniAuth 為 UniBooks 登記 redirect URI 與 Google audience（`api/wrangler.jsonc` 的 `CLIENT_REDIRECT_URIS`、`CLIENT_GOOGLE_AUDIENCES`）。

回復：匯入是單純 `INSERT`，需要重來時刪除 `user_products`、`user_identities`、`users` 內這批 id 的列再重跑；切換前 UniBooks 仍用自己的登入，不受影響。

## 學校驗證資料（信箱驗證、學生證驗證、宣告的學校）

這三組資料已決定搬進 UniAuth（設計見 [06-school-verification.md](06-school-verification.md)）。**在上面的使用者匯入完成之後**才套用（資料列外鍵指向 `users`、`regions`、`schools`）；UniAuth 的學校主檔須已用 `POST /admin/schools/import` 匯入。

### 規則（`api/src/migrate/unibooks-school.ts`）

| UniBooks | UniAuth | 備註 |
| --- | --- | --- |
| `schools.id`（整數）| `schools.id`（`TW-NTU`）| 以 `region_code`＋`code` 對應；UniAuth 主檔沒有該校 → 衝突，不匯入 |
| `region_verifications` | `school_verifications`，id＝`ub-rv-<原 id>` | `edu_email` 轉小寫；`method` 空值時依有無信箱／學號推導並寫入報告的 `notes`；`is_active=0` 照搬，並標 `revoked_reason='migrated: …'`；`expires_at` 空值維持空（永不過期，沿用 UniBooks 語意）|
| `student_id_verifications` | `student_id_requests`，id 沿用原 UUID | 學號正規化；`pending` 的 `image_key` 改成 `student-ids/<user>/<id>.<ext>` 並列入照片清單；已決定者 UniBooks 已刪圖，`image_key` 為 NULL |
| `user_schools` | `user_schools` | |
| `users.school_prompted_at` | `users.school_prompted_at` | 只在 UniAuth 該欄為空時寫入 |
| 已刪除使用者的列、不在 `users` 匯出內的列 | 不匯入 | 列入 `skipped`，不算衝突 |

**衝突一律列入報告、略過該列、不猜**（結束碼 1，修好來源或決定後重跑）：學校對不上或不在 UniAuth 主檔、列的地區與學校地區不符、同使用者同地區多筆驗證、`edu_email` 重複（轉小寫後）、同使用者同地區多筆 `pending`、同校同學號多筆 `approved`、學號或狀態或日期格式不合法。

所有寫入都是 `INSERT OR IGNORE`（決定性 id），可以重跑；`school_prompted_at` 的 UPDATE 也冪等。

### 步驟

```bash
# 1. 從 UniBooks 匯出（遠端 D1），再從 UniAuth 匯出學校 id
for t in schools users region_verifications student_id_verifications user_schools; do
  wrangler d1 execute <unibooks-db> --remote --json --command "SELECT * FROM $t" > exports/$t.json
done
wrangler d1 execute uniauth --remote --json --command "SELECT id FROM schools" > exports/uniauth-schools.json

# 2. 產生 SQL、報告與照片清單（不寫任何資料庫與 bucket）
node api/scripts/migrate-unibooks-school.mjs exports out
#   out/school-import.sql  out/school-report.json（counts、conflicts、skippedRows、notes）  out/school-photos.json

# 3. 先套到本機或預備環境驗證，再正式套用
psql "$LOCAL_DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f out/school-import.sql
psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f out/school-import.sql
```

`users.json` 要包含 `id`、`deleted_at`、`school_prompted_at`（`SELECT *` 即可）。

### 照片搬運（只有 `pending` 申請有照片）

工具不碰 R2。`out/school-photos.json` 是 `[{requestId, userId, from, to}]`：`from` 是 UniBooks 私有 bucket 的 key，`to` 是 UniAuth `uniauth-student-ids` 的 key（資料列的 `image_key` 已經寫成它）。

```bash
# 逐筆：取下 → 放進 UniAuth bucket → 刪本機暫存（照片屬個資，不要留在本機）
jq -c '.[]' out/school-photos.json | while read -r row; do
  from=$(jq -r .from <<<"$row"); to=$(jq -r .to <<<"$row"); tmp=$(mktemp)
  wrangler r2 object get "<unibooks-private-bucket>/$from" --remote --file "$tmp" &&
  wrangler r2 object put "uniauth-student-ids/$to" --remote --file "$tmp" --content-type "$(file -b --mime-type "$tmp")"
  rm -f "$tmp"
done
```

- 清單為空就不用搬。數量很大時改用 R2 的 S3 相容 API 批次複製。
- 搬完以 `SELECT id FROM student_id_requests WHERE status='pending' AND image_key IS NOT NULL` 對照 bucket 內物件；缺的照片，審核者看不到圖（後台 `hasImage:true` 但讀取 404），請該使用者取消後重傳。
- 切換流程建議：UniBooks 進維護模式 → 重新匯出（第 1 步）→ 套用 SQL → 搬照片 → UniBooks 切到呼叫 UniAuth 的學校 RPC。切換後 UniBooks 的三張舊表不再寫入，保留一個版本期間作為回復依據後再刪。
- 已搬走的資料**不會**寄任何通知信；到期提醒由 UniAuth 每日 cron 依 `expires_at` 重新計算（`expiry_reminded_for` 照搬，所以已提醒過的這一輪不會重寄）。

回復：刪除 `school_verifications`（`id LIKE 'ub-rv-%'`）與清單內的 `student_id_requests`、`user_schools` 對應列，並刪除 bucket 內搬入的物件後重跑；UniBooks 在切換前仍使用自己的舊表，不受影響。

## 員工角色（UniBooks 的 admin／staff、UniCou 的 admin → UniAuth）

管理角色搬進 UniAuth（設計見 [07-admin-roles.md](07-admin-roles.md)）。**在使用者匯入與學校主檔匯入之後**套用（`staff_roles` 外鍵指向 `users`；地區與學校要已存在）。工具不寫資料庫，有衝突結束碼為 1。

### 規則（`api/src/migrate/staff-roles.ts`）

| 來源 | UniAuth 授權 |
| --- | --- |
| UniBooks `role='admin'` | `unibooks_admin`(global) ＋ `student_id_reviewer`(global) |
| UniBooks `role='staff'`＋`staff_managed_regions` | 每個地區：`unibooks_staff`(region) ＋ `student_id_reviewer`(region)。沒有地區 → 不授予（備註）|
| UniCou `admin`＋`admin_scope='platform'` 或 `'super'` | `unicou_admin`(global) |
| UniCou `admin`＋`admin_scope='school'` | `school_owner`(school ＝ `users.school_id` 對到的 `schools.uniauth_id`)；沒有學校、學校沒連到 UniAuth 或不在 UniAuth → 衝突。在該校已有學校角色（owner／IT／academic）的人原樣保留、不授予（備註），工具不升任何人的職 |
| UniAuth 既有的 `unicou_school_admin` | 換成 `school_owner`（先新增、再刪舊列）；在該校已有學校角色者只刪舊列（備註） |

- **不升級**：不會有人變成 `platform_admin`；報告的 `platformAdminCandidates` 列出產品管理員，由人決定。不會自動授予 `verification_manager`、`terms_editor` 等。
- 人的對應：id **且**信箱吻合優先；id 不存在才用信箱（必須唯一）。id 對得上但信箱不同、信箱對到多個帳號、找不到、地區不在 UniAuth → **衝突**，不猜。已停用／停權／刪除的帳號不授予（備註）：產品端的 `is_active=0`／`deleted_at`（UniCou 還有 `is_banned`），以及 UniAuth 端 `is_active=0`（含上面由 UniBooks 本地 ban 轉成的 `ban` 處分）或已刪除。
- `ON CONFLICT DO NOTHING`、決定性 id（`mig-<role>-<scope>-<scope_value>-<userId>`）、`granted_by='migration'`；套完立刻重跑同一份 SQL 不會改變任何東西。

### 步驟

UniAuth 與 UniCou 是 Postgres（Neon），用 `psql` 匯出（直連字串）；UniBooks 仍是 D1。查詢沒有列時 `json_agg` 輸出空行，工具當成空清單。

```bash
mkdir -p exports
# UniBooks（只要有角色的人；不選 is_banned：UniBooks 刪掉了它。被停權的人在 UniAuth 是 ban 處分＝is_active=0，
# 由 uniauth-users.json 排除，所以員工匯入要在使用者匯入之後跑）。沒有要匯 UniBooks 就略過這兩行
wrangler d1 execute <unibooks-db> --remote --json --command "SELECT id, email, role, is_active, deleted_at FROM users WHERE role != 'user'" > exports/unibooks-users.json
wrangler d1 execute <unibooks-db> --remote --json --command "SELECT user_id, region_code FROM staff_managed_regions" > exports/unibooks-staff-regions.json

# UniCou（可省略；沒有檔案就跳過）與 UniAuth。set -e：psql 失敗時留下的空檔不可拿去用
(
  set -e
  out() { psql "$1" -X -Atc "SELECT json_agg(t) FROM ($2) t" > "exports/$3"; }
  out "$UNICOU_URL" "SELECT u.id, u.email, u.role, u.admin_scope, s.uniauth_id AS school_id, u.school_id AS unicou_school_id,
    s.name AS school_name, u.is_active, u.is_banned, u.deleted_at
    FROM users u LEFT JOIN schools s ON s.id = u.school_id WHERE u.role = 'admin'" unicou-users.json
  out "$UNIAUTH_URL" "SELECT id, email, is_active, deleted_at FROM users" uniauth-users.json
  out "$UNIAUTH_URL" "SELECT code FROM regions" uniauth-regions.json
  out "$UNIAUTH_URL" "SELECT id FROM schools" uniauth-schools.json
  out "$UNIAUTH_URL" "SELECT user_id, role, scope_type, scope_value FROM staff_roles" uniauth-staff.json
)

node api/scripts/migrate-staff-roles.mjs exports out      # out/staff-import.sql  out/staff-report.json
# 讀報告（衝突要處理完或逐筆決定）後才套用
psql "$UNIAUTH_URL" -1 -v ON_ERROR_STOP=1 -f out/staff-import.sql
```

報告含 `counts`（`grants`、`people`、`removed`）、`conflicts`、`platformAdminCandidates`、`notes`；沒有 `uniauth-staff.json` 時不看既有角色（備註會寫），已是 IT／academic 的人會多拿到 owner。匯出後、套用前不要改員工角色。套用後用 `GET /admin/staff` 核對；產品切換到 RPC 之前，舊的 `users.role`／`staff_managed_regions` 仍照舊運作。`exports/`、`out/` 含個資，用完刪掉。

