# UniAuth Schema 設計

> 狀態：設計稿；實作為 Neon Postgres（經 Hyperdrive），2026-12-16 起由 D1 換過來，欄位型別以 `api/src/db/migrations/0001_init.sql` 為準。範圍與決定見 [00-concept.md](00-concept.md)。這裡只定義資料表，API／RPC 介面另文。哪些資料放 UniAuth、哪些放產品，以及哪些不得離開 UniAuth，見 [14-data-ownership.md](14-data-ownership.md)。

## 0. 約定

| 項目 | 規則 |
| --- | --- |
| 時間 | **epoch 毫秒** `INTEGER`（承襲 UniCou `lib/time.ts`）。遷移 UniBooks 時把 ISO 文字轉毫秒 |
| 布林 | `INTEGER` 0／1，加 `CHECK (x IN (0,1))` |
| 主鍵 | 使用者沿用既有 id（UniBooks 匯入時**原值保留**）；新建者用 UUID v7 字串 |
| Email | 一律小寫，`CHECK (email = lower(email))`；唯一索引為 partial：`WHERE deleted_at IS NULL` |
| JSON | `TEXT`，欄位名以 `_json` 結尾，僅用於小型、不查詢的結構 |
| 密碼雜湊 | 單一欄位 `password_hash`，格式 `pbkdf2_sha256$<iter>$<salt>$<hash>`（UniBooks 現行格式）。UniCou 的 `{alg,iter,salt}` 分欄格式因尚未上線，不採用。兩邊目前都是 PBKDF2-SHA256、10 萬次，之後以 `iter` 判斷是否 rehash |
| 命名 | binding `UNIAUTH_*`、資源 `uniauth-*`、Analytics Engine `uniauth_*`；限流 namespace 從 `3001` 起 |
| 軟刪除 | `users.deleted_at`：保留 id 與匿名化後的列（各產品外鍵仍有效），釋出 email／username |
| Migration | `src/db/migrations/0001_init.sql` 起；Drizzle schema 與 SQL 同步，測試（`api/test/schema.test.ts`）比對 `information_schema` 與 `pg_index` |

## 1. 資料表總覽

| 群組 | 表 | 用途 |
| --- | --- | --- |
| 帳號 | `users` | 身分主表 |
| | `user_identities` | Google／Apple／校園 SSO 對應 |
| | `passkeys` | WebAuthn 憑證 |
| | `one_time_tokens` | 重設密碼、改 Email、驗證信 |
| | `user_consents` | 條款同意（分層文件）|
| | `user_products` | 使用者開通了哪些產品 |
| 登入流程 | `clients` | 接入的產品（id、名稱、條款文件；其餘是部署設定，[04](04-deployment.md) §5.1）|
| | `auth_sessions` | UniAuth 自己的 SSO 登入狀態（cookie 對應）|
| | `auth_requests` | authorize 請求暫存（PKCE、state）|
| | `auth_codes` | 單次授權碼 |
| | `webauthn_challenges` | passkey 挑戰 |
| | `link_tokens` | rebind／merge 暫存 |
| 學校 | `regions`、`cities`、`schools` | 共用學校主檔 |
| | `school_sso`、`school_sso_drafts`、`sso_flows` | 校園 OIDC 設定與流程 |
| | `user_schools`、`school_verifications`、`student_id_requests` | 宣告的學校、信箱／學生證驗證結果、學生證申請（[06](06-school-verification.md)）|
| 員工 | `staff_roles`、`staff_invites` | 員工角色與範圍（global／region／school）、學校管理員邀請，見 [07](07-admin-roles.md) |
| 營運 | `audit_events`、`mail_sent`、`platform_settings` | 稽核、寄信去重、設定 |

## 2. 帳號

### 2.1 `users`

