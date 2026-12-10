# 託管頁設計規劃

範圍：`web/` 的 CycleUni 帳號託管頁（`cycleuni.com/account/*`）。本文件是整個託管頁的設計規劃：目標、使用者與旅程、資訊架構、逐頁線框、元件、token、深色模式、響應式、無障礙、文案（zh-TW／zh-HK／en）、狀態與待決事項。

**一句話**：CycleUni 是 UniBooks 與 UniCou 共同的母帳號，頁面要看起來像同一家人，但**不搶產品的戲**：紙與墨，一條條細線，沒有卡片陰影、漸層、膠囊按鈕、裝飾圖示。

## 0. 設計依據（先看過現有的設計系統）

本規劃不另創風格，依下列既有來源（路徑相對於 `GitHub/`）：

| 來源 | 看到什麼 | 怎麼用 |
| --- | --- | --- |
| `CycleUniProject/About/docs/.vitepress/theme/custom.css` | CycleUni 自己的網站（服務條款、隱私權聲明，授權頁的閱讀視窗就嵌這個）。採 UniCou 的「Handout」方向：暖紙、墨色文字、**以 1px 線條取代陰影**、**無陰影、無漸層、無膠囊**、一個藍墨強調色、標題用 Noto Serif TC Bold、內文 Noto Sans TC、tabular-nums。 | **主要依據**：帳號頁與它同一個網站家族，調性、色盤、圓角、深色都直接採用 |
| `UniCou/app/lib/core/theme/tokens.dart`、`app_colors.dart` | Handout 的原始 token：`AppRadius`（button／input 6、card 8、dialog 12、tag 2）、色盤、語意色三件組（色／淡底／淡底上的字） | 圓角與語意色來源 |
| `UniBooks/client/src/styles.css` | 全站 token：色彩、`--space-1..8`（4／8／12／16／24／32／48／64）、字級 `--text-xs..3xl`（12／13／14／16／18／20／24／32）、`--tap-min: 44px`、`--motion-fast/base`、全域 `:focus-visible`（2px accent 外框、offset 2）、`--line` 只作裝飾、**互動邊界一律用 `--line-strong`**（WCAG 1.4.11） | 色彩共同值、間距、字級、焦點環、「線的兩種粗細」規則 |
| `UniBooks/client/src/app/shared/ui/button.component.ts`、`input.component.ts` | 按鈕：最小高 40px（觸控裝置 44px）、14px／500、圓角 6px、變體 primary／ghost／secondary／danger／outline；輸入框：40px、1px `--line-strong`、6px | 按鈕與輸入框規格 |
| `UniBooks/client/src/app/features/auth/auth-form.component.*` | 產品端登入頁：400px 欄、標籤 14px／500 在輸入框上、欄位提示 12px muted、「登入即表示同意…」一行小字、Turnstile 預設零高度 | 登入表單結構與細節 |
| `UniBooks/client/src/app/shared/ui/layout.component.*` | 標題列（標誌＋Fraunces／Noto Serif TC 字樣 20px 600）、頁尾（品牌＋一句話＋服務條款／隱私權連結＋語言／主題選擇） | 頁首與頁尾外框 |
| `UniBooks/client/src/app/core/about-site.ts` | CycleUni 的服務條款與隱私權在 `https://cycleuni.com/about/`（中文在根、英文在 `en/`） | 頁尾連結（實際網址由 `/config` 的 `about.cycleuni` 給，不寫死） |
| `UniBooks/client/AGENTS.md` | 顏色、陰影、圓角、字級一律用 CSS 變數；工程不得自創品牌色 | 本專案同規則：元件只讀 token |

**不採用的**：UniBooks 的綠色強調色與 16px 的浮動卡片（那是 UniBooks 自己的個性；帳號頁屬 CycleUni，與 About 站一致用藍墨與 8px／線條）；UniBooks 的暖橘 `--brand-warm`（產品色）；Fraunces 字型（只用在 UniBooks 字樣）。

**沒有的**：CycleUni **沒有自己的標誌或字標檔案**（UniBooks 有 `public/icons/logo-mark.svg`、`wordmark.svg`，About 站只有文字標題「CycleUni 帳號」）。本設計**不自創標誌**：頁首用文字字標「CycleUni」，見待決事項 Q1。

## 1. 目標與非目標

目標

