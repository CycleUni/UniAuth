# 16. 身分服務加固（2026-12）

本文件記錄 `fix/identity-hardening` 分支的行為變更、新增的設定值，以及一個**只能靠部署架構解決**的風險（§7）。每一節標明「預設值」與「上線前要確認的事」。

## 1. 事件 outbox 補齊

`account.deleted`、解除處分／解鎖（`account.unlocked`、`sanction.lifted`）、站務角色授予與撤銷（`staff.changed`）、帳號合併（`account.merged`、`staff.changed`、`standing.changed`）、學校宣告／驗證／審核的事件，現在都跟狀態變更寫在**同一個交易**裡（`eventIntent`），與處分建立、`publishTerms`、`importSchools` 相同。交易外的 `publishEvent` 只是快速路徑，漏送的由 outbox 排程補送。`eventIntent` 新增 `when` 條件：只有條件在交易內成立才寫 outbox（例如「這次解除確實是我們做的」）。合併後的 `republishSchoolState` 仍是先送後讀（它讀的是提交後的狀態）。

## 2. 站務工作階段與二次驗證

| 設定 | 預設 | 意義 |
| --- | --- | --- |
| `STAFF_SESSION_HOURS` | 8 | 站務人員工作階段**絕對**壽命（自登入起） |
| `STAFF_IDLE_MINUTES` | 60 | 站務人員工作階段**閒置**上限 |
| `STAFF_STEPUP_MINUTES` | 15 | 高風險操作要求 `authTime` 在這段時間內 |

逾時回 `auth.errStaffSessionExpired`（401；非站務人員不會得知任何事）。高風險操作（設定／刪除學校 SSO 密鑰、授予／撤銷站務角色、檢視學生證照片）回 `auth.errRecentSignInRequired`，後台跳出重新驗證視窗（passkey，或另開視窗用 Google／Apple 等重新登入；密碼只在非正式環境可用），完成後**自動重試同一個請求**，表單內容不會遺失。正式環境下，被要求 passkey 的站務人員只能用 passkey 重新驗證。API：`POST /admin/reauth`；稽核 `admin.step_up`。

## 3. client 設定的嚴格驗證

- 全部是部署設定（`api/wrangler.jsonc`），後台與管理 API 都不能改；不合規則的項目不生效並記警告。
- `CLIENT_REDIRECT_URIS` 與 `CLIENT_ORIGINS`（允許的來源）：只收 `https:`；`http:` 只限 `localhost`、`127.0.0.1`、`[::1]` 且**正式環境不收**；不收萬用字元、帳密、fragment、反斜線、空白與控制字元；origin 必須等於 `url.origin`。
- 自訂 scheme（原生 app）：可以列在 `CLIENT_REDIRECT_URIS`；瀏覽器會執行或開啟內容的 scheme（`javascript:`、`data:`、`file:`…）不收。
- Google audience 必須是 `*.apps.googleusercontent.com` 形式；Apple audience 為合法的 services/bundle id。

## 4. Google ID token 的 nonce

Google 和 Apple 的 ID token 一律要求 nonce，沒有例外（舊原生 app 的豁免已於 2026-12-28 移除）。

## 5. 以 Email 綁定第三方身分

- 帳號有 `passkey_required` 時，**不會**因為 Email 相符就自動綁定 Google／Apple／校園 SSO，回 `auth.errSecondFactorRequired`，要先用 passkey 登入再從帳號頁綁定；什麼都不寫入。（**已連結**的學校登入會進第二步，已連結的 Google／Apple 直接登入，見 [02](02-rpc-api.md) §6.2。）
- 同樣的帳號也不能**只憑密碼**把 Google／Apple 換綁到另一個帳號（`rebind` 回 `auth.errSecondFactorRequired`）：已連結的 Google／Apple 登入不再要求 passkey，否則知道密碼的人換綁後就能繞過第二步。
- 每一次綁定（Email 相符、帳號頁綁定、校園 SSO 綁定）都寄一封 `security_notice`（`identityLinked`）到該帳號的信箱，語言依帳號 locale（zh-TW、zh-HK、en）。佇列失敗不影響登入。