```sql
CREATE TABLE users (
  id                TEXT PRIMARY KEY NOT NULL,
  email             TEXT NOT NULL CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  email_verified_at INTEGER,
  password_hash     TEXT,                       -- NULL = 沒有密碼（只用 Google/Apple/SSO/passkey）
  username          TEXT CHECK (username IS NULL OR (length(username) BETWEEN 3 AND 20 AND username = lower(username))),
  username_changed_at INTEGER,                  -- 更換冷卻期用（30 天，設定於 platform_settings）
  display_name      TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 50),  -- 由姓、名推導，不是獨立的名稱（見下）
  given_name        TEXT,
  family_name       TEXT,
  avatar_url        TEXT,                       -- 只收 https；PATCH /me 只收允許清單的主機（過渡期沿用 UniBooks 的 assets.unibooks.app），另由 Google 登入帶入
  show_avatar       INTEGER NOT NULL DEFAULT 1 CHECK (show_avatar IN (0,1,2)), -- 誰看得到大頭貼：0＝本人、2＝好友、1＝所有人（見下）
  locale            TEXT NOT NULL DEFAULT 'zh-TW' CHECK (locale IN ('zh-TW','zh-HK','en')),  -- 0001 只有 zh-TW／en；0008 加入 zh-HK（見下）
  is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),   -- 0 = 有制裁在生效（account_sanctions）或舊式鎖定；見 §2.1.1
  lock_reason       TEXT,   -- 只存生效中處分的原因代碼（列舉值），不含任何員工文字；刪帳時 NULL；內部備註在 account_sanctions.internal_note
  passkey_required  INTEGER NOT NULL DEFAULT 0 CHECK (passkey_required IN (0,1)),  -- 1 = 密碼／學校 SSO 登入後還須通過 passkey（已連結的 Google／Apple 不用）
  is_platform_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_platform_admin IN (0,1)),
  token_version     INTEGER NOT NULL DEFAULT 0 CHECK (token_version >= 0),  -- 改密碼／登出所有裝置 +1
  activated_at      INTEGER,                    -- 預先建立的邀請帳號被認領的時間（承襲 UniCou §6.7）
  invite_expires_at INTEGER,
  last_login_at     INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  deleted_at        INTEGER,
  standing_version  INTEGER NOT NULL DEFAULT 0       -- 每次影響「帳號狀態快照」的寫入由觸發器 +1；只增不減
);
CREATE UNIQUE INDEX ux_users_email    ON users (email)    WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX ux_users_username ON users (username) WHERE username IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX ix_users_invite_expiry   ON users (invite_expires_at) WHERE activated_at IS NULL;
CREATE INDEX ix_users_created         ON users (created_at, id);  -- 0006：管理後台的使用者清單（新到舊、游標分頁，反向掃描）
```

