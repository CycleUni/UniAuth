# UniAuth 管理角色（員工角色）設計

> 狀態：已實作（`api/`，migration `0010`）。管理後台畫面已實作於 `admin/`（Astro，掛在 `/account/admin`，設計見 [05](05-web-design.md) §15）；本文件的 API、權限與 RPC 是它與各產品要接的介面。
> 取代 [06-school-verification.md](06-school-verification.md) §12 待決 2（地區範圍的審核人員）：**審核學生證不再只限平台管理員**。

## 1. 決定

1. 帳號共用，所以**管理角色搬進 UniAuth**。UniAuth 有自己的管理後台（`/account/admin`），負責**跨產品**的事：使用者、條款、client、學校主檔、學生證審核、學校驗證、稽核、員工角色。**產品專屬的管理**（停權、刊登、訂單、檢舉、課程…）留在各產品自己的後台。
2. 地區範圍的審核人員（UniBooks 的 staff＋`staff_managed_regions`）在 UniAuth 以 **`student_id_reviewer`（範圍＝地區）** 表達：台北的審核人員**看不到、也不能核准**香港的申請。
3. 產品繼續管自己的後台，但**角色資料在 UniAuth**：產品用 RPC `getStaffScopes`／`checkStaff` 問「這個人在我這個產品是什麼角色、範圍是什麼」。UniAuth 永遠只回答**那個產品自己的**角色。
4. **正式環境的員工 session 不接受只用密碼登入**（不只平台管理員）；passkey、Google、Apple、學校 SSO 都可以（§7.1）。
5. 授權檢查**每次都讀 D1**，沒有快取，所以撤銷**下一個請求就生效**。

## 2. 現況（遷移前）

| 系統            | 現有模型                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UniBooks        | `users.role ∈ {user, staff, admin}`；`admin` 看全部地區；`staff` 只看 `staff_managed_regions`（可為空＝什麼都看不到）；`/admin/managers/:id` 只有 admin 能改；學生證審核與學校驗證在 staff 範圍內 |
| UniCou          | `users.role='admin'`，`admin_scope ∈ {platform, school}`；`school` 管理員綁 `users.school_id`，只管該校的使用者與課程；平台管理員管全部、稽核、學校                                               |
| UniAuth（之前） | 只有 `users.is_platform_admin`（SQL 授予）；所有 `/admin/*` 都只給它                                                                                                                              |

## 3. 角色與權限

**範圍（scope）**：`global`（全部）、`region`（地區碼，如 `TW`）、`school`（學校 id，如 `TW-NTU`）。每個角色只允許特定的範圍類型。

| 角色                   | 允許的範圍     | 權限                                                                                                                                | 用途                                                                        |
| ---------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `platform_admin`       | global         | **所有 UniAuth 後台權限**（下方清單），**不含**任何產品權限                                                                         | 平台維運。存成 `users.is_platform_admin`（見 §4）                           |
| `student_id_reviewer`  | global、region | `student_id.review`                                                                                                                 | 看學生證照片、核准、拒絕（**限範圍內**）                                    |
| `verification_manager` | global、region | `school_verification.read`、`school_verification.revoke`                                                                            | 客服查詢與撤銷學校驗證（限範圍內）                                          |
| `school_editor`        | global         | `schools.read`、`schools.write`                                                                                                     | 維護學校主檔（**不含**校園 SSO 設定與密鑰）                                 |
| `terms_editor`         | global         | `terms.read`、`terms.publish`                                                                                                       | 發布條款版本                                                                |
| `client_admin`         | global         | `clients.read`                                                                                                                      | 查看產品登記（唯讀）                                                        |
| `user_support`         | global         | `users.read`、`users.lock`、`users.ban`                                                                                             | 查帳號、鎖定／解鎖、平台停權（ban／suspension）                             |
| `auditor`              | global         | `audit.read`、`users.read`、`clients.read`、`terms.read`、`schools.read`、`settings.read`、`school_verification.read`、`staff.read` | 唯讀；**沒有**學生證照片、不能改任何東西                                    |
| `school_owner`         | school         | 見下表                                                                                                                              | 學校負責人                                                                  |
| `school_it`            | school         | 見下表                                                                                                                              | 學校資訊人員                                                                |
| `school_academic`      | school         | 見下表                                                                                                                              | 學校教務                                                                    |
| `unibooks_admin`       | global         | `unibooks.admin`、`unibooks.staff`                                                                                                  | 對應 UniBooks `role='admin'`（產品自己執行）                                |
| `unibooks_staff`       | region         | `unibooks.staff`                                                                                                                    | 對應 UniBooks `role='staff'`＋`staff_managed_regions`                       |
| `unicou_admin`         | global         | `unicou.admin`、`unicou.school_admin`、五個 `unicou.school.*`                                                                       | 對應 UniCou `admin`＋`admin_scope='platform'`                               |
| `unicou_school_admin`  | school         | `unicou.school_admin`、五個 `unicou.school.*`                                                                                       | 舊角色；遷移工具（§9）不再授予它，並把既有的列換成 `school_owner`；搬完後移除 |