## 6. 較小的項目

- **稽核 IP 雜湊的鹽改為每週**（不再每天）。只能比對同一週內的事件。隱私文字要跟著寫「每週」（見 [13](13-privacy-text-gaps.md)）。
- **CSRF 防護**（`middleware/origin.ts`）：帶 session cookie 的寫入請求必須是 `Content-Type: application/json`（否則 415），且瀏覽器（`User-Agent` 含 `Mozilla/`）若同時沒有 `Origin` 與 `Sec-Fetch-Site` 會被拒（403）。沒有 cookie 的請求與非瀏覽器用戶端不受影響。
- **邊緣快取**：`GET /config`、`/schools`、`/sso/schools` 用 `caches.default` 快取 5 分鐘（`lib/edgeCache.ts`，做法同 UniCou）。發布條款、匯入學校、改校園 SSO 設定時會清除**當下資料中心**的快取，其他資料中心最多 5 分鐘後追上。`EDGE_CACHE=0` 可關閉（測試預設關閉）。
- 前端：授權頁換語言不再重新載入（重新載入會再送一次 `/authorize`）；登入頁並行取得 `/config` 與 `/sso/schools` 並預留版面；後台表格第一欄是真正的按鈕（Enter／Space）；表單欄位有錯誤行、`aria-describedby`／`aria-invalid`，送出前先在本機驗證並聚焦第一個錯誤欄位。

- **日誌不含個資**：查詢失敗的錯誤在 `db/index.ts` 拿掉參數值，`lib/describeError.ts` 再拿掉 Postgres 引用的資料列與值；`wrangler.jsonc` 關閉 invocation log（完整網址含信中連結的一次性 token）。
- **學校登入的新帳號**：Email 不在該校網域、學校也沒有標示 `email_verified` 時不建立帳號（`auth.errSchoolSsoFailed`），避免有人用自己填的地址占走別人的 Email。有標示也只建立**未確認**帳號，由 UniAuth 自己寄確認信；別的方式（重設密碼、註冊、Google…）證明信箱的人接手帳號並移除學校 identity。14 天沒確認就清掉。
- **學校端點的規則**（`lib/oidc.ts` `isSafeEndpoint`，儲存、探索與每次對外請求都查，平台管理員也一樣）：`https`、預設埠、無帳密、不是 IP（任何寫法）、不是 `localhost`／`.local`／`.internal`／單一標籤、不是我們自己的網域（由 `SITE_ORIGIN` 推得）。授權端點也查。規則上線前存下、不符合的設定，登入回 `auth.errSchoolSsoFailed`；上線後用下列查詢找出來，請學校改：

  ```sql
  SELECT s.school_id, e.field, e.url
  FROM school_sso s,
    LATERAL (VALUES ('authorization_endpoint', s.authorization_endpoint), ('token_endpoint', s.token_endpoint),
                    ('userinfo_endpoint', s.userinfo_endpoint), ('jwks_uri', s.jwks_uri)) AS e(field, url)
  WHERE e.url IS NOT NULL AND (
    e.url !~* '^https://([a-z0-9-]+\.)+[a-z0-9-]+([/?#]|$)'             -- not https, user info, port, IP in brackets, single label
    OR e.url ~* '^https://[0-9.]+([/?#]|$)'                              -- IPv4
    OR e.url ~* '^https://[^/?#]*\.(localhost|local|internal)([/?#]|$)'
    OR e.url ~* '^https://([^/?#]*\.)?cycleuni\.com([/?#]|$)');          -- SITE_ORIGIN 的網域
  ```

