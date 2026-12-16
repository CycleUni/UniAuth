# Standing 鏡像同步：產品請求路徑零 UniAuth RPC 的完整設計

> 狀態：**UniAuth 端（U1–U5）已實作並有測試**（`api/`，2026-12-11；實作與驗證結果見 §15）；UniBooks、UniCou 端尚未實作。 這份文件把 [09-performance.md](09-performance.md) §5 的選項 C（本地投影）與 [08-account-boundary.md](08-account-boundary.md) 的員工／平台處分決定落成可實作的設計。
> 讀碼範圍（已逐一讀過）：UniAuth `api/src/services/{events,sessions,staff,admin,consents,authorize,passkeys,school-verification,school-review}.ts`、`rpc/{index,types}.ts`、`db/migrations/0001,0007,0009,0010`；UniBooks `server/src/services/accounts/{uniauthStanding,staffAuthority,schoolData,tokens}.ts`、`middleware/auth.ts`、`queues/uniauthEvents.ts`、`lib/uniauth.ts`、`db/schema.ts`；UniCou `api/src/middleware/auth.ts`、`queues/uniauthEvents.ts`、`services/accounts/users.ts`、`db/schema.ts`。標「未驗證」的是沒有實際跑過的判斷。
> **2026-12-16：UniAuth 已從 D1 換成 Neon Postgres（經 Hyperdrive）。** 下文的「D1 往返」改讀作「資料庫往返」，次數不變：`runBatch` 把整批（BEGIN…COMMIT）在同一個連線上一次送出，仍是 1 次往返；觸發器改成 plpgsql；§15 的驗證已改在本機 Postgres 16 上跑（`api/test/postgres-batch.test.ts`、`standing-version.test.ts`）。
> 名詞：**standing**＝一個人在 UniAuth 眼中的「現況」：帳號狀態（正常／鎖定／已刪除）與處分、該產品的員工權限、條款同意、學校狀態、`tokenVersion`。**鏡像**＝產品把 standing 存在自己 `users` 列的欄位。

## 0. 決定（Claude 代為決定，使用者可推翻）

> 以下皆為 **decided by Claude on 2026-12-11, user may override**。判準：低負載（最少 Worker 呼叫與 D1 往返），其次不犧牲安全。

| # | 決定 | 一行理由 |
| --- | --- | --- |
| S1 | **每個事件都帶「該產品視角的完整 standing 快照」＋`standingVersion`**，消費端不再為事件打任何 RPC | 只帶部分狀態的事件配上版本號會在亂序時丟資料（§2-a）；完整快照讓「版本較大者勝」成立，也讓消費端 0 RPC |
| S2 | 版本號 `users.standing_version`（整數，單調）由 **SQLite trigger** 在寫入的同一個語句／batch 內遞增 | trigger 不可能被漏掉；每次只多 1 列寫入，且發生在稀有動作上 |
| S3 | 條款改版 **不**遞增任何人的 `standing_version`（那是 N 列寫入）。全域「現行版本」放在 `consent.changed` 事件（帶 `publishedAt` 當順序鍵）與每次 `getStanding` 回應；使用者只在**自己接受時**才遞增 | 與「最少寫入」衝突的唯一一項被偏離，原因見 §2-b；這偏離了委託清單的「consent publish affecting the user」 |
| S4 | 事件型別依**狀態轉移**挑一個發送：`account.locked`（ok→locked）、`account.unlocked`（locked→ok）、`sanction.created`／`sanction.lifted`（仍鎖定中的增減）、`standing.changed`（其餘，如 passkey 休眠變化）；既有 `staff.changed`、`school.*`、`account.deleted` 保留並**同樣帶快照** | 一個動作只發一則（不是兩則）；舊型別名保留，舊消費端忽略多出欄位，可漸進上線 |
| S5 | 到期的 `suspension` **不發事件**：快照帶 `restriction.expiresAt`，產品以本地時間判斷；UniAuth 惰性／cron 解除 `is_active` 時只遞增版本 | 與委託決定一致；省一則事件，且避免到期時刻的事件風暴 |
| S6 | 產品重驗的**唯一**入口是 `getStanding`：**refresh-token 輪替時必打 1 次**，以及鏡像列「不存在或 `ua_checked_at` 超過 `STANDING_MAX_AGE`（30 分鐘）」時打 1 次（isolate 內 single-flight）。請求路徑平常 0 次 | access token 壽命 15 分鐘（UniBooks `lib/jwt.ts` `TOKEN_LIFETIMES.access='15m'`、UniCou `POLICY.ACCESS_TTL`），所以 refresh 每活躍使用者約每 15 分鐘一次，天然就是重驗節拍 |
| S7 | 停機寬限 `STANDING_GRACE`＝**6 小時**（與 [02-rpc-api.md](02-rpc-api.md) §3.2 `CHECK_GRACE` 一致）。6 小時內 refresh 照常輪替（fail open）；超過 6 小時沒有任何一次成功重驗：**拒絕 refresh，使用者要重新登入**（UniCou、UniBooks 現行做法，2026-12-14 決定），員工權限也隨之歸零；已知的鎖定**絕不因為失敗或過期而解除**（只會因它自己的 `expiresAt` 或新快照而結束） | fail open 有上限：與 [02-rpc-api.md](02-rpc-api.md) §3.2 一致，避免 UniAuth 長時間故障時，已在 UniAuth 鎖定或全部登出的 session 一直續用；代價是故障超過 6 小時的使用者要重新登入（新登入仍需 UniAuth 正常） |
| S8 | 條款「過期」的判斷在**本地**：`ua_terms`（本人已接受版本）對照 `ua_state.terms`（現行版本）。本地判定為過期時，**先以 `getStanding` 確認一次再擋**（避免使用者在 UniAuth 帳號中心接受後，產品仍擋）；本地判定為正常則不問 | 條款改版後尚未接受的人必然被擋在條款頁，那幾個請求才多 1 次 RPC；其餘 0 次 |
| S9 | 改變 standing 的 RPC（`acceptConsents`、`declareSchool`、校園信箱／學生證／解除綁定、passkey 註冊）**把新的 standing 快照放在回應裡**（write-through），產品用同一個版本閘門寫入 | 否則「接受條款後要等事件才解鎖」；回應多帶一份快照只需多 1 次 UniAuth D1 往返（寫入動作本來就稀少）|
| S10 | `school_rev`（[09](09-performance.md) T13／T14）**併入 `standing_version`**，不另設 | 同一個機制涵蓋；少一份 schema 與一組測試 |
| S11 | 員工的 passkey：員工權限在「沒有任何 passkey」時**休眠**（`staff.dormant=true`，roles 為空）；有 passkey 的員工帳號強制 `passkey_required=1`，不可關閉、不可刪最後一把 | 不會「授角色→登入不了」；規則只在 UniAuth 登入端執行一次（[08](08-account-boundary.md) 決定 A1／A2）|
| S12 | 遷移編號一次定案：UniAuth `0011_standing_version`、`0012_account_sanctions`、`0013_audit_index`（原 [09](09-performance.md) 的 0011 audit 索引）；UniBooks `0015_ua_standing`；UniCou `0003_ua_standing` | 兩份舊文件各自宣稱 `0011`（sanctions 與 audit 索引）與 `0012`（`school_rev`）會撞號，這裡統一 |

## 1. 目標與不變量

1. **請求路徑零 UniAuth RPC**（穩態）：已驗證請求只讀產品自己的 `users` 列（本來就要讀）。
2. **每個動作一則事件、每則事件自足**：消費端 0 RPC、0 KV（冪等，不需 eventId 去重）。
3. **只前進不倒退**：任何來源（事件、RPC 回應、登入結果）的快照只在版本不小於鏡像版本時才套用。
4. **任何來源遺失都有兜底**：事件遺失 → 下一次 refresh 的 `getStanding`；`getStanding` 失敗 → 沿用鏡像到寬限期。
5. **每產品只看見自己的角色**（`unibooks_*` 不會出現在 UniCou 的快照）。
6. **`internal_note` 永遠不進快照、事件、RPC**（[08](08-account-boundary.md) §C.3）。

## 2. 要解決的四個問題

### (a) 順序：Queue 是 at-least-once 且無序

*問題*：若事件只帶「這次改了什麼」，`account.locked`（v5）與 `staff.changed`（v6）亂序到達時，消費端先套 v6，再收到 v5 因為「版本較舊」被丟，鎖定就遺失了。

*解法*：