學校的三種角色：

| 權限                                                                          | owner | IT  | academic | 執行者  |
| ----------------------------------------------------------------------------- | ----- | --- | -------- | ------- |
| `schools.read`、`school_staff.read`、`audit.read`                             | x     | x   |          | UniAuth |
| `schools.sso`                                                                 | x     | x   |          | UniAuth |
| `school_staff.manage`                                                         | x     |     |          | UniAuth |
| `student_id.review`、`school_verification.read`、`school_verification.revoke` | x     |     |          | UniAuth |
| `unicou.school.view`                                                          | x     | x   | x        | UniCou  |
| `unicou.school.sources`                                                       | x     | x   |          | UniCou  |
| `unicou.school.import`                                                        | x     | x   | x        | UniCou  |
| `unicou.school.teaching`                                                      | x     |     | x        | UniCou  |
| `unicou.school.audit`                                                         | x     | x   |          | UniCou  |

UniAuth 後台權限（`platform_admin` 全有）：`users.read`、`users.lock`、`users.ban`（建立／解除 ban 與 suspension）、`clients.read`、`terms.read`、`terms.publish`、`schools.read`、`schools.write`、`schools.sso`、`settings.read`、`settings.write`、`audit.read`、`student_id.review`、`school_verification.read`、`school_verification.revoke`、`staff.read`、`staff.manage`、`school_staff.read`、`school_staff.manage`。只有 `platform_admin` 有 `settings.write`、`staff.manage`；`schools.sso`（密鑰）另有學校的負責人與資訊人員（限自己學校）。學校員工用 `school_staff.*` 而不是 `staff.*`，因為「持有 `staff.manage`」是決定誰能鎖定員工帳號的依據。

規則：

- **`platform_admin` 不會自動成為任何產品的管理員**（反之亦然）：要在產品當 admin，需要另外授予 `unibooks_admin`／`unicou_admin`。遷移也**不會**把產品管理員升成 `platform_admin`（§9）。
- 一個人可以有多個授權；同一權限的範圍取**聯集**（`student_id_reviewer(TW)`＋`student_id_reviewer(HK)`＝TW、HK；任一個是 global＝全部）。
- 角色目錄在程式裡（`api/src/services/staff.ts` 的 `ROLES`）；角色屬於哪些產品由權限前綴推出（`productsOf(role)`，`GET /admin/staff/roles` 回 `products`），一個角色可同時帶 UniAuth 與產品權限；資料庫的 `role` 欄**沒有 CHECK**，新增角色不需要重建資料表（SQLite 不能改 CHECK）。目錄中不存在的角色（被移除）不授予任何權限。

## 4. 資料

```sql
CREATE TABLE staff_roles (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,                                      -- 見 §3，由程式驗證
  scope_type TEXT NOT NULL CHECK (scope_type IN ('global','region','school')),
  scope_value TEXT NOT NULL DEFAULT '',                    -- global = ''（不用 NULL：SQLite 的 UNIQUE 視 NULL 為相異）
  granted_by TEXT, created_at INTEGER NOT NULL,
  CHECK ((scope_type='global' AND scope_value='') OR (scope_type!='global' AND scope_value!='')),
  UNIQUE (user_id, role, scope_type, scope_value)
);
```

- **`platform_admin` 不是這個表的列**：它仍是 `users.is_platform_admin`（正式環境救援用的 SQL 啟動方式不變，見 04 §5.2）。API 把它當成偽角色：`/admin/me`、`/admin/staff` 會列出，`id` 為 `platform_admin:<userId>`；授予與撤銷都改這個旗標。
- 撤銷＝刪列，歷史在 `audit_events`（`admin.staff_granted`／`admin.staff_revoked`，`detail` 有 role、scopeType、scopeValue，`targetId` 是被授權的人）。
- 帳號被鎖定、停用或刪除 → **沒有任何權限**（`loadGrants` 回空），不必另外撤銷。