1. 學生從產品跳來登入，**三步內回到產品**；知道自己是在登入哪個產品。
2. 信中連結的頁面（確認 Email、重設密碼）永遠有明確結果與下一步。
3. 帳號管理頁讓人一眼看到「我是誰、有哪些登入方式」，再往下改。
4. 與 UniBooks／UniCou／About 看起來是同一家人。
5. 繁中（台灣）、繁中（香港）、英文各自完整，**同一時間只顯示一種語言**，無語言閃爍。
6. WCAG 2.2 AA。

非目標：不做品牌行銷頁；不做主題切換按鈕（跟隨系統）；不在帳號頁內加入產品功能；不引入 UI 框架、網路字型或圖示庫（CSP：`default-src 'self'`、無 `unsafe-inline`）。

## 2. 使用者與旅程

| 使用者 | 從哪來 | 旅程 |
| --- | --- | --- |
| 學生（多數，手機為主） | 產品的「登入」→ `/account/login?return=/account/authorize?client_id=…` | 登入（密碼／Google／Apple／passkey／學校）→ 授權頁自動導回產品；第一次或條款更新時多一步同意 |
| 新使用者 | 登入頁的「建立帳號」 | 註冊 → 收驗證信 → 點連結確認 → 登入 |
| 忘記密碼的人 | 登入頁 | 填 Email → 收信 → 點連結 → 設新密碼 → 登入 |
| 收信的人 | 信中連結 | `/verify-email`、`/confirm-email`、`/reset-password`：看到處理中 → 成功或失敗 → 下一步 |
| 管理帳號的人 | `/account` | 看總覽 → 改資料／密碼／passkey → 看裝置 → 必要時刪除帳號 |
| 同意條款的人 | 授權頁偵測到未同意或有新版 | 看列表 → 閱讀 → 勾選 → 同意並繼續 |
| 管理員（極少） | `/account/admin-terms` | 看各文件現行版本與同意人數 → 發布新版（有二次確認） |
| 收到學校信箱驗證信的人 | 信中連結 `/account/verify-school-email?id=…&token=…` | 看到處理中 → 成功（學校、地區、到期日）／已驗證過／連結失效 → 回到 UniBooks |
| 審核學生證的管理員 | `/account/admin-school-ids` | 篩選（預設待審核）→ 開啟申請看照片與重複學號提示 → 核准，或填原因後拒絕 |
| 處理學校驗證的管理員（客服） | `/account/admin-school-verifications` | 篩選 → 撤銷有效驗證（填原因、確認對話框）|

## 3. 資訊架構與網址

```
/account                    帳號首頁（需登入；未登入導到 login，return 回來）
/account/login              登入
/account/register           註冊
/account/forgot-password    忘記密碼
/account/reset-password     重設密碼（信中連結）
/account/verify-email       確認 Email（信中連結）
/account/confirm-email      確認新 Email（信中連結）
/account/authorize          授權＋同意條款（產品導來；多半只閃過「處理中」）
/account/verify-school-email 確認學校信箱（信中連結；只由頁面 POST，連結被掃描器 GET 不會消耗）
/account/admin-terms        條款版本（管理員）
/account/admin-school-ids   學生證審核（管理員）
/account/admin-school-verifications  學校驗證與撤銷（管理員）
```

網址、元素 id、`data-t` key、API 呼叫皆不變。三個管理員頁共用頁籤導覽（`AdminNav`，同帳號首頁的頁內導覽樣式，永遠橫排）；非管理員（403）只看到「需要管理員權限」，未登入導到登入頁後回來。

全站外框：頁首（字標、語言）／內容／頁尾（服務條款、隱私權聲明）。帳號首頁另有頁內導覽。

## 4. 版面原則

- **紙與線**：頁面底 `--paper`，區塊用 1px `--line` 分隔；需要「面」的地方（表單面板、對話框）用 `--card` ＋ 1px 邊線，**不用陰影**。
- **內容優先**：認證頁沒有「浮在色塊上的卡片」，表單直接坐在紙上，靠標題、細線和間距建立層次。
- **層次**：標題（襯線）> 區塊標題 > 欄位標籤 > 說明。每頁只有一個主要按鈕。
- **對齊**：左對齊（登入頁沿用 UniBooks 的 400px 欄，但不置中標題）。
- **不放**：副標題行銷句、重複說明、裝飾圖示／emoji、漸層、光暈、膠囊按鈕。

## 5. 逐頁線框

### 5.1 外框