1. 每個使用者一個單調的 `users.standing_version`，在任何影響 standing 的寫入**同一個 batch**內遞增（§3.2，用 trigger）。
2. **事件自帶完整快照，且快照與版本在同一個 `db.batch` 讀出**（D1 的 `batch()` 是單一交易；現有程式 `school-review.ts` 的批准流程已使用 batch 回傳值，故回傳各語句結果是確定的；「讀取不會與其他寫入交錯」依 D1 文件的交易語意，**未在本專案實測**）。所以任何一則事件都是「版本 N 時的整體狀態」，後到的 v5 不會帶來 v6 沒有的資訊——v6 的快照已包含 v5 的鎖定。
3. 消費端只在 `event.version > mirror.version` 時整份覆蓋（§7.1）；重複事件、亂序事件、outbox 重送的舊事件都因版本不大於而成為 no-op。
4. 例外只有 `tokenVersion`：它是單調整數，用 `MAX()` 套用，不受 standing 版本閘門影響（密碼變更不遞增 `standing_version`，見 §3.2）。

### (b) `account.unlocked` 與 `sanction.*`

現況：`unlockUser` 沒有事件（`services/admin.ts:97-109` 只有單一 `UPDATE` 與 audit）。新增事件與型別見 §6；全部帶快照，所以「解鎖」本身也是自足的。

### (c) 遺失事件

三道兜底，由快到慢：(1) outbox 重送（2026-12-16 起由 `OutboxRetry` DO alarm 退避重送、每日 cron 兜底，最長 7 天，同 eventId）；(2) refresh 時 `getStanding`（≤15 分鐘）；(3) 請求路徑的 `STANDING_MAX_AGE`（30 分鐘，只處理「從沒同步過」與「refresh 沒走到」的列）。因此**最壞的撤銷延遲**＝一個 access token 的壽命（15 分鐘），與事件完全遺失無關。

### (d) 條款改版怎麼判斷

見 S3／S8。重點：條款「現行版本」是平台全域值，鏡像在產品的 `ua_state` 表（1 列）；使用者「已接受版本」在 `users.ua_terms`。兩者在 `resolveUser` 的**同一條 SQL** 讀出（純量子查詢，不多一次往返）。版本字串（如 `v2a`）不保證可排序，所以**只比對相等**；全域值的更新順序用 `publishedAt`（毫秒）當順序鍵，晚到的舊 `consent.changed` 不會把新版本蓋回去。

## 3. 資料模型

### 3.1 UniAuth `0011_standing_version.sql`

```sql
-- 每個影響 standing 的寫入都讓它 +1（trigger，見下）。單調；不因密碼變更而 +1（tokenVersion 用 MAX 套用）。
ALTER TABLE users ADD COLUMN standing_version INTEGER NOT NULL DEFAULT 0 CHECK (standing_version >= 0);

-- users 自身：鎖定／刪除／平台管理員／passkey_required／「已詢問學校」。WHEN 只在值真的變了才算（COALESCE 的 no-op 更新不遞增）。
CREATE TRIGGER trg_standing_users AFTER UPDATE OF is_active, deleted_at, is_platform_admin, passkey_required, school_prompted_at ON users
WHEN OLD.is_active IS NOT NEW.is_active OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.is_platform_admin IS NOT NEW.is_platform_admin
  OR OLD.passkey_required IS NOT NEW.passkey_required OR OLD.school_prompted_at IS NOT NEW.school_prompted_at
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.id; END;

-- 員工角色（只有 INSERT／DELETE，沒有 UPDATE，見 services/staff.ts: grantRole／revokeGrant／staffPurgeStatements）
CREATE TRIGGER trg_standing_staff_ins AFTER INSERT ON staff_roles
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_staff_del AFTER DELETE ON staff_roles
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id; END;

-- 學校：宣告、驗證。`expiry_reminded_for` 之類的簿記欄位不算（所以 UPDATE 只列影響快照的欄位）。
CREATE TRIGGER trg_standing_us_ins AFTER INSERT ON user_schools
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_us_upd AFTER UPDATE ON user_schools
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id IN (OLD.user_id, NEW.user_id); END;  -- merge 會改 user_id
CREATE TRIGGER trg_standing_us_del AFTER DELETE ON user_schools
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id; END;
CREATE TRIGGER trg_standing_sv_ins AFTER INSERT ON school_verifications
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;
CREATE TRIGGER trg_standing_sv_upd AFTER UPDATE OF user_id, school_id, edu_email, method, student_number, verified_at, last_reverified_at, expires_at, is_active ON school_verifications
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id IN (OLD.user_id, NEW.user_id); END;
CREATE TRIGGER trg_standing_sv_del AFTER DELETE ON school_verifications
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = OLD.user_id; END;

-- 條款：只有「這個人自己接受」才算（INSERT OR IGNORE 沒插入就不觸發；merge 複製同意紀錄會逐列觸發，無妨）
CREATE TRIGGER trg_standing_consent AFTER INSERT ON user_consents
BEGIN UPDATE users SET standing_version = standing_version + 1 WHERE id = NEW.user_id; END;

-- passkey：只對持有員工角色的人有意義（休眠與否取決於「有沒有 passkey」）。其他人不遞增，避免一般使用者每註冊一把 passkey 就多一次寫入。
CREATE TRIGGER trg_standing_passkey_ins AFTER INSERT ON passkeys
BEGIN UPDATE users SET standing_version = standing_version + 1
  WHERE id = NEW.user_id AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles WHERE user_id = NEW.user_id)); END;
CREATE TRIGGER trg_standing_passkey_del AFTER DELETE ON passkeys
BEGIN UPDATE users SET standing_version = standing_version + 1
  WHERE id = OLD.user_id AND (is_platform_admin = 1 OR EXISTS (SELECT 1 FROM staff_roles WHERE user_id = OLD.user_id)); END;
```

- **為什麼用 trigger 而不是在每個程式位置手動 `+1`**：要遞增的寫入點散在 `admin.ts`（lock／unlock）、`staff.ts`（grant／revoke／purge）、`school-verification.ts`（宣告、驗證、解除綁定、`stampPrompted`）、`school-review.ts`（批准、撤銷、`schoolPurgeStatements`）、`merge.ts`（搬 `user_schools`、複製同意）、`profile.ts`（刪除）、`passkeys.ts`、`consents.ts`，漏一個就是「看不到更新」。trigger 與寫入同一個語句、同一個交易，**不可能忘記**，也不改任何既有寫入程式。代價：一個 batch 內多次寫入會遞增多次（版本跳號，無妨：只要求單調）、每次多 1 列 `users` 寫入（發生在稀有動作上；`getStanding` 這類讀取不受影響）。
- **未驗證**：D1 對 `CREATE TRIGGER`（含 `AFTER UPDATE OF … WHEN`、trigger 內更新同一張表）的支援與遞迴行為。miniflare 跑真實 SQLite 所以測試會過，但**正式 D1 必須先在 production D1 的副本（04 §9.2）套用並跑 §10 的測試，再對 production 套用**。若 D1 不接受，退路是在上述各寫入點的 batch 內加入一個共用的 `bumpStanding(env, userId)` 語句（`services/standing.ts` 匯出）並用 §10 的「寫入點盤點測試」鎖住。
- **`token_version`** 不觸發遞增：密碼變更、全部登出、鎖定都會改它（`profile.ts:207,254,412`、`users.ts:106`、`admin.ts:83,101`、刪除與合併），但 `tokenVersion` 隨快照一起送、以 `MAX` 套用；密碼變更沒有事件，產品在下一次 refresh 的 `getStanding` 看到。
- 回填：新欄位預設 0，所有人從 0 開始，不需資料遷移。`0012_account_sanctions` 的 trigger 見 [08](08-account-boundary.md)：`AFTER INSERT` 與 `AFTER UPDATE OF lifted_at, expires_at ON account_sanctions` 同樣遞增 `NEW.user_id`。

### 3.2 UniBooks `server/src/db/migrations/0015_ua_standing.sql`（Drizzle；下一號依現有 `0014_organization_translations.sql` 推得）