說明：
- **沒有 `is_banned` 欄**：平台層制裁在表 `account_sanctions`（§2.1.1）；`is_active` 是「沒有任何制裁在生效」的具體化旗標。產品內才有效的停權仍由各產品自己存。
- **沒有 `role` 欄**：員工角色在表 `staff_roles`（[07](07-admin-roles.md)）；`is_platform_admin` 是 `platform_admin` 這個角色的存放處（救援用的 SQL 啟動方式），其他角色（地區審核人員、產品管理員…）都在 `staff_roles`。
- **`display_name` 是推導值**：`family_name`／`given_name` 任一有值時，`display_name` 就是兩者組成的名稱（任一含漢字＝「姓名」相連，如「周恭煥」；否則「名 姓」，如 "Ada Lovelace"），最多 50 字元。規則在 `api/src/lib/names.ts`（`displayNameFrom`、`nameColumns`），所有寫入姓名的地方（註冊、確認信、Google／Apple／學校登入的建立、認領與補值、`PATCH /me`、UniBooks 匯入）都經過它。兩者都空時才依序用：提供者或表單給的全名、名冊邀請的名稱、信箱前段。既有資料由 `0005_display_name_from_parts.sql` 以同一規則改寫（漢字範圍＝Unicode Script=Han；`api/test/display-name-migration.test.ts` 比對 SQL 與 TS），名稱有變的列一併提高 `updated_at`（＝`profileVersion`），產品鏡像才會更新；姓、名都空的帳號不動，等下次以提供者登入或本人填寫。
- **`avatar_url` 來自 Google**：每次以 Google 登入，或在帳號中心連結 Google 時，已驗證 ID token 的 `picture` 與現值不同就覆寫（與 UniBooks 相同，也會蓋過匯入的 `assets.unibooks.app` 圖）；token 沒有 `picture` 就不動。解除連結 Google 時，若頭像主機是 `googleusercontent.com` 就清空，其他來源的保留。Apple 與學校不提供頭像，登入時不動它。
- **`show_avatar`**（`0008_show_avatar.sql`，`0013_avatar_visibility.sql` 加入 2；預設 1）：誰看得到大頭貼，由本人在帳號中心選，對所有產品生效。對外的名稱是 `avatarVisibility`：`self`（0）、`everyone`（1）、`friends`（2），對照只寫在 `api/src/lib/avatar.ts`；1 沿用原本開關的「開」，所以既有帳號不必改值，舊版 Worker 遇到 2 也只會當成不顯示。網址一直留在 `avatar_url`；`avatarUrl`（`AuthUser`、`getProfiles`）只有 `everyone` 時才有值，`AuthUser` 另帶 `picture` 與 `avatarVisibility`，要給本人以外的人看之前先依它判斷。之後用 Google 登入會更新照片，不改誰看得到。
- **`avatar_url` 匯入**：UniBooks 現有網址原樣匯入，遷移時不搬檔案；UniBooks 自己的 `show_avatar`（誰看得到）是產品偏好，留在產品；UniAuth 的 `show_avatar` 對所有產品生效。日後要集中到 UniAuth 的 R2 時，新增 `avatar_key` 再逐步轉移。
- **UniBooks 的 `first_name／last_name／name`**：`given_name／family_name` 原值帶入，`display_name` 由兩者組成；兩者都空才用 `name`。
- **邀請帳號**（UniCou 名冊匯入）：由 UniCou 呼叫 `AUTH.createInvite(email, product)` 建立 `activated_at IS NULL` 的列，預設 14 天到期（產品可指定到 180 天並以 `extendInvites` 延長，見 [02](02-rpc-api.md) §3.4），由 Google／Apple／SSO 認領，邏輯沿用 UniCou §6.7，清理 cron 移到 UniAuth。

### 2.1.1 `account_sanctions`、`standing_version` 與觸發器

```sql
CREATE TABLE account_sanctions (
  id            TEXT PRIMARY KEY NOT NULL,
  user_id       TEXT NOT NULL REFERENCES users (id),
  kind          TEXT NOT NULL CHECK (kind IN ('security_lock','ban','suspension')),
  reason_code   TEXT NOT NULL,                 -- 固定代碼（security、tos、spam、harassment…）；security_lock 只能是 security
  public_note   TEXT,                          -- 給當事人看的說明；ban／suspension 必填；security_lock 一律 NULL（固定文案）
  internal_note TEXT,                          -- 只給員工；不出現在 RPC、事件、稽核
  appeal_url    TEXT,                          -- https 申訴聯絡
  starts_at     INTEGER NOT NULL,
  expires_at    INTEGER,                       -- 只有 suspension 有（CHECK：(kind='suspension') = (expires_at IS NOT NULL)）
  created_by    TEXT, created_at INTEGER NOT NULL,
  lifted_at     INTEGER, lifted_by TEXT, lifted_reason TEXT,
  reviewed_at   INTEGER                        -- 0016：永久 ban 最近一次複審（站務至少每 2 年）
);
```