```
┌───────────────────────────────────────────────────────────┐
│ CycleUni 帳號                              [ 繁體中文(台灣) ▾ ] │  ← 頁首 56px，底線 1px
├───────────────────────────────────────────────────────────┤
│                         (內容)                              │
├───────────────────────────────────────────────────────────┤
│ CycleUni   服務條款  隱私權聲明                              │  ← 頁尾：頂線 1px，14px
└───────────────────────────────────────────────────────────┘
```
字標「CycleUni」用標題字（襯線 700，18px，字距 .01em，同 About 的 `VPNavBarTitle`），後接 muted 的頁面領域「帳號」。頁尾連結由 `/config.about.cycleuni` 組成，取得前隱藏（不放死網址）。

### 5.2 登入（`login`）

```
  登入以繼續使用 UniBooks            ← 只在 return 指向授權且 client_id 已知時出現（kicker，13px muted）
  登入                              ← h1 襯線 24px
  Email
  [______________________]
  密碼                      忘記密碼
  [______________________]
  [ Turnstile（需要時才佔高度）]
  [          登入          ]       ← 主要按鈕，滿版（手機）／400px
  ───────────── 或 ─────────────
  [ Google ]                       ← 社群登入：次要按鈕（ghost），同高（有設定時才出現）
  [ 使用 passkey 登入 ]
  [ 使用學校帳號 ]
  還沒有帳號？ 建立帳號
```
連結「忘記密碼」「建立帳號」放在主要按鈕下方，各為 44px 點擊高度（觸控）。

### 5.3 註冊、忘記密碼、重設密碼

同登入的單欄結構：h1、欄位（顯示名稱、Email、新密碼；密碼規則在標籤上）、Turnstile、主要按鈕、訊息、底部一個連結（登入）。重設密碼只有新密碼一欄。

### 5.4 單一目的頁（確認 Email／確認新 Email）

```
  確認 Email
  ⟳ 處理中…                         ← 訊息條（loading）；結果出來後變 成功／失敗
  登入                              ← 下一步連結（主要樣式的連結按鈕）
```
載入時就有「處理中」，不出現空白頁。

### 5.5 授權與同意（`authorize`）

大多數情況只看到「處理中」並跳回產品。需要同意時：

```
  繼續使用 UniBooks 前，請閱讀並同意以下條款      ← h1（key: continueAs → "繼續"）；下方一行 kicker 說明產品
  ┌──────────────────────────────────────────────────────┐
  │ ☐ 我已閱讀並同意 CycleUni         版本 2026-12-01      │
  │    [服務條款] [隱私權聲明]                              │
  ├──────────────────────────────────────────────────────┤
  │ ☐ 我已閱讀並同意 UniBooks         版本 2026-12-01      │
  │    [服務條款] [隱私權聲明]                              │
  └──────────────────────────────────────────────────────┘
  [        同意並繼續        ]
```
一份文件一列，列內：核取方塊整列可點（44px）、版本、兩個閱讀按鈕（開啟閱讀對話框：標題列＋iframe，手機近全螢幕，傳 `theme=light|dark`）。列表為一個 1px 邊線面板，列間 1px `--line`。

### 5.6 帳號首頁（`/account`）

桌面（≥ 880px）：

```
 帳號                                                     
 ┌──────────┐  ┌───────────────────────────────────────────────┐
 │ 總覽      │  │ 設  設計 Tester                                  │
 │ 個人資料   │  │    design.test@example.com  [未驗證]            │
 │ 登入方式   │  │ ─────────────────────────────────────────────  │
 │ Passkey   │  │ Email        design.test@example.com 未驗證      │
 │ 登入裝置   │  │ 登入方式      密碼、Google                       │
 │ 產品與條款 │  │ Passkey      1 把                              │
 │ 刪除帳號   │  │ 使用中的產品   UniBooks                          │
 └──────────┘  ├───────────────────────────────────────────────┤
   (sticky)     │ 個人資料                                         │
                │ 說明一行                                         │
                │ 顯示名稱 [______]   語言 [______]                 │
                │ 名 [____]  姓 [____]                  [ 儲存 ]    │
                │ ─ 使用者名稱 ─ … ─ Email ─ …                      │
                ├ 登入方式 … 列表（名稱／細節／[移除]）…              │
                └ …                                              ┘
```
手機（< 880px）：頁內導覽變成橫向文字連結列（底線標示，不是膠囊）；區塊單欄；列的動作按鈕換行。每個區塊：h2（襯線）＋ 1px 面板（`--card`）內放列或表單；區塊之間以間距分隔，**不是等重的卡片堆疊**：「總覽」是標題區，「刪除帳號」是最底、紅邊的獨立區。