```sql
ALTER TABLE users ADD COLUMN ua_version INTEGER;            -- NULL = 從未同步；套用閘門的比較對象
ALTER TABLE users ADD COLUMN ua_checked_at INTEGER;         -- 最後一次「成功的 RPC 重驗」（ms）。事件不更新它：事件不能證明沒漏別的
ALTER TABLE users ADD COLUMN ua_status TEXT;                -- 'ok' | 'locked' | 'deleted'
ALTER TABLE users ADD COLUMN ua_restricted_until INTEGER;   -- locked 且有期限時的到期（ms）；NULL＝無期限（或未鎖定）
ALTER TABLE users ADD COLUMN ua_restriction TEXT;           -- JSON {kind,reasonCode,publicNote,expiresAt,appealUrl}，給使用者看
ALTER TABLE users ADD COLUMN ua_staff TEXT;                 -- JSON 該產品的 {roles,permissions,dormant}（getStaffScopes 同形）
ALTER TABLE users ADD COLUMN ua_terms TEXT;                 -- JSON {cycleuni:"3",unibooks:"2"}：本人已接受的版本（沒接受＝null）
ALTER TABLE users ADD COLUMN ua_token_version INTEGER;      -- UniAuth tokenVersion（只增不減）
-- school_prompted_at 與 region_verifications／user_schools 是既有的學校鏡像，沿用（schoolData.ts）。

CREATE TABLE ua_state (                                       -- 平台全域值的鏡像（目前只有條款現行版本）
  key        TEXT PRIMARY KEY NOT NULL,                       -- 'terms'
  value      TEXT NOT NULL,                                   -- JSON {"cycleuni":{"version":"3","publishedAt":1760000000000},"unibooks":{...}}
  updated_at INTEGER NOT NULL
);
```

`schema.ts` 對應加欄位（`uaVersion`、`uaCheckedAt`、`uaStatus`、`uaRestrictedUntil`、`uaRestriction`、`uaStaff`、`uaTerms`、`uaTokenVersion`）與 `uaState` 表。**既有的 `isActive`／`isBanned`／`role` 不動**：產品本地停權仍是它自己的欄位（[08](08-account-boundary.md) 的「聯集」規則）；uniauth 模式下 `role` 欄位本來就被忽略。UniBooks 把 `users.updated_at`、`last_login_at` 等存成 ISO 字串，而 ua_* 時間欄位一律用毫秒整數，**這是刻意的**（直接與 UniAuth 的時間比較，不經字串轉換）。

### 3.3 UniCou `api/src/db/migrations/0003_ua_standing.sql`

同 3.2 的 8 個欄位與 `ua_state`（時間欄位同為毫秒整數，UniCou 的 `users` 本來就用整數時間）。UniCou 已有 `token_version`（本地、改它會使所有 access token 立即失效，`middleware/auth.ts` 每請求比對 `claims.tv`），**命名為 `ua_token_version` 以免混淆**；UniCou 的 `users.role`／`admin_scope`／`school_id` 在 uniauth 模式改由 `ua_staff` 推導（§9）。UniCou 目前**不**呼叫任何 standing RPC（`api/src` 內只有 `lib/uniauth.ts` 型別宣告），所以這是新接線而不是替換。

## 4. 型別與 payload（精確形狀）

放在 UniAuth `api/src/rpc/types.ts`（產品以 type-only import）：

```ts
export type ConsentDocument = 'cycleuni' | 'unibooks' | 'unicou';
export interface Scope { global: boolean; regions: string[]; schools: string[] }

export interface Restriction {
  kind: 'security_lock' | 'ban' | 'suspension';
  reasonCode: string;
  /** security_lock 一律 null（固定通用文字，08 §C.3）。絕不含 internal_note。 */
  publicNote: string | null;
  /** suspension 必有；其他可有。產品以本地時間判斷是否已過期。 */
  expiresAt: number | null;
  appealUrl: string | null;
}

/** 一個人在 UniAuth 的現況，**已依接收產品過濾**。事件與 RPC 共用同一形狀。 */
export interface Standing {
  userId: string;
  /** users.standing_version：套用閘門。 */
  version: number;
  /** 讀取時的 UniAuth 時鐘（ms）。 */
  readAt: number;
  status: 'ok' | 'locked' | 'deleted' | 'not_found';
  /** 只增不減；套用時用 MAX。 */
  tokenVersion: number;
  /** status==='locked' 時必有（舊式鎖定沒有 sanction 列時合成 security_lock／reasonCode 'security'）；否則 null。 */
  restriction: Restriction | null;
  /** 只含該產品的角色。locked／deleted 時 roles 為空。dormant＝持有角色但沒有任何 passkey（權力休眠）。 */
  staff: {
    roles: { role: string; scopeType: 'global' | 'region' | 'school'; scopeValue: string }[];
    permissions: Record<string, Scope>;
    dormant: boolean;
  };
  terms: {
    /** 該產品需要的兩份文件：本人已接受的版本，沒接受過＝null。 */
    accepted: Partial<Record<ConsentDocument, string | null>>;
    /** 同兩份文件的現行版本與發布時間（順序鍵）。 */
    current: Partial<Record<ConsentDocument, { version: string; publishedAt: number }>>;
  };
  /** 學校鏡像需要的部分（不含學生證申請：那些仍即時讀 getSchoolStatus）。locked／deleted 時為空。 */
  school: {
    promptedAt: number | null;
    declared: { regionCode: string; schoolId: string; updatedAt: number }[];
    verifications: SchoolVerificationView[]; // 沿用 services/school-verification.ts: toVerification 的輸出形狀
  };
}

/** getStanding 與所有「登入成功」結果多帶 `user`（個資＋profileVersion，供鏡像顯示名稱／頭像；事件不帶）。 */
export interface StandingResult extends Standing { user?: AuthUser }
```

**事件**（`services/events.ts`，`AuthEventMessage = AuthEvent & { eventId: string; at: number }` 不變）：

```ts
type WithStanding = { userId: string; standing: Standing };          // standing.version 即事件版本
type AuthEvent =
  | ({ type: 'account.locked' } & WithStanding)                       // ok → locked（任何 kind）
  | ({ type: 'account.unlocked' } & WithStanding)                     // locked → ok（解除，或所有處分都結束）
  | ({ type: 'sanction.created'; sanctionId: string; kind: Restriction['kind'] } & WithStanding)   // 已鎖定中又加一筆
  | ({ type: 'sanction.lifted'; sanctionId: string } & WithStanding)                               // 仍有其他生效處分
  | ({ type: 'standing.changed'; reason: 'passkey' | 'resync' } & WithStanding)
  | ({ type: 'staff.changed'; product: 'unibooks' | 'unicou' } & WithStanding)   // 只送該產品（不看 user_products）
  | ({ type: 'school.verified' | 'school.verification_revoked' | 'school.declared' | 'school.student_id_decided' } & WithStanding & { /* 既有欄位不變 */ })
  | ({ type: 'account.deleted' } & WithStanding)                      // status 'deleted'
  | { type: 'account.merged'; requestId: string; fromUserId: string; toUserId: string } // 不變；合併提交後另對 toUserId 發一則 standing.changed(reason:'resync')
  | { type: 'school.changed'; version: number }                       // 不變（全域，學校主檔）
  | { type: 'consent.changed'; document: string; version: string; publishedAt: number };       // 新增 publishedAt（順序鍵）
```

- 事件大小：一份快照約 0.5–2 KB（學校驗證最多每地區 1 筆、員工角色個位數）；Queues 單則上限 128 KB（Cloudflare 文件記憶，**未在本次驗證**），餘裕很大。
- **相容**：舊消費端（現行 UniBooks／UniCou）對多出的 `standing` 欄位無感，對新型別落到 `default`（忽略），所以 UniAuth 可以先上線（§11）。
- `school.*` 事件原有的 `verifiedAt` 等欄位保留（有些產品用來做通知）。

## 5. UniAuth：`getStanding` 與快照的單次查詢

新檔 `api/src/services/standing.ts`：

```ts
export async function readStandingRaw(env: Env, userId: string, opts?: { clientId?: ClientId; withRecipients?: boolean }): Promise<StandingRaw>;
export function standingFor(raw: StandingRaw, product: Product): Standing;   // 純函式：依產品過濾 staff／terms，隱藏 internal 欄位
```

`readStandingRaw` 是**一個 `db.batch`**（1 次往返；對照 [09](09-performance.md) §2 現況 `checkSession` 6＋`getStaffScopes` 3＝9）：