- **生效**＝`lifted_at IS NULL` 且（`expires_at IS NULL` 或尚未到）。到期**不發事件**；以 `expires_at` 過期的列由登入時（惰性）與每日 cron 結算（`is_active` 轉回 1、寫稽核 `admin.sanction_expired`），結束滿 2 年的列每日 cron 刪除（帳號已刪除者：刪帳與結束較晚者之後 1 年）。`reviewed_at BIGINT` 是永久 `ban` 的最近複審時間（NULL＝從未，從 `starts_at` 起算；複審不改 `standing_version`）。**沒有回填**：`0001_init.sql` 是一次建好的全新 schema；`is_active=0` 而沒有任何處分列的帳號，`statusOf` 當作舊式鎖定（`locked`，原因 `security`）。
- **`standing_version`**：版本由 **15 個 `trg_standing_*` 觸發器**遞增（`AFTER UPDATE OF … WHEN` 只在受監看欄位真的改變時觸發；INSERT／DELETE 於 `staff_roles`、`user_schools`、`school_verifications`、`user_consents`、`account_sanctions`、員工的 `passkeys`）。`edu_email`、`student_number`、`expiry_reminded_for`、`last_login_at`、密碼、profile 等**不在**監看欄位內。版本在同一個 statement／batch 內提交，因此任何寫入點（含 SQL 手動修正）都自動帶版本。
- **觸發器是 plpgsql 觸發函式**（`standing_bump_self`、`standing_bump_owner`、`standing_bump_passkey_owner`，都在 `0001_init.sql`）：`ALTER TABLE` 不會丟掉它們，但 `DROP TABLE`／`DROP COLUMN`（被 `UPDATE OF` 或 `WHEN` 引用的欄位）會；`test/standing-version.test.ts` 檢查 11 個 `trg_standing_*` 都在。
- **`users.locale`** 的 CHECK 含 `zh-HK`（Postgres 可直接 `ALTER … DROP/ADD CONSTRAINT`，不需要 D1 時代的換欄位手法）。
- `audit_events` 沒有整張表的 `action` 索引（寫入放大、沒有查詢使用），只有 `auth.login_failed` 的部分索引 `ix_audit_login_failed`，給每日清理用；`ix_audit_target` 只收 `target_id` 非 NULL 的列。`users` 的 `ix_users_unconfirmed` 只收從未確認的自行註冊（migration `0011_audit_partial_indexes.sql`、`0012_users_unconfirmed.sql`）。查詢要用到部分索引，條件的值必須寫成 SQL 常值，不能是參數。

### 2.2 `user_identities`

```sql
CREATE TABLE user_identities (
  provider   TEXT NOT NULL CHECK (provider IN ('google','apple','sso')),
  subject    TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id    TEXT NOT NULL REFERENCES users (id),
  school_id  TEXT REFERENCES schools (id),     -- 只有 provider='sso' 才有
  email      TEXT,                              -- 登入當下供應商回報的 Email
  email_verified INTEGER NOT NULL DEFAULT 0 CHECK (email_verified IN (0,1)),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  school_account TEXT,                          -- 以密碼查核的學校：當初送給學校的帳號（migration 0019）
  PRIMARY KEY (provider, subject)
);
CREATE UNIQUE INDEX ux_identity_user_provider ON user_identities (user_id, provider);
```

- 一個帳號最多一個 Google、一個 Apple、一個校園 SSO（承襲 §22.15）。
- **`sso` 的 subject 要帶學校範圍**：存 `<school_id>:<sub>`（不同學校 IdP 的 `sub` 可能重複）。
- 刪除帳號時整批刪除；`ux_identity_user_provider` 讓「不可移除最後一種登入方式」可在 service 層以 count 檢查。
- UniBooks `users.google_id` 遷成 `provider='google', subject=<sub>`。

### 2.3 `passkeys`

```sql
CREATE TABLE passkeys (
  id           TEXT PRIMARY KEY NOT NULL,       -- credential id (base64url)
  user_id      TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  public_key   TEXT NOT NULL,                   -- COSE (base64url)
  counter      INTEGER NOT NULL DEFAULT 0,
  transports   TEXT,                            -- JSON array
  device_type  TEXT NOT NULL,                   -- singleDevice | multiDevice
  backed_up    INTEGER NOT NULL DEFAULT 0 CHECK (backed_up IN (0,1)),
  aaguid       TEXT,
  name         TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  rp_id        TEXT NOT NULL,                   -- 'cycleuni.com'；保留以便日後遷移或多 RP 並存
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX ix_passkeys_user ON passkeys (user_id);
```