回饋：頁面頂端貼頂訊息條（sticky），儲存成功／失敗皆在視野內。

### 5.7 條款管理（`admin-terms`）

每份文件一個面板：h2「UniBooks：2026-12-01」、一行統計、發布表單（版本、說明、按鈕）、版本歷史表（版本、時間、說明）。與一般頁同樣式。

### 5.8 學校信箱確認（`verify-school-email`）

與 §5.4 同型。載入時讀 `id`、`token`，**立刻**用 `history.replaceState` 把兩者從網址移除，再 `POST /account/api/school/email/confirm`（只有 POST，信件掃描器 GET 連結不會消耗 token）。回應只有學校 id 與地區代碼，沒有學校名稱（HTTP 沒有學校清單，見待決 8），所以顯示 `TW-NTU（TW）`。

```
  確認學校信箱
  ✓ 學校信箱驗證完成：TW-NTU（TW），有效至 2028/12/10 下午8:57。     ← status 'verified'（無到期日時省略「有效至」）
  你可以回到 UniBooks 繼續使用。
  前往帳號
```
已驗證過（`status:'already'`）顯示「這個學校信箱已經驗證過了：…」同樣是成功樣式；失效、過期、被新連結取代為紅色「連結已失效或已使用過。」；地址被占用、學校未支援等沿用 `school.err*` 的文案（§10.3）。

### 5.9 學生證審核（`admin-school-ids`）

```
  條款版本  [學生證審核]  學校驗證          ← AdminNav
  學生證審核
  ┌ 篩選 ───────────────────────────────────────┐
  │ 狀態 [待審核 ▾]  地區代碼 [__]  學校代碼 [____]  [套用篩選] │
  └─────────────────────────────────────────────┘
  待審核 2 件                                   ← pendingCount（全部待審，不受篩選影響）
  ┌─────────────────────────────────────────────┐
  │ B12345678                      [待審核] [查看] │
  │ Amy Lin, amy@example.com                      │
  │ TW-NTU（TW），送出於 2026/12/10 …              │
  ├─────────────────────────────────────────────┤
  │ …                                             │
  └─────────────────────────────────────────────┘
  [載入更多]                                    ← 滿 50 筆才出現；以最後一筆 createdAt 作 before
```
「查看」開啟對話框（≤ 640px，手機近全螢幕，可捲動）：使用者、學號、學校（名稱、id、地區）、使用者宣告的學校、狀態、送出／審核時間、拒絕原因、這位使用者的其他申請、**同校同學號的其他帳號**（重複使用提示）、學生證照片、拒絕原因欄位（必填 ≤ 500）、`核准`（原生確認）與 `拒絕`（紅邊）。已決定的申請不顯示表單與照片。
照片：對話框開啟後才以 `fetch`（帶 cookie、`cache: 'no-store'`）取 `GET /admin/student-id-requests/{id}/image`（每次讀取伺服器端寫稽核），轉成 blob 網址放進 `<img>`；對話框關閉、改看別筆或離開頁面時 `URL.revokeObjectURL`，進行中的請求以 `AbortController` 取消。CSP 因此在 `img-src` 加 `blob:`（只有圖片，script／style 不變）。
結果：成功關閉對話框、重載列表並在頁首顯示「已核准。」／「已拒絕。」；失敗（例如 `school.errAlreadyDecided`、`school.errStudentNumberTaken`）顯示在對話框內，對話框不關。

### 5.10 學校驗證（`admin-school-verifications`）

篩選：驗證狀態（預設有效）、使用者 ID、地區、學校。列：`TW-NTU（TW），學校信箱`、使用者、驗證與到期時間、（已撤銷者）撤銷時間與原因；右側狀態標章（有效／已過期／已撤銷）與 `撤銷驗證`（只有仍有效者）。撤銷開啟確認對話框：說明後果（使用者失去該地區驗證並收到通知信）、原因欄位（必填 ≤ 200）、`撤銷驗證`（紅邊）／`取消`。分頁同 §5.9。

## 6. 元件清單