```ts
const [u, roles, sanctions, terms, declared, verifs, client, recips] = await env.UNIAUTH_DB.batch([
  // 0 帳號列（同時含 AuthUser 需要的欄位，所以 getStanding 不必另讀 findById）
  db.prepare(`SELECT id, email, email_verified_at, username, display_name, given_name, family_name, avatar_url, locale,
                     is_active, lock_reason, passkey_required, is_platform_admin, token_version, standing_version,
                     school_prompted_at, updated_at, deleted_at, password_hash IS NOT NULL AS has_password,
                     EXISTS (SELECT 1 FROM passkeys WHERE user_id = u.id) AS has_passkey
              FROM users u WHERE id = ?1`).bind(userId),
  // 1 員工角色（依產品過濾在程式裡做：目錄在程式碼，不在 SQL）
  db.prepare('SELECT role, scope_type, scope_value FROM staff_roles WHERE user_id = ?1').bind(userId),
  // 2 生效中的處分（0012 之後；之前此語句不存在，改以 is_active／lock_reason 合成）。絕不選 internal_note。
  db.prepare(`SELECT id, kind, reason_code, public_note, appeal_url, expires_at FROM account_sanctions
              WHERE user_id = ?1 AND lifted_at IS NULL AND starts_at <= ?2 AND (expires_at IS NULL OR expires_at > ?2)
              ORDER BY CASE kind WHEN 'ban' THEN 0 WHEN 'suspension' THEN 1 ELSE 2 END, starts_at`).bind(userId, at),
  // 3 條款（09 P0-3 的單一 SQL，並帶出 publishedAt）：三份文件一次讀，之後在 standingFor 依產品分流（cycleuni＋該產品自己的）
  db.prepare(`SELECT substr(s.key, 7) AS document, s.value AS version, COALESCE(tv.published_at, 0) AS published_at,
                     c.version IS NOT NULL AS accepted
              FROM platform_settings s
              LEFT JOIN terms_versions tv ON tv.document = substr(s.key, 7) AND tv.version = s.value
              LEFT JOIN user_consents c ON c.user_id = ?1 AND c.document = substr(s.key, 7) AND c.version = s.value
              WHERE s.key IN ('terms.cycleuni', 'terms.unibooks', 'terms.unicou')`).bind(userId),
  // 4–5 學校（user_schools、school_verifications；與 getSchoolStatus 同欄位）
  db.prepare('SELECT region_code, school_id, updated_at FROM user_schools WHERE user_id = ?1 ORDER BY region_code').bind(userId),
  db.prepare(`SELECT ${VERIFICATION_COLUMNS} FROM school_verifications WHERE user_id = ?1 ORDER BY region_code`).bind(userId),
  // 6 呼叫端產品是否啟用＋它的條款文件（取代 rpc/index.ts: run() 先查 clients 的那次往返，P0-4）
  db.prepare('SELECT is_active, consent_document FROM clients WHERE id = ?1').bind(clientId),
  // 7 事件才需要：這個人用過哪些產品（取代 events.ts recipients() 的獨立查詢）
  db.prepare('SELECT client_id FROM user_products WHERE user_id = ?1').bind(userId),
]);
```

- 呼叫端是產品 RPC 時用語句 6 取代 `run()` 的預檢（需要為 `getStanding` 做一個「不預檢」的 `run` 變體，或等 [09](09-performance.md) T2 的 `getClient` 記憶落地後共用）；事件路徑不需要語句 6、需要語句 7。條款一律讀三個鍵，`standingFor(raw, product)` 只留 `cycleuni` 與該產品的文件（產品的文件名＝`clients.consent_document`，目前等於產品 id）。
- 狀態推導（純函式）：`not_found`（沒有列）→ `deleted`（`deleted_at`）→ `locked`（有生效中處分，**或** `is_active=0` 且 `account_sanctions` 沒有任何列＝0012 之前的舊式鎖定）→ `ok`。已過期但尚未被惰性解除的處分（`is_active=0` 且處分皆已過期）算 `ok`，與 [08](08-account-boundary.md) §C.3 的「到期即時解除」一致。
- 員工：`dormant = (roles.length > 0 || is_platform_admin=1) && !has_passkey && ENVIRONMENT==='production'`；dormant 時 `roles` 為空（權限也空）、`dormant:true` 讓帳號中心能提示「去註冊 passkey」。非 production 不休眠（[08](08-account-boundary.md) A1）。locked／deleted 一律空。
- 過濾：`roleDef(role).product === product` 的角色才留下；`permissions` 用既有 `scopesOf()`。UniBooks 永遠看不到 `unicou_*`，反之亦然。
- RPC 在 `ClientRpc`（`rpc/index.ts`）新增：

```ts
getStanding(input: unknown): Promise<Result<StandingResult>>   // input: { userId }
```
  不丟 404：`not_found` 以 `status` 回報（與現行 `checkSession` 同風格）。`checkSession`、`getStaffScopes`、`checkStaff`、`getSchoolStatus(es)` **全部保留**（向後相容與精確單次查詢，如寫入前複核）。
- `productResult()`（`rpc/index.ts` 的登入共用結果）新增 `standing: StandingResult`：登入成功後產品不需要再打 `getStanding`。順帶把現行 `touchProduct` 與 `missingConsents` 併入同一次往返留給 [09](09-performance.md) T3。

## 6. UniAuth：事件如何產生

`publishEvent` 改為（概念）：

```ts
export async function publishEvent(env, event: DraftEvent): Promise<string[]> {
  // 影響單一使用者的事件：1 次 batch 同時取得「快照＋收件產品」，不再有 recipients() 的獨立查詢
  const raw = await readStandingRaw(env, event.userId, { withRecipients: true });
  const message = { ...event, eventId: uuidv7(), at: now() };
  for (const product of recipientsOf(event, raw)) {        // staff.changed → [event.product]；其餘 → user_products ∩ 已知產品
    message.standing = standingFor(raw, product);           // 每個產品各自過濾
    await queue.send(message)  /* 失敗 → event_outbox，同現行 */
  }
}
```

- 呼叫端幾乎不用改：`grantRole`／`revokeGrant`、學校各處、`profile.deleteAccount`、`merge` 本來就在提交**後**呼叫 `publishEvent`，快照於是讀到提交後的版本。**需要改的呼叫端**：`admin.ts: unlockUser`（新增 `account.unlocked`，並把它與 `lockUser` 一樣改成 batch：`UPDATE users …` ＋ 撤銷處分列）、`admin.ts: publishTerms`（`consent.changed` 加 `publishedAt: at`）、`passkeys.ts`（註冊／刪除且 trigger 判定為員工時發 `standing.changed(reason:'passkey')`；如何知道「是員工」：先讀 `holdsStaffRole`，已有）、`merge.ts`（提交後對留下的帳號發 `standing.changed(reason:'resync')`，因為搬了 `user_schools` 與同意紀錄）。
- 狀態轉移型別：`lockUser`／建立處分前先讀一次舊狀態（已有 `findById`），提交後事件型別依「舊→新」決定（S4）。
- **版本與事件的一致性**：事件快照是**發送時**讀的，不是動作當下；兩個近乎同時的動作可能各自發出快照，其中一則帶到較新的狀態（兩則都標著各自讀到的版本，較大者勝，較小者是 no-op）。outbox 重送的是**原始訊息**（含舊快照），舊版本不會倒退鏡像。
- 事件讀取 1 次 batch、發送 ≤2 次 `queue.send`、動作本身不變，所以**每個動作的 UniAuth 側增量**＝1 次 D1 往返（對照現行 `recipients()` 本來就 1 次，等於持平）。

## 7. 產品端：套用、請求路徑、refresh、寬限

### 7.1 套用規則（唯一一個函式，事件與 RPC 共用）

UniBooks `services/accounts/standing.ts`（新；取代 `uniauthStanding.ts` 與 `staffAuthority.ts` 的快取部分）：

```ts
applyStanding(env, s: StandingResult | Standing, source: 'event' | 'rpc'): Promise<{ applied: boolean; tokenRaised: boolean }>
```

單一 `db.batch`（順序很重要：**學校語句在前、`users` 更新在最後**，因為批次內所有語句看到的都是更新前的 `ua_version`）：