- 合併 UniBooks `passkeys` 與 UniCou `user_passkeys` 欄位。UniBooks 舊 passkey（RP ID `unibooks.app`）**不匯入**（無法在新 RP 使用）。
- 「登入要求 passkey 第二道」（UniBooks `passkey_2fa`）對應 `users.passkey_required`：由 UniAuth 在登入時強制，`amr` 帶 `passkey`；UniCou 的 `session_second_factors`（管理後台第二道）屬各產品 session，留在產品，改為檢查 UniAuth 回傳的 `amr`／`auth_time`。UniBooks 遷移時 `passkey_2fa=1` 的使用者因 passkey 不匯入，**暫時設為 0 並通知重新註冊後再開啟**，避免鎖死。

### 2.4 `one_time_tokens`

```sql
CREATE TABLE one_time_tokens (
  id          TEXT PRIMARY KEY NOT NULL,
  user_id     TEXT NOT NULL REFERENCES users (id),
  purpose     TEXT NOT NULL CHECK (purpose IN ('verify_email','reset_password','email_change','activate_invite')),
  token_hash  TEXT NOT NULL UNIQUE,             -- SHA-256；token 本身不存
  payload     TEXT,                              -- email_change 的新 Email
  expires_at  INTEGER NOT NULL,
  consumed_at INTEGER,
  created_at  INTEGER NOT NULL
);
CREATE INDEX ix_ott_user_purpose ON one_time_tokens (user_id, purpose);
```

單次使用以 `UPDATE … WHERE consumed_at IS NULL` 消耗（承襲 UniBooks）。UniBooks 的 `register`、`edu_verify` 用途：`register` 對應 `verify_email`；`edu_verify`（學校信箱驗證）已搬入 UniAuth，用途 `school_email`（見 [06-school-verification.md](06-school-verification.md)）。

### 2.5 `user_consents`

```sql
CREATE TABLE user_consents (
  user_id     TEXT NOT NULL REFERENCES users (id),
  document    TEXT NOT NULL CHECK (document IN ('cycleuni','unibooks','unicou')),
  version     TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 32),
  accepted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, document, version)
);
```

文件與最新版本放 `platform_settings`（`terms.cycleuni = "2026-12-01"` 等）。產品登入時用 `AUTH.getRequiredConsents(userId, product)` 取得缺少的文件。刪除帳號後保留（使用者列已匿名化）。

### 2.6 `user_products`

```sql
CREATE TABLE user_products (
  user_id     TEXT NOT NULL REFERENCES users (id),
  client_id   TEXT NOT NULL REFERENCES clients (id),
  first_seen_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id)
);
```

用於：刪除帳號時通知各產品、合併時通知各產品、後台查「這個人用過哪些產品」。UniBooks 遷移時全員補一列。

## 3. 登入流程（短效資料）

這些資料短命、高寫入，建議放 **KV 或 Durable Object**，不放資料庫（UniBooks 的 `ChallengeStore` DO 已是同類做法）。這裡列欄位是為了介面一致；實作位置見 §6。

```sql
CREATE TABLE clients (
  id               TEXT PRIMARY KEY NOT NULL,   -- 'unibooks' | 'unicou' | …
  name             TEXT NOT NULL,
  consent_document TEXT NOT NULL,               -- 該產品需要的條款 document
  created_at       INTEGER NOT NULL
);
```