| 元件 | 變體／狀態 | 規格（來源） |
| --- | --- | --- |
| 頁首 | 預設 | 56px、`--paper`、底線 `--line`；字標＋語言選單 |
| 頁尾 | 預設 | 頂線、14px、連結 `--ink-soft`，hover `--accent`（UniBooks `.footer-links`） |
| 語言選單 | 預設／聚焦 | 原生 `<select>`，40px（觸控 44px），1px `--line-strong`，6px |
| 按鈕 | primary／secondary（ghost 邊線）／danger（邊線紅字）／sm；預設、hover、active、focus-visible、disabled（.5） | 40px／觸控 44px、14px／500、6px（UniBooks `UiButton`）；primary 底 `--accent`、字 `--on-accent`（About） |
| 連結按鈕 | primary | 同按鈕，`<a>` |
| 欄位 | 預設、聚焦、禁用；錯誤由訊息條承擔 | 標籤 14px／500 在上、輸入 40px（16px 字避免 iOS 放大）、1px `--line-strong`、6px、提示 12px muted |
| 核取列 | 勾／未勾、聚焦 | 整列 ≥ 44px，方塊 20px，`accent-color: --accent` |
| 訊息條 | info、ok、error、loading | 6px、左側 3px 色條、淡底（語意色三件組）；`role=alert`（表單）／`status`（結果）；loading 有轉圈（reduced-motion 時靜態） |
| 面板 | 預設、danger | `--card`、1px `--line`、8px、無陰影；danger 邊線 `--danger` |
| 設定列 | 預設 | 標籤／值／動作；列間 1px `--line` |
| 標章 | 預設、ok | 2px 圓角方標（About `--radius-tag`），12px |
| 頁內導覽 | 預設、當前 | 文字連結，當前項左側 2px `--accent` 線與 `aria-current` |
| 對話框 | 重新驗證、閱讀 | `--card`、1px 線、12px（`--radius-dialog`）、backdrop 半透明墨色 |
| 同意列 | 預設 | 見 §5.5 |
| 管理員頁籤 | 預設、當前 | 同頁內導覽的樣式，永遠橫排（`AdminNav`）|
| 篩選列 | 預設 | 面板內的欄位格（手機單欄，≥ 600px 自動多欄）＋次要按鈕 |
| 列表列 | 預設 | 設定列的變體：主行（粗體）、`.meta` 次要行（13px muted）、標章＋按鈕 |
| 標章 | bad | 紅色淡底（已拒絕、已撤銷、已過期）|
| 文字區 | 預設、聚焦 | 同輸入框的邊線與圓角，可縱向調整 |
| 寬對話框 | 預設 | `dialog.wide`：≤ 640px、可捲動（學生證詳情）|
| 略過連結 | 聚焦才顯示 | 指向 `#main` |

## 7. Token 與來源

全部寫在 `web/src/styles/styles.css` 的 `:root`，元件只讀 token。名稱沿用 UniBooks／About 的名稱。

### 7.1 色彩

| Token | 淺色 | 深色 | 來源 |
| --- | --- | --- | --- |
| `--paper` 頁面底 | `#F7F5F0` | `#181716` | About `custom.css`（`--paper`）；UniBooks `--paper-warm` |
| `--card` 面板底 | `#FFFFFF` | `#262421` | About `--card`；UniBooks `--surface-card` |
| `--raised` 對話框 | `#FFFFFF` | `#292723` | About `--raised`；UniBooks `--surface-raised` |
| `--ink` | `#1F2933` | `#EDE8DE` | 三處相同 |
| `--ink-soft` | `#4A555F` | `#C4BDB0` | 三處相同 |
| `--muted` | `#647079` | `#9B9488` | 三處相同 |
| `--line`（裝飾線） | `#D9D4CB` | `#3B382E` | 三處相同 |
| `--line-strong`（互動邊界，≥ 3:1） | `#948A76` | `#787262` | UniBooks／UniCou 淺色；About 深色 |
| `--accent` | `#264A7A` | `#8FB0E8` | About／UniCou（藍墨） |
| `--accent-ink`（hover） | `#1B3659` | `#B5CBF0` | About |
| `--accent-soft` | `#E6ECF4` | `#1D2735` | About |
| `--on-accent` | `#FFFFFF` | `#181716` | About |
| `--danger` / `--danger-soft` / `--on-danger-soft` | `#B3261E` / `#FBEAE8` / `#8C1C16` | `#E8776F` / `#2E1C1A` / `#F2A29C` | About／UniCou 語意三件組 |
| `--success` / `-soft` / `on-` | `#2E7D57` / `#EBF5F0` / `#1F5C3F` | `#5FB08C` / `#1E2D26` / `#8FD0B2` | 同上 |
| `--info-soft` / `--on-info-soft` | `#E8EEF6` / `#2F4A73` | `#1E2633` / `#B8CDEB` | 同上 |