- **學校登入不超出該校**：`emailDomains` 只能是該校網域或其子網域，儲存時與每次登入都檢查；學校失去某網域（或規則上線前存下的外部網域）後，立即不再依該網域的 Email 綁定既有帳號，已以 `sub` 綁定的人不受影響。對學校端點（token、userinfo、JWKS）的請求不跟隨轉址，回應上限 256 KB，任一違反回 `auth.errSchoolSsoFailed`。token 端點換 origin 時不沿用已存的密鑰。

**學校密碼經過本站時**（[18](18-school-password.md)）。我們短暫持有的是人在學校系統的密碼：只在該次請求的記憶體裡，送往經核准的公開 HTTPS 位址或 LDAPS（憑證須受公開信任），不跟隨轉址；不進 log、錯誤訊息、稽核、信件、KV、Durable Object、網址，也不存成本站密碼。問學校之前先以學校帳號佔名額（15 分鐘 5 次），每校每分鐘 120 次，連續 5 次沒回應斷路 30 秒。測試涵蓋「任何寫下來的東西裡沒有密碼」。仍存在的風險：學校的位址不分對錯都回成功時任何人都進得去（`http` 請設成功欄位；管理員測試會以亂數密碼再試一次）；以學校密碼登入記為 `sso`，但它只是單一因素。

## 7. 共用 origin 的風險（只能靠部署架構降低）

身分服務與官網都在 `cycleuni.com`（身分服務在 `/account/*` 與 `/account/api`）。這代表：

1. **同源 XSS**：官網上**任何一頁**（包含 About、部落格、第三方嵌入）只要有 XSS，攻擊者的腳本就是 `cycleuni.com` 同源，可以直接呼叫 `/account/api`（cookie 自動帶上；`SameSite` 與 CSRF 檢查擋不住同源請求），例如改 Email、加 passkey、讀個資。§6 的 CSRF 檢查**無法**防這一點。
2. **Cookie tossing**：`cycleuni.com` 底下任何子網域或路徑若能設 cookie，可以對 `cycleuni.com` 種下同名的 cookie 覆蓋或固定住 session（session fixation）。`__Secure-` 前綴擋得住非 HTTPS 來源，擋不住「同網域上的另一個 HTTPS 子網域」。

**緩解計畫（由近到遠）**

| 階段 | 做法 | 備註 |
| --- | --- | --- |
| 現在 | 官網與 `/account` 都套嚴格 CSP（無 `unsafe-inline`，web 已有 `verify-dist` 檢查）；官網不放使用者內容、不載入第三方腳本；站務後台的高風險操作要重新驗證（§2），縮小一次 XSS 的可造成傷害 | 已完成部分：`/account` 的 CSP；待辦：官網側的 CSP |
| 短期 | session cookie 改用 `__Host-` 前綴（必須 `Secure`、`Path=/`、**不能有 `Domain`**），擋掉子網域種 cookie；需要同時把 cookie 路徑從 `/account` 改為 `/`，要先評估對官網其他路徑的影響 | 現行 `__Secure-ua_sid` 的 `Path` 限制在 `/account` 一帶，`__Host-` 要求 `Path=/`，所以要一併改 |
| 中期 | 身分服務搬到**專用子網域**（例如 `accounts.cycleuni.com`）：官網的 XSS 不再同源；WebAuthn 的 RP ID 與相關 origin（`/.well-known/webauthn`）要一起規劃，**已註冊的 passkey 綁 RP ID，搬網域前要確認 RP ID 仍是 `cycleuni.com`（子網域可用父網域當 RP ID）** | 這是影響最大的一步，需要產品端的 redirect URI、CORS、cookie 範圍同步調整 |
| 長期 | 官網（靜態內容）與身分服務使用不同的 registrable domain，完全隔離 | 若有網域預算再做 |

在中期方案完成之前，這個風險是**已知且被接受的殘餘風險**；§2 的二次驗證與稽核是主要的補償控制。