## 5. 管理 API 的授權

`/admin/*` 的中介層順序：`requireStaff`（session → 以 D1 讀出這個人此刻的授權 → 至少要有一項 UniAuth 後台權限，否則 403 `common.errForbidden` → 正式環境 session 只用密碼登入則 403 `auth.errSecondFactorRequired`）→ `adminLimit`（每人每分鐘 60 次）→ 路由自己的 `requirePermission(<權限>, <範圍>?)`。**預設拒絕窄範圍**：沒有寫範圍的路由只接受 global 授權；處理窄範圍的路由要寫明 `['region']`、`['school']` 或兩者，沒寫到的範圍類型在該路由不算數（過濾後什麼都不剩 → 403）。測試（`api/test/school-roles.test.ts`）以「只有學校授權」的人走訪所有路由，只有列在清單上的可以回應。**順序是故意的**：不是員工的帳號永遠只得到 `errForbidden`，不會知道「少一把 passkey」。每個 `/admin` 路由都必須掛 `requirePermission`——測試 `every admin route is guarded by a permission` 走訪 `adminRoutes.routes`，缺一個就失敗（預設拒絕）。

| 路由                                                                                                        | 權限                                                            | 接受的窄範圍   | 範圍行為                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/me`                                                                                             | 任一 UniAuth 後台權限                                           | —              | 回自己的角色與有效權限                                                                                                                                                     |
| `GET /admin/staff/roles`                                                                                    | 任一員工                                                        | —              | 角色目錄（給「授予」表單）                                                                                                                                                 |
| `GET /admin/staff?user=&role=`                                                                              | `staff.read`                                                    | —              | 列出授權（含平台管理員）                                                                                                                                                   |
| `POST /admin/staff`                                                                                         | `staff.manage`                                                  | —              | 授予                                                                                                                                                                       |
| `DELETE /admin/staff/{id}`                                                                                  | `staff.manage`                                                  | —              | 撤銷；id 可為 `platform_admin:<userId>`                                                                                                                                    |
| `GET /admin/users`                                                                                          | `users.read`                                                    | —              | 只有 `platform_admin` 能不搜尋就列出全部帳號（分頁、總數、狀態篩選）；`user_support`、`auditor` 必須以 2 字以上搜尋，最多 50 筆，伺服器強制（見 [02](02-rpc-api.md) §6.4） |
| `GET /admin/users/{id}`                                                                                     | `users.read`                                                    | —              | —                                                                                                                                                                          |
| `POST /admin/users/{id}/lock｜unlock`                                                                       | `users.lock`                                                    | —              | —                                                                                                                                                                          |
| `GET /admin/users/{id}/sanctions`                                                                           | `users.read`                                                    | —              | —                                                                                                                                                                          |
| `POST /admin/users/{id}/sanctions`、`POST /admin/sanctions/{id}/lift`                                       | `security_lock`：`users.lock`；`ban`／`suspension`：`users.ban` | —              | 對員工帳號另需 `staff.manage`；對自己 409                                                                                                                                  |
| `GET /admin/sanctions/review-due`、`POST /admin/sanctions/{id}/review`                                      | `users.ban`                                                     | —              | 永久停權複審：列出逾 2 年未複審者／記錄一次複審（稽核 `admin.sanction_reviewed`）；只限生效中的 `ban`；對員工帳號另需 `staff.manage`                                       |
| `GET /admin/clients`                                                                                        | `clients.read`                                                  | —              | —                                                                                                                                                                          |
| `GET /admin/audit`                                                                                          | `audit.read`                                                    | school         | 學校授權只回那些學校的列（`school=` 再縮到其中一所），不含 IP 雜湊                                                                                                                                     |
| `GET /admin/terms`、`POST /admin/terms/{document}`                                                          | `terms.read`／`terms.publish`                                   | —              | —                                                                                                                                                                          |
| `GET /admin/settings`、`PUT /admin/settings/{key}`                                                          | `settings.read`／`settings.write`                               | —              | —                                                                                                                                                                          |
| `GET /admin/schools`                                                                                        | `schools.read`                                                  | school         | 只列自己的學校                                                                                                                                                             |
| `GET /admin/regions`                                                                                        | `schools.read`                                                  | school         | 地區與城市是公開資料，原樣回                                                                                                                                               |
| `POST /admin/schools`、`PUT /admin/schools/{id}`、`POST /admin/schools/import`、`GET /admin/schools/source` | `schools.write`                                                 | —              | —                                                                                                                                                                          |
| `GET /admin/schools/{id}/sso`、`POST …/sso/discover`、`GET …/sso/test/{testId}`                             | `schools.sso`                                                   | school         | 別校 → 404（§15）                                                                                                                                                          |
| `PUT /admin/schools/{id}/sso`、`DELETE …/sso/draft`、`POST …/sso/test`（需最近登入）                        | `schools.sso`                                                   | school         | 同上（§15）                                                                                                                                                                |
| `DELETE /admin/schools/{id}/sso`、`POST …/sso/draft/approve`（需最近登入）                                  | `schools.sso`                                                   | —              | 只有 global                                                                                                                                                                |
| `GET /admin/schools/{id}/staff`                                                                             | `school_staff.read`                                             | school         | 別校或不存在 → 404（§14）                                                                                                                                                  |
| `POST /admin/schools/{id}/staff`、`PATCH／DELETE …/staff/{grantId}`、`DELETE …/invitations/{id}`、`POST …/resend` | `school_staff.manage`（需最近登入）                        | school         | 同上（§14）                                                                                                                                                                |
| `GET /admin/student-id-requests`、`/{id}`、`/{id}/image`、`POST …/approve｜reject`                          | `student_id.review`                                             | region、school | **依範圍**（下）                                                                                                                                                           |
| `GET /admin/school-verifications`、`POST …/{id}/revoke`                                                     | `school_verification.read`／`.revoke`                           | region、school | **依範圍**（下）                                                                                                                                                           |

### 5.1 範圍的執行

權限的範圍 `{global, regions[], schools[]}` 由中介層放進 `c.get('scope')`（只含路由寫明的種類）；路由用 `reachOf(scope)`（`null`＝全部，否則 `{regions, schools}`）傳進 service，**在 SQL 裡過濾**：

- **觸及範圍**：資料列的學校在 `regions` 的地區內，**或**學校在 `schools` 內。同一人的地區授權與學校授權**相加**。
- **列表**：只回範圍內；`pendingCount` 也只算範圍內。只有地區授權的人指定範圍外的 `?region=` → **403** `admin.errRegionForbidden`；有學校授權的人則只是過濾。
- **單一物件**（詳情、照片、核准、拒絕、撤銷）：範圍外的物件對這個人**不存在** → **404** `common.errNotFound`（不洩漏存在）。照片：**先檢查範圍，才讀 R2 與寫「已檢視」稽核**，被拒的讀取不留稽核也不碰照片。
- **詳情裡的其他資料**：同一人的 `previousRequests` 只列範圍內的申請；申請人宣告的學校在範圍外時回 `null`。`otherAccountsSameStudentNumber` 是同校的，不外洩。
- 範圍＝`global` 的人看全部；沒有任何可用範圍＝沒有權限。

### 5.2 `GET /admin/me`

```jsonc
{
  "user": { "id", "email", "displayName" },
  "roles": [{ "id", "role": "student_id_reviewer", "scopeType": "region", "scopeValue": "TW" }],
  // 只列 UniAuth 後台權限（產品權限不在這裡）；後台據此決定顯示哪些頁面與按鈕（伺服器仍每個路由再檢查）
  "permissions": { "student_id.review": { "global": false, "regions": ["TW"], "schools": [] } },
  "products": [], // 有任何角色的產品（後台用來連到該產品的後台）
  "draftsWaiting": 0 // 等待核准的學校登入設定數；只給全域 `schools.sso`
}
```

沒有任何 UniAuth 後台權限（包含只有產品角色的人）→ 403 `common.errForbidden`；正式環境只用密碼登入 → 403 `auth.errSecondFactorRequired`（後台導向登入頁）。

### 5.3 授予與撤銷

- `POST /admin/staff` `{userId, role, scopeType?, scopeValue?}` → **201** `{id}`。`scopeType` 省略＝該角色的第一個允許範圍。錯誤：`common.errValidation`（`fields.role`／`scopeType`／`scopeValue`：未知角色、範圍不被該角色允許、地區或學校不存在、global 不可帶值）、`common.errNotFound`（對象不存在、已鎖定或已刪除）、`common.errConflict`（已有同一授權）。地區碼不分大小寫。
- `DELETE /admin/staff/{id}` → 204；不存在 404。**不能撤銷最後一位平台管理員**（409 `admin.errLastPlatformAdmin`）；其他撤銷包含自己的都可以。
- 只有 `staff.manage`（＝`platform_admin`）能改。每次寫稽核；產品角色另發事件（§7）。
- **鎖定員工要 `staff.manage`**：`user_support` 等 `users.lock` 的持有者只能鎖定／解鎖**沒有任何員工角色**的帳號（對平台管理員或任何持有授權的人回 403）。因為鎖定的帳號沒有任何權限，否則客服能繞過「不能撤銷最後一位平台管理員」把所有管理員停掉。

## 6. 產品怎麼問（RPC）

兩個 entrypoint（`UniBooksClient`、`UniCouClient`）都有（身分由 binding 決定）。只回帶有該產品權限的角色，且 `permissions` 只含該產品的部分：UniBooks 永遠看不到 UniCou 的角色與學校角色，只有 UniAuth 權限的角色哪個產品都看不到。`getStanding` 的 `staff` 同樣規則。

```ts
// 這個人在「這個產品」的全部角色與權限範圍；帳號鎖定／停用／刪除 → 空
getStaffScopes({ userId }) → Result<{
  roles: { role: string; scopeType: 'global'|'region'|'school'; scopeValue: string }[];
  permissions: Record<string, { global: boolean; regions: string[]; schools: string[] }>;   // 例 'unibooks.staff'
}>