深色模式：`prefers-color-scheme: dark` 覆寫同一組 token；`<meta name="color-scheme" content="light dark">`。不提供切換（非目標）。

### 7.2 字型與字級

| Token | 值 | 來源 |
| --- | --- | --- |
| `--font` | `'Noto Sans TC', -apple-system, 'PingFang TC', 'Microsoft JhengHei', system-ui, sans-serif` | UniBooks `body` |
| `--font-heading` | `'Noto Serif TC', 'Songti TC', 'PMingLiU', Georgia, 'Times New Roman', serif` | About `--uc-font-heading`（標題襯線 700） |
| `--text-xs/sm/base/md/lg/xl/2xl/3xl` | 12／13／14／16／18／20／24／32 px | UniBooks `styles.css` |
| 內文 | `--text-base` 14px／1.6，tabular-nums | UniBooks |
| 輸入框文字 | 16px（`--text-md`） | UniBooks input 在觸控裝置避免縮放 |

只使用本機已有字型（`Noto Sans TC` 若本機有就用，否則系統字型），不載入網路字型（CSP）；是否自行託管 Noto 見 Q4。

### 7.3 間距、圓角、動態、焦點

| Token | 值 | 來源 |
| --- | --- | --- |
| `--space-1..8` | 4／8／12／16／24／32／48／64 | UniBooks |
| `--radius-tag` / `-control` / `-card` / `-dialog` | 2／6／8／12 | About／UniCou `AppRadius` |
| `--tap-min` | 44px | UniBooks |
| `--motion-fast` / `--motion-base` | .15s／.2s | UniBooks、About |
| 焦點環 | `:where(a,button,input,select,textarea,summary,[tabindex]):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }` | UniBooks `styles.css` |
| 陰影 | 無（`box-shadow: none`） | About／UniCou |

### 7.4 版面常數

認證欄 400px（UniBooks `.auth-box`）；帳號首頁內容最大 960px（UniBooks `.container--narrow`），導覽欄 200px；斷點 600／880px。

## 8. 響應式

- 360px 起單欄；欄位、按鈕滿版；Turnstile 置中；導覽為橫向連結列。
- ≥ 600px：左右留白 24px；姓／名並排。
- ≥ 880px：帳號首頁左導覽（sticky）＋右內容；頁尾單列。
- 對話框手機近全螢幕（閱讀）；`100dvh` 並提供 `100vh` 後備；`env(safe-area-inset-*)`。
- 360px 不得水平捲軸；200% 縮放仍可用。

## 9. 無障礙檢查表（WCAG 2.2 AA）

- [ ] 內文對比 ≥ 4.5:1，UI 元件與焦點環 ≥ 3:1（淺／深兩套都驗）。
- [ ] 互動元件邊界用 `--line-strong`（≥ 3:1），裝飾線才用 `--line`。
- [ ] 全部可聚焦元件有可見焦點；不被貼頂訊息或頁首遮住（`scroll-padding-top`）。
- [ ] 每個輸入有可見 `<label for>`；`autocomplete` 正確；不以 placeholder 當標籤。
- [ ] 訊息條常駐 DOM，錯誤 `role=alert`、結果 `role=status`；顏色之外另有符號。
- [ ] 全流程可只用鍵盤；Enter 送出；Esc 關閉對話框；對話框有 `aria-labelledby`、焦點進出正確。
- [ ] 觸控目標 ≥ 44×44（`--tap-min`），間距 ≥ 8px。
- [ ] `prefers-reduced-motion`：關閉轉圈與 transition。
- [ ] `<html lang>` 隨語言；`<title>` 隨語言。
- [ ] 略過連結；地標：`header`、`nav`（有 `aria-label`）、`main`、`footer`。
- [ ] 縮放 200% 與 320px 寬無雙向捲動。

## 10. 語言與文案

### 10.1 語言

三種：`zh-TW`、`zh-HK`、`en`，完整字典（`web/src/i18n/*.ts`），三者 key 完全一致（測試把關），不允許缺 key 時退回他語。解析順序：`?lang=` → `localStorage.uc_lang` → `navigator.language`（zh-HK／zh-MO → zh-HK，其他 zh → zh-TW，其餘 en）。靜態 HTML 是 zh-TW 字典文字；`boot.js`（外部、阻塞）加 `html.js`，CSS 在語言套用前隱藏 `[data-t]`（3 秒保險後顯示），故無錯語言閃爍。頁首語言選單與帳號頁「語言」選項相同。