```sql
-- 閘門（每個學校語句都帶）：EXISTS (SELECT 1 FROM users WHERE id = ?1 AND (ua_version IS NULL OR ua_version < ?2))
--   event：嚴格 <（重複與舊事件＝no-op）；rpc：<=（同版本可再套用，順便更新 ua_checked_at 與 profile）
-- 1..n  school mirror（沿用 schoolData.ts: syncSchoolMirror 的語句，每句 WHERE 加閘門；ON CONFLICT DO UPDATE 加 `WHERE 欄位 IS NOT excluded.欄位`，內容相同就不寫列）
-- n+1   最後一句：
UPDATE users SET
  ua_version = ?2, ua_status = ?3, ua_restricted_until = ?4, ua_restriction = ?5, ua_staff = ?6, ua_terms = ?7,
  school_prompted_at = ?8,                                     -- 既有欄位，鏡像
  ua_token_version = MAX(COALESCE(ua_token_version, 0), ?9)    -- 不受閘門限制的獨立語句，見下
WHERE id = ?1 AND (ua_version IS NULL OR ua_version < ?2);
```

- `tokenVersion` 與 `ua_checked_at` 用**另一句不帶閘門**的 `UPDATE users SET ua_token_version = MAX(…, ?9)[, ua_checked_at = ?now] WHERE id = ?1`（`rpc` 來源才寫 `ua_checked_at`；與 refresh 輪替的 batch 合併，**0 次額外往返**）。
- `tokenRaised`＝這次把 `ua_token_version` 往上推了：呼叫端接著 `revokeAllTokensForUser`（UniBooks）／`revokeAllForUser`（UniCou）——這取代現行「`account.locked` 一律撤銷 refresh」，只在 UniAuth 真的作廢了 session（鎖定、密碼變更、全部登出）時才做。第一次同步（`ua_token_version IS NULL`）**不**視為提升。
- `users` 列不存在（這個人從沒登入過這個產品）：事件**忽略**（沒有 UPDATE 命中、學校語句的 `EXISTS` 為假）；下次登入時 `mirrorUser` 以登入結果裡的 `standing` 建立。這也是 `staffAuthorityToShow`（後台列表顯示別人的角色）對從未登入的人顯示「無」的原因，可接受。
- 事件的其他副作用保留：`account.deleted` → 產品刪除資料（既有）；`account.merged` → 搬資料並 `ackMerge`（既有，仍用 KV 去重）；`account.locked` 不再另外撤銷 refresh（見上，由 `tokenRaised` 處理）。**`staff.changed`、`account.locked/unlocked`、`sanction.*`、`standing.changed`、`school.*` 全部變成冪等的 `applyStanding`，不需要 eventId KV 去重**（省 1 讀＋1 寫／則，[09](09-performance.md) P1-2）；只有 `account.merged`／`account.deleted` 保留去重。
- **條款**：`consent.changed` → `UPDATE ua_state`（`terms` 這列：JSON 內 `publishedAt` 較大者勝，先 `SELECT` 再 `INSERT … ON CONFLICT DO UPDATE … WHERE excluded.updated_at …`；稀有事件，用 2 句即可）。`Standing.terms.current` 的每一筆也用同樣的規則合併進 `ua_state`（由 `applyStanding` 的 rpc 路徑順便做）。

### 7.2 請求路徑（`middleware/auth.ts: resolveUser`）

```ts
// 1 次本地 D1（現行就有），多選 ua_* 欄位與條款現行值（純量子查詢，不增加往返）
SELECT id, email, role, is_active, ua_version, ua_checked_at, ua_status, ua_restricted_until,
       ua_restriction, ua_staff, ua_terms, ua_token_version,
       (SELECT value FROM ua_state WHERE key = 'terms') AS terms_current
FROM users WHERE id = ?

const now = Date.now();
let m = rowToMirror(row);
if (m.checkedAt === null || now - m.checkedAt > STANDING_MAX_AGE) m = (await revalidate(env, userId)) ?? m;   // single-flight；失敗＝沿用 m
const d = decide(m, now, STANDING_GRACE);
if (d.deleted) 401;  if (d.locked) 403 auth.errAccountDisabled + extra: m.restriction;
if (d.termsOutdated && !termsExempt) { m = (await revalidate(env, userId, { force: true })) ?? m; 重判；仍過期才 403 auth.errTermsRequired }
authority = d.staffActive ? authorityFromScopes(m.staff) : NO_STAFF_AUTHORITY;
```

`decide`（純函式，單元測試的核心）：

| 輸入 | 結果 |
| --- | --- |
| `ua_status='deleted'` | 401，`revokeAllTokensForUser` |
| `ua_status='locked'` 且（`ua_restricted_until` 為 NULL 或 > now） | 拒絕；**不論 `ua_checked_at` 多舊**（S7：已知鎖定不因過期而解除） |
| `ua_status='locked'` 但 `ua_restricted_until` ≤ now | 視為正常（本地時間判斷到期，S5），員工權限仍要等下一次 refresh 的快照才恢復 |
| `ua_staff.dormant` 或 roles 空 | 無員工權限 |
| roles 非空，且 `now - ua_checked_at ≤ 6h` | 員工權限＝`authorityFromScopes(ua_staff)` |
| roles 非空，且 `ua_checked_at` 為 NULL 或 > 6h | **無員工權限**（S7，fail closed）；該 session 下一次 refresh 會被拒、需重新登入 |
| `ua_terms` 與 `ua_state.terms`：現行版本已知且 `accepted[doc] !== current[doc].version` | 本地判定過期 → 先 `getStanding` 確認（S8）；現行版本未知（`ua_state` 無列）→ 當作未過期（fail open，首次同步前） |
| 其他 | 一般使用者 |

- 條款閘的例外路由（`GET/POST /auth/terms`、`GET /auth/me`、logout、config）維持。
- **匿名請求**：沒有 token 或 token 驗證失敗＝0 讀取、0 RPC（不變）。
- `optionalAuthMiddleware`：同上，locked 視為匿名。
- 本地 `isActive`／`isBanned`（產品自己的停權）仍每請求即時判斷，**與平台鎖定取聯集**（[08](08-account-boundary.md) §C.4）。

### 7.3 refresh 時（`tokens.ts: rotateRefreshToken`）

取代現行 `uniauthStanding(env, userId)`（`tokens.ts:210`）：

1. 讀本地列（現行就有）。
2. `getStanding({userId})`（**1 RPC＝UniAuth 1 次 D1 往返**）。成功：`applyStanding(…, 'rpc')` 併入「新 refresh row＋舊 row 退役」那個既有 `db.batch`（0 額外往返）；`status!=='ok'` 或 `tokenRaised` → 撤銷 family，403。
3. 失敗（例外、`!r.ok`、binding 缺）：用鏡像判斷。鎖定中→拒絕；最後一次成功重驗在 6 小時內→照常輪替，**不更新 `ua_checked_at`**；超過 6 小時→拒絕 refresh（401），使用者需重新登入（S7）。
4. 同時順手更新顯示資料：`StandingResult.user.profileVersion` 與鏡像不同時，更新 `name`／`avatar_url`／`email`／`locale`（B1：顯示名稱與頭像全域，產品不再改它們）。語言是例外：產品用 RPC `setLocale` 寫回 UniAuth（`users.locale`＋`updated_at`，不發事件、不動 `standing_version`），另一個產品靠這一步的 `profileVersion` 比對看到新語言。

### 7.4 登入時

`exchangeCode`／`signInWith*`／`rebind` 的結果現在帶 `standing`（§5）。`mirrorUser`（UniBooks `services/accounts/uniauth.ts:43`）把它寫進 `ua_*`（與建立／更新 `users` 列同一個 upsert），`ua_checked_at = now`。登入後第一個請求因此不需要任何 RPC。

## 8. Write-through 的 RPC（S9）

下列 RPC 的 `data` 加 `standing: Standing`（不含 `user`），產品對回應執行 `applyStanding(…, 'rpc')`（同一個版本閘門，所以與同時到達的事件互相安全）：

| RPC | 為什麼 |
| --- | --- |
| `acceptConsents` | 否則接受條款後要等事件才解鎖（現行是回 `missing[]`，產品下一個請求再 `checkSession`）。回應 `{ missing, standing }` |
| `declareSchool`、`startSchoolEmailVerification`（`verified` 分支）、`verifySchoolEmailWithGoogle`、`unbindSchoolVerification`、`confirmSchoolEmail`（帶 `userId`，但此時沒有產品 session，靠事件） | 使用者剛做完動作，立刻要在 `/me` 看到結果（[09](09-performance.md) Q5：「寫入當下用 RPC 結果，其餘靠 `school.*` 事件」） |
| `verifyPasskeyRegistration` | 員工註冊第一把 passkey 後權力立即由休眠變啟用 |