// 單一檢查。permission 必須屬於自己的產品（'unibooks.*' 給 UniBooks…），否則 common.errForbidden
checkStaff({ userId, permission, regionCode?, schoolId? }) → Result<{ allowed: boolean; scope: Scope | null }>
```

- `allowed`：持有該權限，且（`global` 或 帶的 `regionCode`／`schoolId` 在範圍內；兩者都沒帶＝只問「有沒有」）。
- **UniBooks 的對應**：`unibooks.admin` ＝ 舊 `isAdmin`；`unibooks.staff` ＝ 舊 `isStaff`；`managedRegions` ＝ 該權限的 `scope.global ? null : scope.regions`（和現有 `managedRegions()` 同樣的語意）。`users.role` 與 `staff_managed_regions` 之後**不再是真相來源**，只可能留作快取。
- **UniCou 的對應**：`unicou.admin`＝平台管理員；`unicou.school.*` 的 `scope.schools`（或 `global`）＝各項工作可管理的學校，取代 `admin_scope`＋`users.school_id`（`unicou.school_admin` 暫時保留到資料搬完）。
- **快取建議**：產品的管理請求量低，**每個管理請求直接問**最簡單也最正確（RPC 是同一個 colo 的 service binding）。若要快取：只快取**「允許」**的結果，TTL ≤ 60 秒，key＝`userId`；收到 `staff.changed`（§7）就清掉該 `userId` 的快取。不要快取拒絕。帳號被鎖定時產品本來就會經 `account.locked` 事件與 `checkSession` 讓 session 失效。
- **第二因素**：RPC 只收 `userId`，不知道 session 有沒有 passkey。產品管理後台要自己在 session 端要求（UniCou 已有 `requireSecondFactor`／`ADMIN_PASSKEY_REQUIRED`；UniBooks 比照）。UniAuth 後台本身的登入方式規則由 UniAuth 執行（§5、§7.1）。

## 7. 事件 `staff.changed`

```ts
{
  type: "staff.changed";
  userId: string;
  product: "unibooks" | "unicou";
} // 帶 eventId、at，同其他事件
```

- 授予或撤銷**該產品的角色**、帳號刪除或合併而移除該產品的角色時發送；**送給角色涉及的每個產品**（`productsOf`；不看 `user_products`：被授權的人可能還沒用過該產品）。只有 UniAuth 權限的角色（`student_id_reviewer` 等）不發事件（UniAuth 每次都讀 D1）。
- 消費規則同其他事件：至少一次、無序、可重複；收到就丟掉該 `userId` 的快取，下次再呼叫 `getStaffScopes`。事件是快路徑，**真相永遠是 RPC**。

## 7.1 員工的登入方式：密碼以外都可以（2026-12-22 使用者決定，取代 A1「一定要 passkey」）

正式環境（`ENVIRONMENT=production`；本機開發與測試不適用）中，**只用密碼的登入永遠不帶員工權限**，passkey、Google、Apple、學校 SSO 都可以。以下稱這四種為「密碼以外的登入方式」。

- **管理後台**：session 的 `amr` 要有一種密碼以外的登入方式，否則 403 `auth.errSecondFactorRequired`。敏感操作的再次確認同理：密碼不算；後台可用 passkey，或另開登入視窗用 Google／Apple 等重新登入（`admin/src/lib/stepup.ts`、`pages/confirmed.astro`；後台本身不載入第三方程式）。
- **休眠**：持有產品角色但帳號只有密碼 → `getStaffScopes`／`getStanding` 回空的 `roles`／`permissions` 與 `dormant:true`（只看該產品的角色）；新增 passkey 或連結 Google／Apple 後 `standing_version` 增加並發 `standing.changed{reason:'passkey'}`，角色即時生效。
- **員工用密碼登入**（託管頁、產品 RPC、`reauthProof`）：有 passkey → 必須再過 passkey；沒有 passkey 但連結了 Google／Apple／學校 → 403 `auth.errStaffPasswordSignIn`；只有密碼 → 可登入，但角色休眠（才能去帳號頁新增）。`services/staff.ts: needsSecondStep`。產品因此不必自己看 `amr`。
- **不強制兩步驟驗證**：`passkey_required` 由員工自己決定；打開後密碼與學校登入要再過 passkey，已連結的 Google／Apple 不用。先前被自動打開的帳號可自行關閉。
- **舊 session**：員工新增第一種密碼以外的登入方式，或已有這種方式的帳號得到第一個角色時，`token_version+1`，讓只憑密碼開啟的產品 session 失效。
- **不自動連結**：Google／Apple／學校帳號只是 Email 相符時，不會自動連到員工帳號（403 `auth.errStaffLinkFirst`）；員工先登入再到帳號頁連結。員工也不能只憑密碼把連結換到另一個 Google／Apple 帳號。
- **不能自斷退路**：員工不能移除最後一種密碼以外的登入方式（409 `auth.errStaffPasskeyRequired`）。
- 平台制裁在生效的帳號沒有任何員工權限（`getStanding` 的 `staff` 為空）。

## 8. 帳號生命週期

- **刪除帳號**（`DELETE /me`）：同一個 batch 刪光 `staff_roles` 並清 `is_platform_admin`；之後對每個有角色的產品發 `staff.changed`。
- **合併**：被併入的帳號（`from`）的員工授權**一律刪除、不轉移**（合併不得交出權限）；留下的帳號保留自己的授權；`from` 的 `is_platform_admin` 清為 0；對 `from` 的產品角色發 `staff.changed`。若 `from` 才是員工，合併後要由平台管理員重新授予給留下的帳號。
- **鎖定／停用**：授權保留，但 `loadGrants` 回空（HTTP 為 401，因為 session 已被結束）；解鎖即恢復。
- **每日清理**（過期未確認的帳號）同步刪授權。
- **最後一位平台管理員**不可被撤銷；救援仍是 SQL（04 §5.2）。

## 9. 遷移（UniBooks／UniCou 既有管理員 → UniAuth 角色）

工具：`api/src/migrate/staff-roles.ts`＋`api/scripts/migrate-staff-roles.mjs`（不寫任何資料庫；有衝突時結束碼 1）。步驟見 [03-unibooks-migration.md](03-unibooks-migration.md) 〈員工角色〉。

| 來源                                             | 產生的授權                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| UniBooks `role='admin'`                          | `unibooks_admin`(global)＋`student_id_reviewer`(global)（他們今天就能審核）                                                  |
| UniBooks `role='staff'`＋`staff_managed_regions` | 每個地區：`unibooks_staff`(region)＋`student_id_reviewer`(region)；**沒有地區的 staff 不授予**（今天什麼都看不到），列入備註 |
| UniCou `admin`＋`admin_scope='platform'`／`'super'`| `unicou_admin`(global)                                                                                                       |
| UniCou `admin`＋`admin_scope='school'`           | `school_owner`(school=該校的 `schools.uniauth_id`)；沒有學校、沒連結或不在 UniAuth → 衝突；該校已有學校角色者不授予   |
| UniAuth 既有的 `unicou_school_admin`             | 換成 `school_owner`；該校已有學校角色者只刪舊列                                                                              |

- **不升級**：產品管理員**不會**變成 `platform_admin`；報告的 `platformAdminCandidates` 列出他們，由人決定（用 API 或 SQL 授予）。UniBooks admin 也**不會**自動得到 `verification_manager`、`terms_editor` 等：需要的話另行授予。
- **對人**：先以 id **且** e-mail 都吻合的 UniAuth 帳號；id 不存在才用 e-mail 且必須唯一；id 存在但 e-mail 不同、e-mail 對到多個帳號、找不到 → **衝突**，不猜。UniBooks 的 id 在帳號遷移時保留（03），所以通常直接吻合；UniCou 的 id 不一定，會走 e-mail（備註裡會寫「matched … by e-mail」）。
- 已停用／停權／刪除的帳號不授予（備註）。地區碼不在 UniAuth、`staff_managed_regions` 但角色是 `user`（忽略，備註）→ 前者是衝突。
- INSERT 全部 `ON CONFLICT DO NOTHING`＋決定性 id（`mig-<role>-<scope>-<scope_value>-<userId>`），可重跑；`granted_by='migration'`。

## 10. 管理後台應用程式與建置

- **位置**：repo 根目錄 `admin/`（Astro，靜態輸出）。`astro.config` 要設 `base: '/account/admin'`；以 `site`／`trailingSlash` 對齊 web（`html_handling: drop-trailing-slash`）。
- **API**：同源呼叫 `/account/api/admin/*`（既有路由不變，只是權限更細）。先 `GET /admin/me`，依 `permissions` 畫導覽；遇到 403 `auth.errSecondFactorRequired` 導向登入頁，用密碼以外的方式登入。
- **資產配置**：一個 Worker 只有一個 assets 目錄（`../web/dist`），所以**建置時把 `admin/dist` 併進 `web/dist/account/admin`**。根目錄 `package.json`：`npm run build` ＝ 建 web → `build:admin`→ `merge:admin`（`admin/dist` → `web/dist/account/admin`，用 `fs.cpSync`；先刪舊的目標）。`npm run check` 也會在 `admin/` 存在時跑它的 `check`。Astro 每次建置會清 `web/dist`，所以**一定要在 web 之後併**（`build` 已排好順序）。
- **標頭**：Workers assets 只讀 `dist/_headers`（根）。管理後台要自己的 CSP 時，在 `admin/public/_headers` 以**絕對路徑**寫（`/account/admin/*`），`merge:admin` 會把它**附加**到 `web/dist/_headers` 並從複製的目錄移除（重複執行不會重複附加）。
- **路徑**：`/account/admin`、`/account/admin/…` 由 assets 直接服務（`wrangler.jsonc` 的 `run_worker_first` 只有 API 與 well-known）；與 web 既有的 `/account/admin-terms`、`admin-school-ids`、`admin-school-verifications` 不衝突（那三頁已由後台取代，舊網址由 `web/public/_redirects` 301 導向）。

## 11. 啟動第一位平台管理員

仍是 SQL（`UPDATE users SET is_platform_admin = 1 WHERE email = '…'`，04 §5.2）；之後的授權都用 `POST /admin/staff`。正式環境該帳號要先在 UniAuth 註冊 passkey 或連結 Google／Apple（只用密碼的 session 進不了 `/admin/*`）。**不要**透過 API 以外的方式改 `staff_roles`，除了遷移工具與緊急修復（會留在 D1 的 time travel，但沒有稽核列）。

## 12. 稽核

`admin.staff_granted`、`admin.staff_revoked`（`actorKind:'admin'`、`targetId`＝被授權者）、`admin.student_id_approved／rejected／image_viewed`（actor＝審核者）、`admin.school_verification_revoked`。對學校、其登入設定、審核／驗證的管理動作，以及學校範圍的授權，稽核列帶 `school_id`（批次匯入只在恰好改到一所學校時帶）；持學校授權者的 `GET /admin/audit` 只看得到這些列。被範圍拒絕的請求**不寫稽核**（它們沒有動到任何東西）；若要監控探測行為，看 403／404 的存取記錄（observability）。

## 13. 待決與未驗證

- `verification_manager` 的地區範圍用在「撤銷」；**讀取** `edu_email`／學號不在列表回應中（維持 06 §7 的形狀）。
- 授權目前**沒有到期日**；需要時加 `expires_at` 欄位（不用重建表）。
- 「授予」沒有要求最近重新登入（`requireRecent`）；正式環境已經不接受只用密碼的 session。
- 未驗證：正式環境的 passkey 閘門（本機 `ENVIRONMENT=development` 不要求）；產品端（UniBooks、UniCou）實際改呼叫 RPC；真實 Workers 環境中的 RPC 與事件投遞。

## 14. 學校管理員與邀請

- 學校角色只有 `school_owner`、`school_it`、`school_academic`；這些路由碰不到其他角色的授權（404）。`GET /admin/staff`（平台）照常列出它們。
- **邀請**：7 天有效，只存 token 的雜湊；每個地址、學校、角色只有一筆未接受的邀請，再邀一次就換 token 與時間。平台管理員對「已確認 Email 的現有帳號」直接授予並寄信通知；學校負責人一律只建立邀請，回應與清單不因該地址有沒有帳號而不同。
- **上限**：每校 20 筆未過期的待回覆邀請（`admin.errInviteLimit`，寫在敘述裡）；每校每天（UTC）30 封邀請信、每個地址沿用 `mailCap`（`common.errThrottled`）。
- **接受**：session 的 Email 必須就是受邀地址且已確認（否則 `admin.errInviteOtherAddress`）；另依員工登入規則（§7.1、加強驗證時限）。錯誤、過期、撤回、用過一律 `admin.errInviteInvalid`。認領與授予是同一個敘述。已有該角色時只用掉邀請。
- **邀請人失去資格**：接受當下，寄出邀請的人必須仍是該校負責人或平台管理員，且帳號可用；否則邀請失效（清單顯示為過期），由有資格的人重寄即可再用。
- **最後一位負責人**：學校自己的人不能移除、降級最後一位帳號可用的 `school_owner`（含放棄自己的），回 409 `admin.errLastSchoolOwner`；先鎖學校列，再以帶條件的寫入。global 授權（平台）可以；刪除帳號與合併不受限。
- **放棄自己的角色**：`GET /me/school-roles`、`DELETE /me/school-roles/{grantId}`（需最近登入），三種角色都可用。
- **帳號生命週期**：邀請綁地址，不隨刪帳或合併移動；合併丟棄被併帳號的授權（§8）。過期 30 天、接受 30 天後由每日清理刪除。
- **稽核**（帶 `school_id`）：`admin.school_staff_invited`、`…_invite_resent`、`…_invite_withdrawn`、`…_invite_accepted`，授予與撤銷沿用 `admin.staff_granted`／`staff_revoked`。`detail` 只放遮罩後的地址，不放 token。

## 15. 學校的登入設定

以密碼查核的學校（`way: password`，[18](18-school-password.md)）同一套草稿、核准與密鑰規則；測試改用管理員自己的帳密。

- **兩類欄位**。信任欄位：issuer、四個端點、scopes、claims、信箱網域、client ID。自有欄位：按鈕文字、開關、新密鑰（token 端點與 client ID 不變時）。
- **global 授權**存檔即生效（等於已核准），同一交易丟掉該校草稿。
- **學校授權**：自有欄位立即生效；任何信任欄位有異動，整組信任設定（含有給的新密鑰）寫成草稿（版本號變大），現行設定不動；信任欄位改回與現行相同就丟掉草稿。沒有核准過設定時 `enabled: true` 回 409 `admin.errSsoNotApproved`，按鈕文字要等核准後再存（草稿不收自有欄位）。
- **核准** `POST …/sso/draft/approve {version}`：只有 global；版本不是看到的那一版回 409；儲存時的規則全部再查一次；`enabled` 維持原值，第一次核准建立的是關閉的設定。
- **密鑰只送到它被輸入時的 origin**：token 端點換 origin 要重新輸入；草稿沒有新密鑰且 origin 相同時沿用現行密鑰（不複製）。
- 所有寫入先鎖學校列，並以讀到的現行列為條件；期間有人改過回 409 `common.errConflict`。
- **測試登入**：有草稿用草稿，否則用現行設定（停用中也可以）；不建立帳號、identity、session，不寄信。結果（claims 最多 4 KB，不含任何 token）保留 10 分鐘，只有發起人能讀一次。
- 稽核（帶 `school_id`，`detail` 只記欄位名）：`admin.school_sso_updated`、`_drafted`、`_approved`、`_draft_deleted`、`_tested`、`_deleted`。