### 10.2 語氣規則

承襲產品：短、平實、不責怪、不洩漏帳號是否存在；按鈕用動詞（儲存、登入、同意並繼續）；「你」不用「您」；Email 不寫「電子郵件」（香港版用「電郵」）；Passkey 保留英文；同一概念同一詞（登入／裝置／帳號（HK 帳戶））；不雙語並列；不放行銷句；錯誤＝發生什麼＋怎麼辦；句末句號，按鈕不加。

### 10.3 各頁文案（zh-TW ／ zh-HK ／ en）

| 位置 | zh-TW | zh-HK | en |
| --- | --- | --- | --- |
| 字標領域 | 帳號 | 帳戶 | Account |
| 登入 h1／按鈕 | 登入 | 登入 | Sign in |
| 登入 kicker | 登入以繼續使用 {product} | 登入以繼續使用 {product} | Sign in to continue to {product} |
| 連結 | 忘記密碼／建立帳號 | 忘記密碼／建立帳戶 | Forgot password / Create account |
| 註冊 h1 | 註冊 | 註冊 | Create account |
| 忘記密碼 h1／按鈕 | 忘記密碼／送出 | 忘記密碼／提交 | Forgot password / Send |
| 重設密碼 h1／按鈕 | 重設密碼／儲存 | 重設密碼／儲存 | Reset password / Save |
| 確認 Email h1 | 確認 Email | 確認電郵 | Confirm email |
| 處理中／完成 | 處理中…／完成。 | 處理中…／完成。 | Working…／Done. |
| 授權 h1 | 繼續 | 繼續 | Continue |
| 同意列 | 我已閱讀並同意 {name} ／ 版本 {version} | 同上 | I have read and agree to {name} / Version {version} |
| 同意按鈕 | 同意並繼續 | 同意並繼續 | Agree and continue |
| 帳號首頁 | 總覽、個人資料、登入方式、Passkey、登入裝置、使用的產品與條款、刪除帳號 | 帳戶…（同義） | Overview, Profile, Sign-in methods, Passkeys, Devices, Products and terms, Delete account |
| 空狀態 | 尚未新增 passkey。／尚未使用任何產品。 | 同 | No passkeys yet. / You have not used any product yet. |
| 刪除 | 會匿名處理你在各產品的資料，無法復原。 | 同 | This anonymises your data in every product and cannot be undone. |
| 頁尾 | 服務條款、隱私權聲明 | 服務條款、私隱政策 | Terms of Service, Privacy Policy |
| 學校信箱確認 h1 | 確認學校信箱 | 確認學校電郵 | Confirm school email |
| 學校信箱成功 | 學校信箱驗證完成：{school}（{region}），有效至 {expires}。 | 學校電郵驗證完成：…（同） | School email verified: {school} ({region}), valid until {expires}. |
| 已驗證過 | 這個學校信箱已經驗證過了：{school}（{region}）。 | 這個學校電郵已經驗證過了：… | This school email is already verified: … |
| 回產品 | 你可以回到 UniBooks 繼續使用。 | 同 | You can return to UniBooks. |
| 管理頁籤 | 條款版本／學生證審核／學校驗證 | 同 | Terms versions / Student ID review / School verifications |
| 審核動作 | 核准／拒絕／拒絕原因（必填，最多 500 字） | 同 | Approve / Reject / Reason for rejecting (required, 500 characters at most) |
| 撤銷 | 撤銷驗證／撤銷原因（必填，最多 200 字） | 同 | Revoke / Reason for revoking (required, 200 characters at most) |
| 狀態 | 待審核、已核准、已拒絕、已取消；有效、已過期、已撤銷 | 同 | Pending, Approved, Rejected, Cancelled; Active, Expired, Revoked |
| `school.err*` | 15 個錯誤碼各有專屬文案（例：這份申請已經有結果了。） | 同（用語：電郵、帳戶、相片） | e.g. This request has already been decided. |

完整字串以字典檔為準。

## 11. 狀態