| 暫存 | 欄位 | 存放 | TTL |
| --- | --- | --- | --- |
| `auth_sessions`（`__Secure-ua_sid`，Path=/account）| `sid_hash`、`user_id`、`auth_time`、`amr`（pwd／google／apple／sso／passkey）、`expires_at` | Postgres（需可撤銷、列出裝置）| 30 天，閒置 7 天 |
| `auth_requests` | `request_id`、`client_id`、`redirect_uri`、`state`、`code_challenge`、`nonce`、`return_to` | KV | 10 分鐘 |
| `auth_codes` | `code_hash`、`user_id`、`client_id`、`code_challenge`、`auth_time`、`amr`、`consumed_at` | DO（單次消耗要原子）| 60 秒 |
| `webauthn_challenges` | `id`、`user_id?`、`kind`、`challenge` | DO | 5 分鐘，讀取即刪 |
| `link_tokens` | `rebind`／`merge` 的 token、新舊 `sub`、綁定的 user | KV | 10 分鐘 |
| `sso_flows` | `state_hash`、`school_id`、`nonce`、`code_verifier`、`binding_hash` | KV | 10 分鐘 |

`auth_sessions` 另存 `device_label`、`ip_hash`、`user_agent`（截斷），供帳號中心「登入裝置」列表與撤銷。`student_no` 欄位已不使用（恆為 NULL；0015 清除舊值，08 P1）。刪帳時整列刪除（08 P2）。

## 4. 學校主檔

```sql
CREATE TABLE regions (
  code         TEXT PRIMARY KEY NOT NULL,        -- 'TW' | 'HK'
  name         TEXT NOT NULL,
  translations TEXT NOT NULL DEFAULT '{}',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  is_active    INTEGER NOT NULL DEFAULT 1
);
```

`regions` 只放**識別資訊**（代碼、名稱、翻譯）。UniBooks 的 `default_currency／default_language／timezone／search_engines／edu_email_suffix` 是交易設定，**留在 UniBooks 的 `regions` 擴充表**。

```sql
CREATE TABLE cities (
  region_code  TEXT NOT NULL REFERENCES regions (code),
  code         TEXT NOT NULL,                    -- ISO 3166-2，如 'TPE'
  name         TEXT NOT NULL,
  translations TEXT NOT NULL DEFAULT '{}',
  sort_order   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (region_code, code)
);

CREATE TABLE schools (
  id            TEXT PRIMARY KEY NOT NULL,       -- '<region>-<code>'，如 'TW-NTU'，不可改
  region_code   TEXT NOT NULL REFERENCES regions (code),
  code          TEXT NOT NULL,
  name          TEXT NOT NULL,                   -- 英文正式名
  translations  TEXT NOT NULL DEFAULT '{}',      -- {"zh-TW":{"name":…}}
  email_domain  TEXT NOT NULL UNIQUE,            -- 主網域，全域唯一
  email_domains TEXT NOT NULL DEFAULT '[]',      -- 其他可接受網域
  student_email_domain TEXT NOT NULL DEFAULT '', -- 學生最常用網域
  google_domains TEXT NOT NULL DEFAULT '[]',     -- 其中屬 Google Workspace 者
  city_code     TEXT,
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  version       INTEGER NOT NULL DEFAULT 1,      -- 每次異動 +1，供產品快取失效
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (region_code, code),
  CHECK (id = region_code || '-' || code),
  FOREIGN KEY (region_code, city_code) REFERENCES cities (region_code, code)
);
CREATE TABLE school_domains (                    -- 供 matchByEmail 單次查詢
  domain    TEXT PRIMARY KEY NOT NULL,           -- 小寫、無 @
  school_id TEXT NOT NULL REFERENCES schools (id) ON DELETE CASCADE
);
```

- `school_domains` 由 `email_domain` + `email_domains` 展開維護，**同一網域只能屬於一所學校**（UniBooks 現行也是全域唯一），匯入時衝突即拒絕。
- `student_email_domain`、`google_domains` 保留在主檔（UniBooks 的學校信箱驗證與 UI 提示需要）；若日後只有 UniBooks 用，可再移回產品擴充。