每個多 1 次 UniAuth D1 往返（寫入後讀快照；寫入動作本身稀少）。**不**做的：`getSchoolStatus` 仍保留給「需要學生證申請明細」的畫面與 `drives/claims.ts:63` 這種「行動當下要最新」的路徑。

## 9. 現有程式的處置

### UniAuth（`api/src`）

| 檔案：符號 | 處置 |
| --- | --- |
| `services/events.ts: recipients`、`publishEvent` | 改寫（§6）；`AuthEvent` 加快照欄位與新型別；outbox 與 cron 不變 |
| `services/sessions.ts: checkSession` | 保留（標註已被 `getStanding` 取代；refresh 對帳不再使用）；內部 `missingConsents` 用 [09](09-performance.md) P0-3 的單一 SQL |
| `rpc/index.ts: getStaffScopes／checkStaff` | 保留；新增 `getStanding`；`productResult` 加 `standing`；`acceptConsents` 等加 `standing` |
| `services/admin.ts: unlockUser`、`publishTerms` | 改為 batch＋新事件、`publishedAt` |
| `services/staff.ts: loadGrants／productStaff` | 加 `dormant` 規則（§5）；`grantRole`／`revokeGrant` 呼叫不變 |
| `services/passkeys.ts`（註冊、`deletePasskeyFor`、`passkey_required` 開關） | 持有員工角色者：註冊第一把時設 `passkey_required=1` 並 `token_version+1`（讓舊的、沒有 passkey 的產品 session 失效）；拒絕關閉與刪最後一把（`auth.errStaffPasskeyRequired`） |

### UniBooks（`server/src`）

| 檔案：符號 | 處置 |
| --- | --- |
| `services/accounts/uniauthStanding.ts`（全檔） | **刪除**，由 `services/accounts/standing.ts` 取代 |
| `services/accounts/staffAuthority.ts`：`grants`／`shown` Map、`dropStaffCache`、`staffAuthorityOf` 的 RPC、`staffAuthorityToShow` | 快取與 RPC **刪除**；保留純函式 `authorityFromScopes`、`NO_STAFF_AUTHORITY`；新增 `authorityOfRow(row, now)` |
| `middleware/auth.ts: resolveUser`、`standingOf`、`assertTermsAccepted`、`_resetTermsCache` | 改寫（§7.2）；`revokeAllTokensForUser` 只在 `deleted`／`tokenRaised` 時呼叫 |
| `services/accounts/tokens.ts:210`（`rotateRefreshToken` 內的 `uniauthStanding`） | 改為 §7.3 |
| `services/accounts/users.ts:214`（`/me` 的 `effectiveStaff` 另一個 subject） | 改讀鏡像列（同一次已讀的列，或 1 次本地 D1） |
| `routes/chat.ts:173`（`effectiveStaff(person)`） | 同上，本地讀 |
| `routes/admin/users.ts:112`（`staffAuthorityToShow`）、`:344`（`staffAuthorityOf`） | 列表查詢直接多選 `ua_staff` 欄位（0 RPC，原本是每人每分鐘 1 次） |
| `routes/accounts.ts:1099`（`GET /terms` 呼叫 `checkSession`） | 改 `getStanding`（即時讀，是使用者看條款的頁面，要最新） |
| `queues/uniauthEvents.ts`：KV 去重、`dropStaffCache`、`dropStanding`、`refreshFromUniauth`（school.* → `getSchoolStatus`）、`account.locked` 的 `revokeAllTokensForUser` | 全部改為 `applyStanding`；去重只留 `account.merged`／`account.deleted` |
| `services/accounts/schoolData.ts: syncSchoolMirror` | 簽章加閘門參數（§7.1）與「內容沒變不寫」；`probeSchoolMirror`／`markSchoolFresh`／`PROBE_TTL` 改為只在鏡像列 `ua_checked_at` 過舊時才用（多數情況不再需要，可在穩定後移除；**這是 [09](09-performance.md) P1-1 的實質內容，由本設計取代**） |
| `services/accounts/uniauthSchool.ts:215`（自己的畫面 `getSchoolStatus`） | 保留（要學生證申請明細）；回來的學校資料仍寫鏡像 |

### UniCou（`api/src`）

| 檔案：符號 | 處置 |
| --- | --- |
| `middleware/auth.ts: authenticate`、`services/accounts/users.ts: loadAuthUser` | `loadAuthUser` 多選 `ua_*`；`AUTH_BACKEND=uniauth` 時角色／`adminScope`／`schoolId` 由 `ua_staff` 推導（`unicou_admin`→`admin/platform`、`unicou_school_admin`→`admin/school`＋scope 的 school id），本地 `role`／`admin_scope` 不再讀；沿用現有「`user.tokenVersion !== claims.tv`」 |
| `services/accounts/sessions.ts: rotateRefresh` | 加 §7.3 的 `getStanding`（目前完全不問 UniAuth） |
| `queues/uniauthEvents.ts` | 加 `staff.*`／`school.*`／`sanction.*`／`account.unlocked`／`standing.changed` 的 `applyStanding`；`account.locked` 不再另外 `revokeAllForUser`（`tokenRaised` 時才做）；現行只處理 `account.*`，其餘落入 default（已讀碼確認） |
| `middleware/secondFactor.ts`、`services/accounts/passkeys.ts` | 不在本文範圍（[08](08-account-boundary.md) A5 仍待決） |

## 10. 測試計畫

**UniAuth**
- **寫入點盤點**：對每個會改變 standing 的服務函式（lock／unlock、grant／revoke／purge、宣告／驗證／解除／批准／撤銷、刪除、合併、接受條款、passkey 註冊／刪除）跑一次，斷言 `standing_version` 嚴格增加；對「不應遞增」的（改密碼、登入、`expiry_reminded_for`、`last_seen_at`）斷言**不變**。另寫一個掃描測試：原始碼中對 `staff_roles|user_schools|school_verifications|user_consents|account_sanctions` 的寫入語句清單，與允許清單比對（防新增寫入點卻沒測）。
- **trigger 語意**：無變化的 `UPDATE users SET school_prompted_at = COALESCE(school_prompted_at, ?)` 不遞增；批次內三次寫入遞增 3 次且單調；`INSERT OR IGNORE` 未插入不遞增。
- **快照一致性**：`readStandingRaw` 往返數 `≤ 1`（附錄 A 的 spy，[09](09-performance.md)）；`getStanding` 與舊的 `checkSession`＋`getStaffScopes`＋`getSchoolStatus` 逐欄等價（ok／locked／deleted／not_found／條款過期／員工範圍／學校）。
- **過濾**：`unibooks_admin` 只出現在 UniBooks 的快照；`internal_note`、`lock_reason` 不在任何快照／事件／RPC 的序列化結果內（掃描字串）。
- **休眠**：員工沒有 passkey → `staff.dormant`、roles 空；註冊第一把 → 版本遞增、啟用、`passkey_required=1`、`token_version` +1；刪最後一把被拒；非 production 不休眠。
- **事件**：型別依轉移選擇（ok→locked 為 `account.locked`；已鎖又加一筆為 `sanction.created`；全解除為 `account.unlocked`）；每個動作只發 1 則/產品；`staff.changed` 只送指定產品；outbox 重送保留原訊息與 eventId；`consent.changed` 帶 `publishedAt`。

**產品（UniBooks／UniCou 各自）**
- **亂序**：先套 v6 再套 v5 → 鎖定仍在（v6 快照含鎖定）；v5、v6 順序顛倒結果相同。
- **重複**：同一事件套兩次＝第二次 0 列寫入（用 D1 spy 斷言）；outbox 的舊事件不倒退。
- **遺失事件**：不送事件，只做 refresh → `getStanding` 後鏡像正確、被鎖者 refresh 被拒；`ua_checked_at` 超過 `STANDING_MAX_AGE` 的列在請求路徑重驗 1 次（single-flight：10 個並行請求只 1 次 RPC）。
- **停機寬限**：`getStanding` 一律失敗：5 小時內 refresh 照常、員工權限保留；超過 6 小時 refresh 被拒（401）、需重新登入；已鎖定的使用者**仍被拒**（不因失敗解除）。
- **撤銷延遲**：事件到達後下一個請求即拒（所有 isolate，因為存在 D1）；事件完全遺失時，最久到該使用者下一次 refresh（用 fake timers 推進 15 分鐘）。
- **請求路徑零 RPC**：假的 `env.AUTH`（`vi.fn`）：非員工、員工、匿名各 100 個請求 → `getStanding`／`getStaffScopes`／`checkSession` 呼叫數為 0。
- **條款**：改版（`consent.changed`）後本地判定過期 → 先 RPC 確認 → 在 UniAuth 帳號中心接受後（無事件）仍能放行；`acceptConsents` 的 write-through 讓下一個請求 0 RPC 放行；晚到的舊 `consent.changed`（較小 `publishedAt`）不會蓋回新版本。
- **本地停權聯集**：本地 `isActive=0` 與平台 `locked` 各自生效，解除其一不誤開放。
- **到期**：`suspension` 的 `expiresAt` 過了，產品不收任何事件即放行；刊登可見性述詞同樣依時間（[08](08-account-boundary.md) §C）。
- **回滾旗標**：`UA_STANDING=legacy` 時舊路徑（RPC＋isolate 快取）仍通過原有測試。