| 狀態 | 作法 |
| --- | --- |
| 載入 | 結果型頁面與授權頁訊息條預設為 loading；帳號首頁總覽與列表資料到達前保留版位，不跳版 |
| 錯誤 | 紅色訊息條（含 `!`），文字＝原因＋下一步；`role=alert` |
| 成功 | 綠色訊息條（含 `✓`）；首頁貼頂；單一目的頁並附下一步連結 |
| 空 | 一句說明（見 §10.3），不留空白 |
| 停用 | opacity .5，`cursor: not-allowed` |
| 離線／服務不可用 | 沿用 `errUnavailable`／`errInternal` 訊息條 |

## 12. 實測對比（實作後）

對比（淺／深）：內文 ink／paper 13.5／14.7；muted／paper 4.66／5.96（卡片上 5.08／5.15）；連結 accent／paper 8.2／8.1；主要按鈕 8.96／8.14；輸入框邊 line-strong／card 3.41／3.23；錯誤訊息 7.87／8.04；成功訊息 7.08／8.11；危險按鈕字／card 6.54／5.38。全部達 AA。

與 UniBooks 對照（`localhost:8788/tw/terms`、登入後的畫面）吻合處：暖紙底與 1px 細線標題列、襯線字標、6px 的 ghost／primary 按鈕（`--line-strong` 邊）、對話框的紙面與輕邊框、14px 內文與 16px 觸控輸入、停用按鈕以降低不透明度表示。刻意不同處：強調色為 About 站的藍墨（UniBooks 為綠）、面板 8px 圓角且無陰影（UniBooks 卡片 16px 有陰影）。

## 13. 實作對照

1. `styles.css`：§7 的 token（Handout 色盤與深色）、無陰影的面板、設定列、同意列、頁首頁尾。
2. `Layout.astro`：頁首（字標＋語言）、略過連結、`<main>`、頁尾（連結由 `shell.ts` 依 `/config` 填入）。
3. 認證頁：移除卡片外框，表單直接在紙上；登入／註冊顯示產品 kicker。
4. 帳號首頁：總覽區、頁內導覽、設定列、面板；訊息貼頂。
5. 授權頁：同意列表（含版本）。
6. i18n：新增字串三語同步；測試與 `verify-dist.mjs` 持續把關（無 CJK 硬編碼、無「A · B」雙語、key 一致）。

不變：網址、元素 id、`data-t` key、API 呼叫、CSP（無內嵌 script／style／style 屬性；唯一調整是 `img-src` 加 `blob:`，給學生證照片的 blob 網址）。

7. 學校驗證頁（`verify-school-email`、`admin-school-ids`、`admin-school-verifications`）：共用 `lib/admin.ts`（403／401 處理、列表元件）、`AdminNav`；`test/i18n.test.ts` 另檢查 API `school.err*` 每個碼在三語都有專屬文案（不落到通用訊息）。

## 14. 待決事項（請使用者決定，不自行發明）

1. **CycleUni 標誌**：目前沒有任何標誌檔（UniBooks 有 `logo-mark.svg`／`wordmark.svg`，About 站只有文字）。頁首暫用文字字標。是否要設計一個？
2. **客服／說明連結與信箱**：`api` 的 `MAIL_SUPPORT` 為空。頁尾是否放「說明」？連到哪裡？
3. **強調色**：採 About／UniCou 的藍墨 `#264A7A`（與 CycleUni 自己的網站一致）；UniBooks 是綠 `#1E5C46`。母帳號是否要中性（墨色）而非藍？
4. **字型**：目前只用本機字型（無網路字型）。是否要自行託管 Noto Sans／Serif TC（UniCou admin 已有 `NotoSansTC-*.otf`，單檔數 MB）？
5. **授權頁產品識別**：是否要顯示產品圖示（UniBooks 有標誌，UniCou 有 `favicon.png`）？目前只用文字名稱。
6. **zh-HK 條款頁**：About 站沒有 zh-HK 版本，閱讀視窗 zh-HK 讀者看到繁中（台灣）頁。是否要補？
7. **主題切換**：目前只跟隨系統，是否要像 UniBooks 在頁尾提供手動切換？
8. **學校名稱與帳號首頁的「學校」區塊**：`POST /school/email/confirm` 只回學校 id 與地區代碼，HTTP 沒有學校清單（`GET /schools` 規劃中），所以確認頁顯示 `TW-NTU（TW）`；帳號首頁也沒有學校區塊，因為使用者自己的 HTTP session（`/me*`）目前沒有任何學校端點（只有產品 RPC `getSchoolStatus`）。要做需要 api 新增 `GET /me/school`（宣告學校、各地區驗證的方式／日期／到期，不含學號與完整信箱以外的內部欄位）與學校名稱查詢。