```sql
CREATE TABLE school_sso (
  school_id              TEXT PRIMARY KEY NOT NULL REFERENCES schools (id),
  enabled                INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
  button_label           TEXT CHECK (button_label IS NULL OR length(button_label) BETWEEN 1 AND 40),
  issuer                 TEXT,
  authorization_endpoint TEXT NOT NULL,
  token_endpoint         TEXT NOT NULL,
  userinfo_endpoint      TEXT,
  jwks_uri               TEXT,
  client_id              TEXT NOT NULL,
  client_secret_sealed   TEXT,                   -- 以 UniAuth 的 SECRET_KEY 衍生金鑰加密
  scopes                 TEXT NOT NULL DEFAULT 'openid email profile',
  claims_json            TEXT NOT NULL DEFAULT '{}',   -- IdP claim → 學號、身分別等
  email_domains_json     TEXT NOT NULL DEFAULT '[]',
  updated_at             INTEGER NOT NULL,
  updated_by             TEXT,
  way                    TEXT NOT NULL DEFAULT 'redirect',  -- 'redirect' 或 'password'（migration 0019，18）
  password_json          TEXT                    -- 查核密碼的方式與欄位
);
```

欄位承襲 UniCou `school_sso`，只改 `school_id` 型別為主檔的 TEXT id。

```sql
CREATE TABLE school_sso_drafts (                 -- 學校改了信任欄位、等平台核准（migration 0018_school_sso_drafts.sql，07 §15）
  school_id            TEXT PRIMARY KEY NOT NULL REFERENCES schools (id),
  settings_json        TEXT NOT NULL,            -- 只有信任欄位（issuer、四個端點、clientId、scopes、claims、emailDomains）與 keepSecret
  client_secret_sealed TEXT,                     -- 草稿自己的密鑰；keepSecret 時為 NULL，沿用現行密鑰
  version              BIGINT NOT NULL,          -- 只增不重用（毫秒時間戳起跳），核准時比對
  created_by           TEXT,                     -- 帳號 id，不設外鍵
  created_at           BIGINT NOT NULL
);
```

沒有核准過設定的學校沒有 `school_sso` 列，所以草稿另開一張表。

## 5. 營運

```sql
CREATE TABLE audit_events (
  id         TEXT PRIMARY KEY NOT NULL,
  at         INTEGER NOT NULL,
  actor_id   TEXT,                               -- 可能是系統或匿名
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('user','admin','system','client')),
  client_id  TEXT,
  action     TEXT NOT NULL,                      -- 'auth.login'、'identity.link'、'account.merge'…
  target_id  TEXT,
  ip_hash    TEXT,
  detail_json TEXT,
  school_id  TEXT                                -- 動作所在的學校（migration 0016_audit_school.sql）
);
CREATE INDEX ix_audit_school ON audit_events (school_id, at) WHERE school_id IS NOT NULL;  -- 學校管理員讀自己的稽核（07 §12）
CREATE INDEX ix_audit_actor  ON audit_events (actor_id, at);
CREATE INDEX ix_audit_action ON audit_events (action, at);

CREATE TABLE mail_sent (                         -- Queue 重送去重（承襲 UniBooks email_sent）
  message_id TEXT PRIMARY KEY NOT NULL,
  sent_at    INTEGER NOT NULL
);

CREATE TABLE platform_settings (
  key        TEXT PRIMARY KEY NOT NULL,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

CREATE TABLE staff_invites (                     -- 學校管理員邀請（migration 0017_staff_invites.sql，07 §14）
  id          TEXT PRIMARY KEY NOT NULL,
  email       TEXT NOT NULL,                     -- 正規化後的地址
  role        TEXT NOT NULL,
  school_id   TEXT NOT NULL REFERENCES schools (id),
  token_hash  TEXT NOT NULL,                     -- 只存 SHA-256
  invited_by  TEXT,                              -- 兩個帳號 id 都不設外鍵，不擋刪帳
  created_at  INTEGER NOT NULL,
  sent_at     INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,                  -- sent_at + 7 天
  accepted_at INTEGER,
  accepted_by TEXT
);
CREATE UNIQUE INDEX ux_staff_invites_open ON staff_invites (email, school_id, role) WHERE accepted_at IS NULL;
CREATE INDEX ix_staff_invites_school ON staff_invites (school_id) WHERE accepted_at IS NULL;
```