## 11. 上線順序與回滾

1. **UniAuth（加法，可獨立上線）**：`0011`、`standing.ts`、`getStanding`、事件快照與新型別、write-through 欄位。舊產品對新欄位與新型別無感；`checkSession`／`getStaffScopes` 仍在。
   *回滾*：不需要；若 trigger 在正式 D1 行為異常，新增一個 migration `DROP TRIGGER`，並改用 §3.1 的 `bumpStanding` 後備方案。
2. **產品：影子模式**：套 `0015`／`0003`，部署消費端與 refresh 的 `applyStanding`，請求路徑**仍走舊 RPC＋快取**（`UA_STANDING=legacy`）。同時對 1% 請求把「鏡像推導出的結果」與「舊路徑結果」比較並記 log（不同就記 `console.warn('[standing] mismatch', …)`）。
3. **回填**：不需要批次；鏡像列在使用者下次 refresh 或登入時自然補齊（`ua_checked_at IS NULL` 的列在請求路徑 1 次重驗，每人一次）。要在切換前暖機，可在 cron 對近 30 天活躍者分批呼叫 `getStanding`（選配）。
4. **切換**：`UA_STANDING=mirror`。觀察 mismatch log 為 0 且 `getStanding` 呼叫量降到預期（§12）後才移除舊程式。
   *回滾*：旗標改回 `legacy`（舊程式碼保留到下一步，欄位只加不刪）。
5. **清理**：刪 `uniauthStanding.ts`、`staffAuthority.ts` 的快取、舊事件處理與 KV 去重；移除旗標。回滾窗口之後才做（與 [08](08-account-boundary.md) B7 的回滾窗口一致，B7 仍待使用者決定）。

## 12. 預期節省

**RPC 次數**（UniBooks，每位使用者每小時 100 個已驗證請求；現況數字來自 [09](09-performance.md) §3.1 與 §2 量測，UniAuth D1 往返＝`getStaffScopes` 3、`checkSession` 6、新 `getStanding` 1）：

| 情境 | 現況 RPC／小時 | 現況 UniAuth D1 往返／小時 | 之後 RPC／小時 | 之後 D1 往返／小時 |
| --- | --- | --- | --- | --- |
| 非員工 | 100（`getStaffScopes`，永遠不命中）＋≤60（`checkSession`，每分鐘每 isolate ≤1）＝**≤160** | 100×3＋≤60×6＝**≤660** | **≈4**（refresh 約每 15 分鐘一次） | **≈4** |
| 員工 | 0（快取命中時）～≤120（每分鐘 2 個 RPC 過期） | 0～≤540 | **≈4**（同上，員工與否無差別） | **≈4** |
| 匿名（無 token） | 0 | 0 | 0 | 0 |
| 登入當下 | 登入 RPC＋（首請求）`getStaffScopes`＋`checkSession` | 現有＋9 | 登入 RPC 本身（結果帶 standing） | 現有（standing 併入同一往返） |

- 以 [09](09-performance.md) §3.1 的示範假設（1 萬位日活、每人每天 100 請求）【估】：現況每天約 100 萬次 `getStaffScopes`（300 萬次 D1 往返）；之後每人每天約 6 次 refresh（假設每天活躍 1.5 小時）＝6 萬次 `getStanding`（6 萬次 D1 往返）：**RPC −94%、UniAuth D1 往返 −98%**。真實值要用 Analytics 重算。
- **撤銷延遲**：鎖定／員工撤銷從「≤60 秒（其他 isolate 要等 TTL）」變為「事件遞送（Queue `max_batch_timeout` 5 秒內）、**所有 isolate 同時**」；事件完全遺失時上限 15 分鐘（現況在事件遺失時也是 60 秒，但代價是每請求一次 RPC；新設計把這 15 分鐘換掉了 94% 的 RPC）。若要把遺失情境收緊到 5 分鐘，把 `STANDING_MAX_AGE` 改 5 分鐘即可（代價是活躍使用者每 5 分鐘 1 次 RPC，仍遠小於現況）。
- **其他附帶節省**：事件消費不再 KV get＋put（−2 KV 操作／則）；`/me` 的 `getSchoolStatus`（UniAuth 6 往返）在無變化時 0 次；列表頁 `probeSchoolMirror` 的 `getSchoolStatuses` 不再需要；後台列表 `staffAuthorityToShow` 的每人每分鐘 1 RPC 變 0。
- **新增成本**：每則事件 1 次 UniAuth batch 讀（取代原本的收件者查詢，持平）；每次 refresh 多 1 列 `users` 寫入（`ua_checked_at`，併入既有 batch）；trigger 使稀有動作多寫 1～數列。

## 13. 實作任務（可交給不同 agent；列出檔案歸屬以免衝突）

**相依**：U1 → （U2、U3 可平行）→ B／C 全部；B 與 C 彼此獨立。UniAuth 的 `rpc/index.ts`、`admin.ts` 與 [09](09-performance.md) 的 T2／T3／T12 同檔，**請排在它們之後或由同一 agent 接續**。

### UniAuth（`api/`）

| 任務 | 內容 | 檔案（獨占） |
| --- | --- | --- |
| **U1 核心** | `0011_standing_version.sql`（欄位＋trigger）；`services/standing.ts`（`readStandingRaw`、`standingFor`、狀態推導、休眠）；`rpc/types.ts`（`Standing`、`StandingResult`）；`rpc/index.ts`：`getStanding`、`productResult` 加 `standing`；`services/consents.ts`：單一 SQL 的 `missingConsents`；測試（§10 UniAuth 的快照、等價、trigger、往返數） | `api/src/db/migrations/0011_*.sql`、`api/src/services/standing.ts`（新）、`api/src/rpc/types.ts`、`api/src/rpc/index.ts`（getStanding／productResult 部分）、`api/src/services/consents.ts`、`api/test/standing*.test.ts` |
| **U2 事件** | `events.ts` 改寫（快照、新型別、轉移判斷、收件者併入同一 batch）；`unlockUser` 改 batch＋`account.unlocked`；`publishTerms` 加 `publishedAt`；`merge.ts` 提交後 `standing.changed`；`passkeys.ts` 的員工 `standing.changed` | `api/src/services/events.ts`、`api/src/services/admin.ts`（`unlockUser`、`publishTerms`）、`api/src/services/merge.ts`（僅事件呼叫）、`api/test/events*.test.ts` |
| **U3 write-through 與休眠** | `rpc/index.ts`：`acceptConsents`、學校相關 RPC、`verifyPasskeyRegistration` 回 `standing`；`staff.ts` 休眠；`passkeys.ts` 員工 `passkey_required` 強制與「不可刪最後一把」；`docs/02-rpc-api.md` §3.2／§4.4／§5 更新 | `api/src/rpc/index.ts`（write-through 部分）、`api/src/services/staff.ts`、`api/src/services/passkeys.ts`、`docs/02-rpc-api.md` |
| **U4（另案）處分** | [08](08-account-boundary.md) §C：`0012_account_sanctions.sql`（含 trigger）、`services/sanctions.ts`、admin 路由／後台頁；填入 `Standing.restriction` | 見 08；不在本文範圍，但 U1 的快照已預留 `restriction` 欄位與 `account_sanctions` 語句 |
| **U5（另案）audit 索引** | `0013_audit_index.sql` | 見 [09](09-performance.md) T9 |

### UniBooks（`server/`，分支 `feat/uniauth-integration`；**動手前先開新分支**）

