# UniBooks 帳號遷移手冊

UniBooks 的帳號搬到 UniAuth，**保留使用者 id**（各表外鍵不動），密碼雜湊格式相容（`pbkdf2_sha256$100000$…`，原樣匯入）。UniCou 沒有資料，不遷移。

## 規則（`api/src/migrate/unibooks.ts`）

| UniBooks | UniAuth |
| --- | --- |
| `id` | 同一個 `id` |
| `email` | 轉小寫；**視為已確認**（UniBooks 要點信件連結或用 Google 才會建立帳號）；重複或格式錯誤的列列入報告，不匯入 |
| `password_hash` | 原樣 |
| `name`／`first_name`／`last_name` | `display_name` 取 `name`，空則 `first_name last_name`，再空則信箱前段；`given_name`／`family_name` 照搬 |
| `google_id` | `user_identities(provider='google', subject=google_id)` |
| `passkey_2fa=1` | `passkey_required=0`（passkey 不搬，RP ID 不同）；使用者清單輸出到 `*.passkey-owners.json`，通知他們重新新增後再開啟 |
| `is_active=0` | `is_active=0`（帳號層鎖定）|
| `is_banned`、`role`、通知與地區設定 | **不搬**，留在 UniBooks |
| `deleted_at` | 匿名化後以刪除狀態匯入（保留 id，釋出 email）|
| 條款同意 | 不搬；下次登入時依分層條款重新同意 |
| `avatar_url` | 只收 https，原網址 |
| 產品標記 | 每位使用者一筆 `user_products(unibooks)` |

username 不回填（UniBooks 沒有）。

## 步驟

```bash
# 1. 凍結前先演練：匯出 users
wrangler d1 execute <unibooks-db> --remote --json --command "SELECT * FROM users" > users.json

# 2. 產生 SQL 與報告（不寫任何資料庫；有錯誤時結束碼為 1，修正來源資料後重跑）
node api/scripts/migrate-unibooks.mjs users.json import.sql

# 3. 先套到本機或預備環境的 UniAuth 驗證登入
wrangler d1 execute UNIAUTH_DB --local --file import.sql

# 4. 正式：UniBooks 進入維護模式 → 重新匯出 users（步驟 1–2）→ 套用到正式 UniAuth
wrangler d1 execute UNIAUTH_DB --remote --file import.sql
```

套用後再做：

1. 把 UniBooks 切到 UniAuth：部署 `uniauth` Worker 後，把 UniBooks 的 `AUTH_BACKEND` 設為 `uniauth`。登入、註冊、忘記密碼、改密碼都由 UniBooks 頁面透過 Service Binding RPC 交給 UniAuth，**不跳轉**；使用者用原本的密碼／Google 登入即可。
2. 寄通知給 `passkey-owners` 清單。
3. 觀察 `audit_events` 的 `auth.login` 與 `auth.login_failed`。
4. 在 UniAuth 為 UniBooks 登記 `redirect_uris`、`google_audiences`（`PATCH /admin/clients/unibooks`）。

回復：匯入是單純 `INSERT`，需要重來時刪除 `user_products`、`user_identities`、`users` 內這批 id 的列再重跑；切換前 UniBooks 仍用自己的登入，不受影響。