- 稽核 `detail_json` **不放密碼、token、完整 IP**；`ip_hash` 以每週輪替的鹽雜湊（docs/13）。
- 登入成功／失敗的活躍度另寫 Analytics Engine（`uniauth_activity`），不進資料庫。

## 6. 實作位置建議

| 資料 | 存放 | 原因 |
| --- | --- | --- |
| `users`、`user_*`、`passkeys`、`schools` 等持久資料 | Neon Postgres（Hyperdrive `UNIAUTH_DB`） | 需要關聯與查詢 |
| `auth_sessions` | Postgres | 要列出、撤銷 |
| `auth_codes`、`webauthn_challenges`、限流計數 | Durable Object | 單次消耗、原子 |
| `auth_requests`、`link_tokens`、`sso_flows`、學校快取版本 | KV | 短效、讀多 |
| 活躍度統計 | Analytics Engine | 只寫事件 |

## 7. 與現有資料的對應與遷移

| 來源 | 目標 | 轉換 |
| --- | --- | --- |
| UniBooks `users` | `users` | 保留 `id`；`email_verified_at`：已綁 Google 者填 `created_at`；其餘（密碼註冊）填 NULL，下次登入以信件補驗。補驗前不影響登入，但不得用該 Email 做自動帳號連結；`avatar_url` 原樣；ISO→毫秒；`passkey_2fa` 見 §2.3 |
| UniBooks `users.google_id` | `user_identities` | `provider='google'` |
| UniBooks `users.is_banned`（0016 刪除）／`ban_reason` | **轉成 UniAuth `account_sanctions` 的 `ban`**（`is_banned=1` 的人；`ban_reason` 文字不複製），之後 UniBooks 欄位刪除 | 匯入（03、決定 C7） |
| UniBooks `users.role／notify_*／site_*` | **留在 UniBooks**，不進 UniAuth | — |
| UniBooks `passkeys` | 不匯入 | RP ID 不同；使用者需重新註冊 |
| UniBooks `refresh_tokens` | 不匯入 | 產品本地 session 照舊 |
| UniBooks `one_time_tokens` | 不匯入 | 到期即失效，遷移時清空 |
| UniBooks `schools／cities` | `schools／cities`＋UniBooks 擴充表的 `auth_school_id` | 以 `region_code+code` 對應；`email_domain` 衝突時停止並人工處理 |
| UniBooks `user_schools`、`region_verifications`、`student_id_verifications` | `user_schools`、`school_verifications`、`student_id_requests`（migration `0009`）| 已決定搬入 UniAuth；整數學校 id 以 `region_code+code` 對應為主檔 id；待審申請的圖片搬 R2；見 [06-school-verification.md](06-school-verification.md) §10 與 [03](03-unibooks-migration.md) |
| UniCou（未部署） | 直接採用 | 無資料要遷移 |

## 8. schema 層決定（已採用建議，可再改）

| 項目 | 決定 |
| --- | --- |
| `passkey_required` | 升為 `users` 欄位，由 UniAuth 強制（§2.3）；遷移時暫設 0 |
| `email_verified_at` 補值 | Google 綁定者視為已驗證；其餘登入時補驗，補驗前不做 Email 自動連結（§7） |
| `auth_sessions` | 放 Postgres（要列出與撤銷）；寫入量成問題再評估 DO |
| 頭像 | 過渡期存 `avatar_url`，遷移不搬檔；日後再加 `avatar_key` |
| username 冷卻期 | 加 `users.username_changed_at`，預設 30 天，值放 `platform_settings`（`username.cooldown_days`）；首次設定不受限 |
| 保留字清單 | 放程式內（沿用 UniCou `RESERVED_USERNAMES`，加 `account`、`cycleuni`），不放資料庫，避免管理後台誤刪 |