| 任務 | 內容 | 檔案（獨占） |
| --- | --- | --- |
| **B1 資料與套用** | `0015_ua_standing.sql`、`db/schema.ts`、`lib/uniauth.ts`（型別：`getStanding`、`standing`、新事件型別）、`services/accounts/standing.ts`（`applyStanding`、`rowToMirror`、`decide`、`revalidate` single-flight）、`schoolData.ts: syncSchoolMirror` 加閘門與「不變不寫」、測試（亂序、重複、閘門） | `server/src/db/migrations/0015_*`、`server/src/db/schema.ts`、`server/src/lib/uniauth.ts`、`server/src/services/accounts/standing.ts`（新）、`server/src/services/accounts/schoolData.ts` |
| **B2 請求與 refresh** | `middleware/auth.ts: resolveUser`／terms gate 改寫；`tokens.ts: rotateRefreshToken`；`services/accounts/uniauth.ts: mirrorUser` 寫入登入結果的 `standing`；`UA_STANDING` 旗標；刪 `uniauthStanding.ts`（最後一步） | `server/src/middleware/auth.ts`、`server/src/services/accounts/tokens.ts`、`server/src/services/accounts/uniauth.ts`、`server/src/services/accounts/uniauthStanding.ts`（刪） |
| **B3 事件與周邊呼叫端** | `queues/uniauthEvents.ts` 改為 `applyStanding`＋保留 merge／delete 去重；`staffAuthority.ts` 縮為純函式；`users.ts:214`、`routes/chat.ts:173`、`routes/admin/users.ts:112,344`、`routes/accounts.ts:1099`；`uniauthSchool.ts` 的 write-through | `server/src/queues/uniauthEvents.ts`、`server/src/services/accounts/staffAuthority.ts`、`server/src/services/accounts/users.ts`、`server/src/routes/chat.ts`、`server/src/routes/admin/users.ts`、`server/src/routes/accounts.ts`、`server/src/services/accounts/uniauthSchool.ts` |
| **B4（另案）** | 託管頁登入 fallback（[08](08-account-boundary.md) §D.1）；平台處分隱藏刊登的 SQL 述詞（§D.3） | 見 08 |

B1 先合併；B2、B3 依賴 B1 的 `standing.ts` 簽章。B3 與 B2 共同觸及 `users.ts`／`accounts.ts` 的呼叫端時，由 B3 負責（B2 不碰）。

### UniCou（`api/`，同名分支；**動手前先開新分支**）

| 任務 | 內容 | 檔案（獨占） |
| --- | --- | --- |
| **C1 資料與套用** | `0003_ua_standing.sql`、`db/schema.ts`、`lib/uniauth.ts` 型別、`services/accounts/standing.ts`（與 UniBooks B1 同一組函式，`ua_staff` → `role`／`adminScope`／`schoolId` 的對應） | `api/src/db/migrations/0003_*`、`api/src/db/schema.ts`、`api/src/lib/uniauth.ts`、`api/src/services/accounts/standing.ts`（新） |
| **C2 請求與 refresh** | `loadAuthUser`、`authenticate`（沿用 `tv` 比對）、`rotateRefresh` 加 `getStanding`；`mirrorUser` 寫登入結果 | `api/src/middleware/auth.ts`、`api/src/services/accounts/users.ts`、`api/src/services/accounts/sessions.ts`、`api/src/services/accounts/uniauth.ts` |
| **C3 事件** | `queues/uniauthEvents.ts` 加新事件與 `applyStanding`；`account.deleted` 既有邏輯不動 | `api/src/queues/uniauthEvents.ts` |

C1→C2、C3。UniCou 的 `AUTH_BACKEND=uniauth` 切換任務（[09](09-performance.md) T15）與 C2 合併進行：**不要先做每請求 RPC 的版本**。

## 15. UniAuth 端實作結果與假設驗證（2026-12-11）

**實作：** U1 `0011_standing_version.sql`、`services/standing.ts`、`getStanding`、登入與 write-through 的 `standing`；U2 `services/events.ts`（快照事件、事件型別依轉換選、無到期事件、`UA_STANDING`）；U3 休眠角色、passkey 規則、`authorize(require=passkey)`；U4 `0012_account_sanctions.sql`、`services/sanctions.ts`、`/admin/users/{id}/sanctions`、`/admin/sanctions/{id}/lift`、`users.ban`、登入拒絕 `auth.errAccountRestricted`、cron 到期結算與 2 年清除；U5 `0013_audit_index.sql`、perf-budget 的 `getStanding` 預算。未做：`banned_email_hashes`（C5，需要 `SANCTION_HASH_KEY` 密鑰與法務確認）。管理後台（`admin/`）的制裁畫面（使用者詳情的 Sanctions 面板，提交 79c0034）與 web 託管頁的 `errAccountRestricted` 依處分類型的文案、`errStaffPasskeyRequired` 與 `require=passkey` 的 passkey 步驟（提交 cc5f5fc）**已完成**，皆有三語測試。

**假設驗證（原為 `d1-assumptions.test.ts`、`migration-copy.test.ts`，本機 D1；2026-12-16 起改為 `postgres-batch.test.ts`、`standing-version.test.ts`，本機 Postgres 16）：**

| 假設 | 結果 |
| --- | --- |
| `AFTER UPDATE OF … WHEN` 觸發器可用、可更新同一張表且不遞迴 | **已驗證（本機）**；no-op／COALESCE 更新、沒插入的 `INSERT OR IGNORE`／`ON CONFLICT DO NOTHING` 不觸發；`DELETE … RETURNING` 觸發 |
| 觸發器（2026-12-16 起為 Postgres 的 plpgsql 觸發函式，在 `0001_init.sql`）經 `npm run migrate` 與測試的 global setup 套用到本機 Postgres 16 | **已驗證**（本機）；Neon 上**未驗證** |
| batch 內後面的語句看得到前面的寫入；失敗的語句使整批回滾（含版本） | **已驗證（本機）** |
| 讀取批次與寫入批次並行時版本與內容一致 | 讀取批次在 `REPEATABLE READ READ ONLY` 交易內，本機 Postgres 並行寫入時快照一致（`postgres-batch.test.ts`）；經 Hyperdrive 到 Neon **未驗證** |
| Queue 單則 128 KB 上限 | **本機無法驗證**（200 KB 也被接受）；以最大合理 payload（每個地區都有角色、學校與驗證）量測，遠小於上限 |
| 觸發器都存在 | 測試守住 11 個 `trg_standing_*`（Postgres 版把同表的 INSERT／DELETE 併成一個） |
| Neon 上的觸發器行為 | **未驗證**：先在 Neon 副本 branch 套用（04 §9.2） |

## 14. 沒有驗證的與風險

- Neon 上 trigger 的行為（§3.1）；經 Hyperdrive 的批次交易隔離與單次往返（§2-a）；Queues 單則大小上限（§4）——皆**未驗證**。
- 所有節省數字（§12）是依 [09](09-performance.md) 的量測值與假設流量相乘的【估】，沒有真實流量。
- refresh「約每 15 分鐘一次」是由 access token 壽命（已驗證 15 分鐘）推得；**客戶端實際的 refresh 計時器（UniBooks Angular `SessionRefreshService`、UniCou 的 App）沒有讀**，若客戶端在分頁隱藏時暫停 refresh，這些使用者的重驗改由請求路徑的 `STANDING_MAX_AGE` 接手（30 分鐘）。
- **隱私決定（Claude 於 2026-12-11 決定，使用者可推翻）：** 事件快照與 outbox **不含** `eduEmail`、`studentNumber`，只放鏡像需要的欄位（`regionCode`、`schoolId`、`method`、`active`、`expiresAt`、`verifiedAt`）；這兩項仍只由使用者本人操作時的 `getSchoolStatus` 即時回傳。理由：資料最小化，且與隱私權聲明「批次與事件不含校園信箱與學號」一致。
- 同一使用者在 UniAuth 側的多次寫入各自 bump 一次，版本會跳號；這只影響閘門比較（單調即可），不影響正確性。
- 產品本地鏡像列「不存在」的人（從沒登入過該產品）收不到事件；他們首次登入時由登入結果建立，不會漏。
- UniBooks／UniCou 兩份 `applyStanding` 有重複；是否抽成共用套件超出本文（兩個 repo 目前各自獨立）。
- 本文沒有處理 UniCou 本地 `terms`（`POLICY.TERMS_VERSION`、`termsAcceptedAt`，`acceptInUniauth`）與 `ua_terms` 的整合細節：UniCou 目前條款閘讀本地欄位，切到 uniauth 模式時需改讀 `ua_terms`（C2 的範圍，細節於實作時定）。
