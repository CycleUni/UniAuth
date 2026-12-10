# 託管頁設計規劃

範圍：`web/` 的 CycleUni 帳號託管頁（`cycleuni.com/account/*`）。本文件是整個託管頁的設計規劃：目標、使用者與旅程、資訊架構、逐頁線框、元件、token、深色模式、響應式、無障礙、文案（zh-TW／zh-HK／en）、狀態與待決事項。

**一句話**：CycleUni 是 UniBooks 與 UniCou 共同的母帳號，頁面要**明確屬於同一家**：白底、暖紙色的帶狀區塊、墨色文字、兩種線寬、深綠強調色、6px 的控制項、Fraunces 字標，並把「這次是登入哪個產品」用產品自己的標誌與強調色顯示出來。

> **方向修正（取代先前的「Handout／藍墨／平面紙張」方向）**：先前的版本被評為「不好看、遠不如 UniBooks、有 AI 設計感」。原因是它把 UniBooks 的語彙（白底、暖紙帶、卡片、綠色、Fraunces 字標）全部拿掉，換成一套自己的「低調」風格：灰米色滿版底、系統襯線字標、沒有標誌、沒有層次差異、所有區塊等重。現在反過來：直接採用 UniBooks 的 token 與元件語彙，只在必要處偏離，偏離處都列在 §0 與 §14。

## 0. 設計依據（先看過現有的設計系統）

本規劃不另創風格，依下列既有來源（路徑相對於 `GitHub/`）。**先實際跑起來看過**（`unibooks-rpc`，`localhost:8788`：首頁、登入、註冊、404、學校選擇對話框、條款確認閘門，淺／深色，桌面／手機），再讀原始碼。

| 來源 | 看到什麼 | 怎麼用 |
| --- | --- | --- |
| `UniBooks/client/src/styles.css` | 全部 token：色彩（ink／paper／paper-warm／兩種線／accent 深綠／danger／success）、`--btn-primary-*`、`--surface-card`／`--surface-raised`、`--shadow-card(-lg)`、圓角（2／6／10／16）、間距 4–64、字級 12–32、`--tap-min`、動態 .15／.2s、全域 `:focus-visible`、`.section-heading`（20px／700，下方 36×3px 強調色短線）、`.empty-state`（虛線框）、`.book-placeholder`（橫線紙紋）、減少動態規則 | **逐字採用**，見 §7；`tokens.css` 的註解標明來源與每一處差異 |
| `UniBooks/client/src/app/shared/ui/button.component.ts`、`input.component.ts`、`badge.component.ts`、`empty.component.ts` | 按鈕 40px（觸控 44px）、14px／500、6px；primary 實心深綠，secondary 暖紙底＋`--line-strong` 邊；輸入框 40px、1px `--line-strong`、6px；標章 2px 圓角、1px 線；空狀態＝虛線框＋暖紙底 | 按鈕、欄位、標章、空狀態（§6） |
| `UniBooks/client/src/app/shared/ui/layout.component.*` | 頁首：白底、底線 `--line`、1152px 欄；左側標誌＋**Fraunces 600 20px 字標**，右側為底線虛線的文字型選單（學校選擇），不是方框；頁尾：品牌字標＋一句話＋連結 | 頁首、頁尾、語言選單（§5.1） |
| `UniBooks/client/src/app/features/auth/auth-form.component.*` | 登入：400px 的 `surface-card`（1px `--line`、`--shadow-card-lg`）、標題＋一行說明、欄位標籤在上、「忘記密碼」小字綠色連結、滿版主按鈕、底下「還沒有帳號？」與一行小字條款 | 認證卡片（§5.2） |
| `UniBooks/client/src/app/features/account/*` | 帳號頁：`.section-heading`、表單最寬 400px、區段以 1px 線分隔、危險區只有頂線與紅色 h3、`.inline-msg` 淡底訊息 | 帳號首頁（§5.6）、訊息條 |
| `UniBooks/client/public/icons/logo-mark*.svg`、`UniCou/app/assets/brand/icon_light.svg`、`mark_on_dark.svg` | 兩個產品**各有自己的標誌**：UniBooks＝深綠圓角方塊裡的 U 與三本書；UniCou＝藍色 U 形標。皆為圓角 26/120 的方塊 | 只用在「這是哪個產品」的位置（登入卡片、產品列表），見 §5.2、§14 Q1 |
| `UniCou/app/lib/core/theme/app_colors.dart`、`app_theme.dart` | UniCou 的 seed `#264A7A`、語意色三件組（色／淡底／淡底上的字） | UniCou 登入時的強調色；`--on-danger-light`／`--on-success-light` |
| `CycleUniProject/About/docs/.vitepress/theme/custom.css` | CycleUni 自己的網站（條款、隱私權；授權頁的閱讀視窗嵌它）。它沿用 UniCou 的「Handout」藍墨方向 | **不再作為帳號頁的視覺依據**（見上方方向修正）；仍是條款／隱私權頁的來源 |
| `UniBooks/client/src/app/core/about-site.ts` | CycleUni 的服務條款與隱私權在 `https://cycleuni.com/about/`（中文在根、英文在 `en/`） | 頁尾連結（網址由 `/config` 的 `about.cycleuni` 給，不寫死） |
| `UniBooks/client/AGENTS.md` | 顏色、陰影、圓角、字級一律用 CSS 變數；工程不得自創品牌色 | 本專案同規則：元件只讀 token |

**看了之後，UniBooks 好看在哪裡**（逐項對應到本設計）

1. **一個強調色用在對的地方**：深綠只出現在主按鈕、連結、焦點、標題短線；其餘全是墨色與暖紙色。→ 本設計同。
2. **白底＋暖紙「帶」**：頁面是白的，英雄區是 `--paper-warm` 的 16px 圓角帶，卡片壓在帶的邊緣。→ 登入頁頂部有暖紙帶，卡片跨在帶的下緣；帳號首頁的總覽是暖紙帶。
3. **兩種線寬**：裝飾線 `--line`（幾乎看不見）與互動邊界 `--line-strong`（3:1）。→ 同。
4. **表面與高度**：卡片＝白底＋1px 線＋一層柔和的下方陰影；深色模式用更亮的表面（`--surface-card`）而不是更黑的陰影。→ 同。
5. **字體節奏**：內文 14px、標題 20／24 但粗細 700，不用大字行銷；**只有英雄標題與字標用襯線**。→ 認證頁標題用無襯線；帳號名稱（總覽的英雄行）與字標用襯線。
6. **密度與不對稱**：細小的 13px 次要資訊、全大寫風格的字距導覽、頁面左對齊、右側留白。→ 同。
7. **空狀態有個性**：虛線框＋橫線紙紋（來自未包封面的書皮）。→ 清單的空狀態用同一個紙紋。
8. **動態克制**：按鈕按下縮 3%、hover 只改底色；全部有 reduced-motion 保險（本站不做頁面轉場）。→ 同。

**偏離 UniBooks 之處**（全部是有意的）

| 偏離 | 原因 |
| --- | --- |
| 內文不載入 Noto Sans TC 網路字型，用系統中文字型 | UniBooks 桌面版從 Google Fonts 載入；本站 CSP 為 `default-src 'self'`，且 Noto 的 CJK 檔案單檔數 MB，見 §14 Q4。macOS 的 PingFang 與 Noto Sans TC 差異不大，Windows 的微軟正黑體較粗 |
| 不做主題切換 | 不是帳號頁的任務，且會新增元素與狀態；跟隨系統（§14 Q7） |
| 登入卡片圓角 10px（`--radius-panel`），不是 4px | UniBooks 的 `.surface-card` 是 4px，但它旁邊的所有面板是 10px；本站所有面板統一為 10px，一種圓角 |
| 深色 `--line-strong` 用 `#787262`，不是 `#706A5A` | UniBooks 的值在卡片上只有 2.87:1，低於 WCAG 1.4.11 的 3:1；`#787262` 在所有深色表面都 ≥ 3.1:1 |
| 沒有 `--brand-warm`、`--flag`、`--sponsor`、`--star`、`--info`、`--special` | 產品專屬，本站不用（不留沒人用的 token） |
| UniCou 登入時強調色改藍（`#264A7A`） | 見 §5.2、§14 Q3 |

**沒有的**：CycleUni **沒有自己的標誌或字標檔案**（About 站只有文字標題；UniBooks 與 UniCou 的標誌各是自己的產品標誌）。本設計**不自創標誌**：頁首是 Fraunces 字標「CycleUni」，後接 1px 直線與「帳號」。UniBooks 與 UniCou 的標誌只用來表示「產品」，從不代表 CycleUni，見 §14 Q1。

## 1. 目標與非目標

目標

1. 學生從產品跳來登入，**三步內回到產品**；知道自己是在登入哪個產品。
2. 信中連結的頁面（確認 Email、重設密碼）永遠有明確結果與下一步。
3. 帳號管理頁讓人一眼看到「我是誰、有哪些登入方式」，再往下改。
4. 與 UniBooks／UniCou 看起來是同一家人，而且**好看**：有層次、有手工感，不像範本。
5. 繁中（台灣）、繁中（香港）、英文各自完整，**同一時間只顯示一種語言**，無語言閃爍。
6. WCAG 2.2 AA。

非目標：不做品牌行銷頁；不做主題切換按鈕（跟隨系統）；不在帳號頁內加入產品功能；不引入 UI 框架、第三方網路字型或圖示庫（CSP：`default-src 'self'`、無 `unsafe-inline`；唯一的字型是自行託管的 Fraunces 字標子集，`font-src 'self'`）。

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
/account/admin/*            管理後台（獨立專案 admin/，見 §15）
/account/admin-terms ...    舊網址，301 到 /account/admin/terms、student-ids、verifications
```

管理頁已搬到 `admin/`（§15），本文件 §5.7、§5.9、§5.10 的線框保留作行為說明，畫面以 §15 為準。

全站外框：頁首（字標、語言）／內容／頁尾（字標、一句話、服務條款、隱私權聲明）。帳號首頁另有頁內導覽。

## 4. 版面原則

- **白底、暖紙帶**：頁面底 `--paper`（白）；暖紙 `--paper-warm` 只用在「帶」：登入頁頂部的帶（卡片跨在它的下緣）、帳號首頁的總覽（16px 圓角）、篩選列、空狀態。
- **面**：卡片／面板＝`--surface-card`＋1px `--line`；只有「登入卡片」有 `--shadow-card-lg`（它是頁面唯一的主角）；面板無陰影；對話框 `--surface-raised`＋`--shadow-card-lg`。深色用更亮的表面表達高度，不靠黑色陰影。
- **層次**：每頁**一個主角**：登入頁＝卡片；帳號首頁＝總覽帶；管理頁＝清單。標題（粗體無襯線）> 區塊標題（`.section-heading` 的短線）> 欄位標籤（14px／500）> 說明（13px muted）。每頁只有一個主要按鈕。
- **不等重**：總覽（暖紙帶、大字）→ 個人資料（面板、表單）→ 登入方式／Passkey／裝置（面板、清單列）→ 產品（清單列＋產品標誌）→ 刪除帳號（邊線偏紅、最低調）。
- **對齊**：左對齊；認證卡片 416px（UniBooks 400px 加邊框）；帳號首頁 1152px 欄，導覽 176px＋內容最寬 720px，右側留白（UniBooks 設定頁相同）。
- **標誌只代表產品**：產品標誌（UniBooks／UniCou）出現在登入／註冊／授權卡片的標題旁與帳號首頁的產品清單；CycleUni 本身只有字標。
- **動態**：區塊載入時 .32s 上浮淡入一次、訊息與對話框 .2s 淡入、按鈕按下縮 3%、載入中的空值用脈動灰條；`prefers-reduced-motion` 全部停止。
- **不放**：行銷句、裝飾圖示／emoji、漸層、光暈、膠囊按鈕、盾牌圖。

## 5. 逐頁線框

### 5.1 外框

```
┌─────────────────────────────────────────────────────────────┐
│ CycleUni │ 帳號                           繁體中文(台灣) ▾    │  ← 頁首 60px，sticky，白底，底線 1px，1152px 欄
├─────────────────────────────────────────────────────────────┤
│                         (內容)                                │
├─────────────────────────────────────────────────────────────┤
│ CycleUni  同一個帳號，登入 UniBooks 與 UniCou。   服務條款 隱私權聲明 │  ← 頁尾：頂線 1px，13px
└─────────────────────────────────────────────────────────────┘
```
字標「CycleUni」＝Fraunces 600、20px、字距 −0.01em（UniBooks `.logo-name` 同字型同規格），後接 1px 直線與 muted 的「帳號」（13px／600，字距 .06em）。**沒有標誌方塊**（§14 Q1）。語言選單是文字型選單：無邊框、底線虛線、小三角（UniBooks 學校選擇的樣式）；觸控裝置 44px 高、16px 字。頁尾連結由 `/config.about.cycleuni` 組成，取得前隱藏。Fraunces 子集檔 `public/account/fonts/fraunces-600-subset.woff2`（只含 `CycleUniBooksCou` 這些字母，SIL OFL 1.1，取自 Google Fonts），在 `tokens.css` 以 `@font-face` 載入並 `<link rel=preload>`。

### 5.2 登入（`login`）

```
 ┌ 頁首 ───────────────────────────────────────────────────────┐
 ├─────────────────────────────────────────────────────────────┤  ← 暖紙帶（高 168px）
 │              ┌───────────────────────────┐                   │
 │              │ [UB]  登入                 │  ← 產品標誌 44px（只在 return 指向授權且 client_id 已知）
 │              │       登入以繼續使用 UniBooks│     h1 24px／700；kicker 13px muted
 ├──────────────│  Email                     │──────────────────┤  ← 卡片跨在帶的下緣
 │              │  [______________________]  │
 │              │  密碼                       │
 │              │  [______________________]  │
 │              │  [ Turnstile（需要時才佔高度）]│
 │              │  [          登入          ]│  ← 主要按鈕，滿版
 │              │  忘記密碼            註冊    │  ← 連結 44px 高；右側「註冊」粗體
 │              │  ────────── 或 ──────────  │
 │              │  [ Google ] [ passkey ]…   │
 │              └───────────────────────────┘
```
- 卡片 416px、`--surface-card`、1px `--line`、10px、`--shadow-card-lg`；手機改為 `--shadow-card`、內距 24／16。
- **產品識別**：`login.ts`／`register.ts`／`authorize.ts` 呼叫 `applyProduct(clientId)`：在 `<html>` 設 `data-product`（UniCou 時強調色換成藍 `#264A7A`，深色 `#8FB0E8`；UniBooks 與預設維持綠），並顯示卡片標題旁的產品標誌（`/account/brand/*.svg`，淺／深色各一）。標誌檔是從兩個產品複製來的原檔。
- 登入／註冊以外的單一任務頁（忘記密碼、重設、確認）用同一張卡片，沒有產品標誌時標題獨佔一行。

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

大多數情況只看到「處理中」並跳回產品（卡片＋產品標誌＋載入訊息條）。需要同意時：

```
  [UB] 繼續                                   ← h1（key: continueAs），產品標誌在左
  使用 UniBooks 前，請先閱讀並同意以下條款。      ← 說明（consentIntro）
  ┌──────────────────────────────────────────────────────┐
  │ ☐ 條款 CycleUni                    版本 2026-12-01      │
  │    [服務條款] [隱私權聲明]                              │
  ├──────────────────────────────────────────────────────┤
  │ ☐ 條款 UniBooks                    版本 2026-12-01      │
  │    [服務條款] [隱私權聲明]                              │
  └──────────────────────────────────────────────────────┘
  [        同意並繼續        ]
```
一份文件一列：核取方塊整列可點（≥ 36px，文字 600）、版本 12px muted、兩個小型次要按鈕（開啟閱讀對話框：標題列＋iframe，手機近全螢幕，傳 `theme=light|dark`）。列表為 10px 面板，列間 1px `--line`。

### 5.6 帳號首頁（`/account`）

桌面（≥ 880px），1152px 欄：

```
 ┌───────────────────────────────────────────────────────────────────┐
 │ (設)  設計 Tester                          ← 暖紙帶 16px 圓角；名稱 32px 襯線 │
 │ ─────────────────────────────────────────────────────────────── │
 │ Email                  │ 登入方式 │ Passkey │ 使用中的產品           │  ← 四欄資料條
 │ design.test@… [未驗證]  │ 密碼     │ 無      │ 無                    │
 └───────────────────────────────────────────────────────────────────┘
 │ 總覽        │  個人資料                                              │
 │ 個人資料     │  ▔▔▔                                                  │
 │ 登入方式     │  ┌─────────────────────────────────────────┐          │
 │ Passkey     │  │ 基本資料 … [ 儲存 ] ─ 使用者名稱 ─ Email ─ │ ≤ 720px  │
 │ 登入裝置     │  └─────────────────────────────────────────┘          │
 │ 產品與條款   │  登入方式 / Passkey（虛線紙紋空狀態）/ 登入裝置 / 產品 …  │
 │ 刪除帳號     │  刪除帳號（邊線偏紅）                                    │
 (sticky)
```
- 總覽帶：頭像（圓、`--accent` 底、`--on-accent` 字、56px）＋名稱（襯線）＋四欄資料條（≥ 720px 四欄、以直線分隔；以下為 2 欄）。資料未到時顯示脈動灰條，不跳版。
- 頁內導覽：桌面為左側 sticky 垂直清單（當前項左側 2px `--accent`，其餘 2px `--line`）；< 880px 變成貼在頁首下方的橫向文字連結列（當前項底線 2px `--accent`），可橫向捲動。
- 每個區塊：`.section-heading`（20px／700＋36×3 短線）＋ 10px 面板；產品清單每列前面有該產品的標誌（`home.ts` 以 `productMark()` 產生，只有已知產品才有）。刪除區短線與邊線偏紅，面板無底色。
- 回饋：頁面上方貼頂（sticky）的訊息條，儲存成功／失敗皆在視野內。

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
  條款版本  [學生證審核]  學校驗證          ← AdminNav（底線頁籤）
  學生證審核  ▔▔▔                              ← h1＋短線
  ┌ 篩選（暖紙底）───────────────────────────────────────┐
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
| 頁首 | 預設 | sticky、白底、底線 `--line`、60px、1152px 欄；Fraunces 字標＋「帳號」＋語言選單（UniBooks `.app-header`） |
| 頁尾 | 預設 | 頂線、13px；字標＋一句話＋連結（`--ink-soft`，hover `--accent`＋底線）（UniBooks `.app-footer`） |
| 語言選單 | 預設、hover、聚焦 | 原生 `<select>`，無邊框、底線虛線（hover 變實線）、CSS 漸層畫的小三角；觸控 44px／16px 字 |
| 按鈕 | primary／secondary／danger／small／full；hover、active（縮 3%）、focus-visible、disabled（.5） | 40px／觸控 44px、14px／500、6px（UniBooks `UiButton`）；primary＝`--btn-primary-bg`（深色另一組，避免淡綠底配淺字看起來像停用）；secondary＝`--paper-warm` 底＋`--line-strong` 邊；danger＝透明底＋紅邊 |
| 欄位 | 預設、hover（邊框變 `--ink-soft`）、聚焦（邊框 `--accent`＋焦點環）、禁用 | 標籤 14px／500 在上、輸入 40px（觸控 44px／16px 字避免 iOS 放大）、1px `--line-strong`、6px、白（深色 `--paper`）底（UniBooks `UiInput`） |
| 選單 | 同欄位 | 同欄位，右側小三角 |
| 核取列 | 勾／未勾、聚焦 | 整列 ≥ 44px，方塊 20px，`accent-color: --accent` |
| 訊息條 | info、ok、error、loading | 6px 淡底（`--paper-warm`／`--success-light`／`--danger-light`），字用 `--on-*-light`；左側符號（`!`／`✓`／轉圈）使顏色不是唯一訊號；`role=alert`（表單）／`status`（結果）；進場 .2s 淡入；loading 轉圈在 reduced-motion 時靜態（UniBooks `.inline-msg`） |
| 面板 | 預設、danger | `--surface-card`、1px `--line`、10px、內距 24（手機 16）；danger 邊線為 50% `--danger` |
| 暖紙帶 | 登入頁頂帶（高 168px）、總覽（16px 圓角） | `--paper-warm`＋1px `--line` |
| 認證卡片 | 預設 | 416px、`--surface-card`、1px `--line`、10px、`--shadow-card-lg`；頭：產品標誌（有才顯示）＋h1＋kicker |
| 設定列 | 預設 | 標題 500／細節 13px muted／動作；列間 1px `--line`；`.row` 由 script 產生 |
| 標章 | 預設、ok、bad | 2px 圓角、1px 線、12px；ok＝`--accent-soft` 底；bad＝`--danger-light` 底（UniBooks `ui-badge`） |
| 空狀態 | `.empty` | 虛線 `--line-strong`＋`--paper-warm`＋橫線紙紋（取自 UniBooks `.book-placeholder`），置中 13px muted |
| 產品標誌 | 36px／44px、淺／深 | `.product-mark[data-product]`，背景圖是原檔；`aria-hidden`，旁邊永遠有文字名稱 |
| 區塊標題 | `.section-heading` | 20px／700＋36×3px `--accent` 短線（UniBooks 同名元件）；刪除區短線為 `--danger` |
| 頁內導覽 | 預設、hover、當前 | 桌面：左側垂直、左線 2px（當前 `--accent`）；< 880px：貼頂橫向連結列、底線 2px；字 13px／600 |
| 資料條 | 總覽 | `dl`：標籤 12px／600 muted、值 14px／500；≥ 720px 四欄以 1px 直線分隔 |
| 對話框 | 重新驗證、閱讀、審核（寬）、撤銷 | `--surface-raised`、1px `--surface-raised-border`、16px、`--shadow-card-lg`、backdrop 半透明墨色；開啟 .2s 淡入上浮 |
| 同意列 | 預設 | 見 §5.5 |
| 管理員頁籤 | 預設、當前 | `.admin-nav`：橫排、底線 2px |
| 篩選列 | 預設 | 暖紙底面板；手機 2 欄（第一欄與按鈕佔滿），≥ 720px 自動多欄 |
| 列表列 | 預設 | 設定列的變體：主行（粗體）、`.meta` 次要行（13px muted）、標章＋按鈕 |
| 文字區 | 預設、聚焦 | 同欄位，可縱向調整 |
| 略過連結 | 聚焦才顯示 | 指向 `#main` |

## 7. Token 與來源

檔案：`web/src/styles/tokens.css`（token）、`base.css`、`components.css`、`account.css`（登入家族與帳號首頁）、`admin.css`（管理頁），由 `styles.css` 依序 `@import`。**`tokens.css`、`base.css`、`components.css`、`admin.css` 與三個管理頁、`AdminNav` 一起搬進之後獨立的管理專案**；`account.css` 只屬於這些帳號頁。元件只讀 token；深色只換 token。

### 7.1 色彩

| Token | 淺色 | 深色 | 來源 |
| --- | --- | --- | --- |
| `--paper` 頁面底 | `#FFFFFF` | `#181716` | UniBooks `--paper` |
| `--paper-warm` 帶／次要底 | `#F7F5F0` | `#201F1B` | UniBooks |
| `--surface-card` 面板底 | `#FFFFFF` | `#262421` | UniBooks |
| `--surface-raised`／`-border` 對話框 | `#FFFFFF`／`#D9D4CB` | `#292723`／`#4A4640` | UniBooks |
| `--ink` | `#1F2933` | `#EDE8DE` | UniBooks |
| `--ink-soft` | `#4A555F` | `#C4BDB0` | UniBooks |
| `--muted` | `#647079` | `#9B9488` | UniBooks |
| `--line`（裝飾線） | `#D9D4CB` | `#3B382E` | UniBooks |
| `--line-strong`（互動邊界，≥ 3:1） | `#948A76` | `#787262` | UniBooks；深色略亮（見 §0 偏離表） |
| `--accent` | `#1E5C46` | `#4B9C7B` | UniBooks |
| `--accent-ink`（hover、標章字） | `#14402F` | `#7FC4A6` | UniBooks |
| `--accent-soft` | `#E7F0EA` | `#1E2B25` | UniBooks |
| `--btn-primary-bg`／`-ink`／`-hover` | `#1E5C46`／`#FFFFFF`／`#14402F` | `#2F7A5C`／`#F2F7F4`／`#256349` | UniBooks（深色按鈕用較深的綠，不是淡綠＋深字） |
| `--on-accent`（頭像字） | `#FFFFFF` | `#181716` | UniBooks |
| `--danger`／`--danger-light`／`--on-danger-light` | `#B3261E`／`#FBEAE8`／`#8C1C16` | `#E8776F`／`#2E1C1A`／`#F2A29C` | UniBooks；`on-` 取 UniCou `onDangerContainer` |
| `--success`／`--success-light`／`--on-success-light` | `#2E7D57`／`#EBF5F0`／`#1F5C3F` | `#5FB08C`／`#1E2D26`／`#8FD0B2` | 同上 |
| `--shadow-card`／`-lg` | `0 1px 3px rgb(31 41 51/.10)`／`0 2px 4px …/.06, 0 12px 24px -8px …/.18` | 黑色版 | UniBooks |
| UniCou 強調色（`html[data-product=unicou]`） | `#264A7A`／hover `#1B3659`／soft `#E6ECF4` | `#8FB0E8`／按鈕底 `#36609A` | UniCou `app_theme.dart` seed `0xFF264A7A` 與 About 站深色 |

深色模式：`prefers-color-scheme: dark` 覆寫同一組 token；`<meta name="color-scheme" content="light dark">`。不提供切換（§14 Q7）。

### 7.2 字型與字級

| Token | 值 | 來源 |
| --- | --- | --- |
| `--font` | `'Noto Sans TC', -apple-system, 'PingFang TC', 'Microsoft JhengHei', system-ui, sans-serif` | UniBooks `body`（只用本機有的；不載入網路字型） |
| `--font-wordmark` | `'Fraunces'`（自行託管子集，600）、後備 `Noto Serif TC`／Songti TC／Georgia | UniBooks `.logo-name`；字型 SIL OFL 1.1，來源 `fonts.google.com/specimen/Fraunces`，以 `text=CycleUniBooksCou` 取得；只含這幾個字母，因此**只能用在字標**（`CycleUni`） |
| `--font-serif` | `'Noto Serif TC', 'Songti TC', 'PMingLiU', Georgia, serif` | UniBooks 英雄標題與書名；本站只用在帳號名稱那一行 |
| `--text-xs…3xl` | 12／13／14／16／18／20／24／32 px | UniBooks |
| 內文 | 14px／1.6，tabular-nums | UniBooks |
| 輸入框文字 | 觸控 16px | UniBooks |

### 7.3 間距、圓角、動態、焦點

| Token | 值 | 來源 |
| --- | --- | --- |
| `--space-1..8` | 4／8／12／16／24／32／48／64 | UniBooks |
| `--radius-xs`／`-control`／`-panel`／`-card` | 2／6／10／16 | UniBooks |
| `--tap-min` | 44px | UniBooks |
| `--motion-fast`／`--motion-base` | .15s／.2s | UniBooks |
| 焦點環 | `:where(a,button,input,select,textarea,summary,[tabindex]):focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }` | UniBooks |
| 陰影 | `--shadow-card`（訊息條浮貼時）、`--shadow-card-lg`（登入卡片、對話框） | UniBooks |

### 7.4 版面常數

欄 1152px（`--column`，UniBooks `.container`）；認證卡片 416px；帳號首頁導覽 176px、內容最寬 720px；登入暖紙帶 168px；斷點 600／720／880px。

## 8. 響應式

- 360px 起單欄；欄位、按鈕滿版；Turnstile 置中；導覽為橫向連結列；登入卡片陰影減弱、內距 24／16。
- ≥ 600px：左右留白 24px；姓／名並排。
- ≥ 720px：總覽資料條四欄；篩選列多欄。
- ≥ 880px：帳號首頁左導覽（sticky）＋右內容；< 880px 導覽為貼頂的橫向連結列。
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
| 載入 | 結果型頁面與授權頁訊息條預設為 loading；帳號首頁總覽的名稱與資料條在資料到達前顯示脈動灰條（reduced-motion 時靜態），版位不跳 |
| 錯誤 | 紅色訊息條（含 `!`），文字＝原因＋下一步；`role=alert` |
| 成功 | 綠色訊息條（含 `✓`）；首頁貼頂；單一目的頁並附下一步連結 |
| 空 | 虛線紙紋框＋一句說明（見 §10.3），不留空白 |
| 停用 | opacity .5，`cursor: not-allowed` |
| 離線／服務不可用 | 沿用 `errUnavailable`／`errInternal` 訊息條 |

## 12. 實測對比（實作後）

**對比**（WCAG 比值，淺／深；以 token 計算）：內文 ink／paper 14.76／14.66；ink-soft／paper 7.62／9.59；muted／paper 5.08／5.96，muted／暖紙帶 4.66／5.49，muted／卡片 5.08／5.15；連結 accent／paper 7.85／5.41（卡片上 7.85／4.67）；主要按鈕字／底 7.85／4.78；UniCou 主要按鈕 8.96／5.87；輸入框邊 line-strong／paper 3.41／3.32，／卡片 3.41／3.23（深色已把 `#706A5A` 調為 `#787262`，原值在卡片上 2.87）；danger／paper 6.54／6.22；錯誤訊息字／底 7.87／8.04；成功訊息 7.08／8.11；ok 標章 10.0／7.25；頭像字／底 7.85／5.41。全部達 AA。

**實際比對**（瀏覽器，同視窗：1280×800、768、375；淺／深）：UniBooks 的首頁、登入、註冊、404、學校選擇對話框、條款閘門，對 CycleUni 的登入（UniBooks 與 UniCou 兩種產品脈絡）、註冊、單一任務頁、帳號首頁、授權同意（同意列）、三個管理頁（資料以 DOM 注入，因 api 管理端點此時在另一位工程師修改中）、重新驗證對話框。

**吻合**：白底＋暖紙帶、細線頁首、Fraunces 字標、深綠主按鈕（6px）與 `--line-strong` 邊的次要按鈕、400px 卡片＋下方陰影、虛線底線的文字型選單、粗體無襯線小標題與短線、深色表面的亮度層次、14px 內文。

**仍不同**（誠實列出）：(1) 內文字型：UniBooks 桌面載 Noto Sans TC，這裡用系統字型；(2) 頁首沒有標誌方塊、沒有導覽（不是產品）、沒有主題選單；(3) UniBooks 有書封、搜尋、卡片格等豐富內容，帳號頁天生較素；(4) 登入頁在 1280 以上的下半部大片留白，與 UniBooks 登入頁相同，但這裡以暖紙帶壓住卡片來避免整頁空白；(5) 語言選單在手機上寬度由最長選項（「繁體中文（台灣）」）決定。

## 13. 實作對照

1. `styles/tokens.css`（UniBooks token、Fraunces `@font-face`、UniCou 強調色）、`base.css`、`components.css`、`account.css`、`admin.css`，由 `styles.css` `@import`。
2. `Layout.astro`：頁首（字標＋語言，1152px 欄）、略過連結、`<main class="narrow|wide column">`、頁尾（字標＋一句話＋連結，連結由 `shell.ts` 依 `/config` 填入）、字型 preload。
3. `Card.astro`：認證卡片（產品標誌 `#product-mark`＋h1＋kicker）；`lib/products.ts` 的 `applyProduct`／`productMark`。
4. 帳號首頁：總覽暖紙帶移到頁內導覽之上；區塊用 `.section-heading`；產品清單列加標誌；密碼表單標題改為「密碼設定」（原本與清單列重複）。
5. 管理頁：`AdminNav` 用 `.admin-nav`；樣式全部在 `admin.css`。
6. i18n：新增 `footerTagline`、`passwordSettings`（三語同步）；測試與 `verify-dist.mjs` 持續把關。
7. `public/_headers`：兩條規則皆加 `font-src 'self'`（只為 Fraunces 子集檔）；`public/account/fonts/`、`public/account/brand/` 為新增靜態檔。

不變：網址、元素 id、`data-t` key、API 呼叫、CSP 的 script／style 規則（無內嵌 script／style／style 屬性；`img-src` 的 `blob:` 仍在，給學生證照片）。

學校驗證頁（`verify-school-email`、`admin-school-ids`、`admin-school-verifications`）：共用 `lib/admin.ts`（403／401 處理、列表元件）、`AdminNav`；`test/i18n.test.ts` 另檢查 API `school.err*` 每個碼在三語都有專屬文案。

## 14. 待決事項（請使用者決定，不自行發明）

1. **CycleUni 標誌**：沒有任何 CycleUni 標誌檔。UniBooks（U＋三本書）與 UniCou（U 形標）各有自己的標誌，兩者都是 U 形。本設計只用 Fraunces 字標，頁首沒有標誌方塊，所以頁首比 UniBooks 少一個視覺錨點。是否設計一個？（不要從 U 形幾何自行推導，需要品牌核准。）
2. **客服／說明連結與信箱**：`api` 的 `MAIL_SUPPORT` 為空。頁尾是否放「說明」？
3. **母帳號強調色**：現在預設為 UniBooks 的深綠 `#1E5C46`（使用者要求像 UniBooks），登入 UniCou 時換成 UniCou 的藍 `#264A7A`。缺點：沒有產品脈絡的頁面（帳號首頁、忘記密碼）與 UniBooks 看起來是同一個顏色。替代：中性墨色按鈕＋產品脈絡才上色；只需改 `tokens.css` 的 `--accent`／`--btn-primary-*` 幾行。
4. **內文字型**：目前用系統字型。要不要自行託管 Noto Sans／Serif TC（OFL；UniCou 已有 `.otf`，單檔數 MB，需要切分子集或 unicode-range）？
5. **UniCou 的字標**：UniCou 自己的字標是描邊的襯線（`lockup_horizontal.svg`）；本站只在卡片標題旁放它的標誌，名稱用文字，不重現其字標。
6. **zh-HK 條款頁**：About 站沒有 zh-HK 版本，閱讀視窗 zh-HK 讀者看到繁中（台灣）頁。是否要補？
7. **主題切換**：UniBooks 頁首有手動主題選單；本站只跟隨系統。要補嗎？（新增一個元素與一個本機儲存值，需 CSP 與 boot.js 配合。）
8. **學校名稱與帳號首頁的「學校」區塊**：`POST /school/email/confirm` 只回學校 id 與地區代碼，HTTP 沒有學校清單（`GET /schools` 規劃中），所以確認頁顯示 `TW-NTU（TW）`；帳號首頁也沒有學校區塊，因為使用者自己的 HTTP session（`/me*`）目前沒有任何學校端點。要做需要 api 新增 `GET /me/school` 與學校名稱查詢。


## 15. 管理後台（`admin/`）

> 使用者決定：管理後台是**獨立的 Astro 專案**，掛在 `/account/admin`，做**跨產品**的管理（使用者、條款、產品登記、學校主檔、學生證審核、學校驗證、員工角色、稽核）；視覺是安靜、緊湊、中性的工具風格（表格、篩選、狀態標章、右側抽屜），不沿用品牌裝飾（字標字型、暖色橫幅、短線標題）。之後會由設計師重新換皮，所以**所有視覺值只在 token 檔**。

### 15.1 外框與導覽

```
┌ CycleUni │ 管理後台                         <名稱>  我的帳號  [語言 ▾] ┐
├────────────┬──────────────────────────────────────────────────┤
│ 總覽        │  學生證審核                                          │
│  儀表板     │  ┌ 你只能處理這些地區的項目：TW。…（範圍提示）┐       │
│ 人員        │  [狀態 ▾] [地區 ▾] [學校代碼] [套用篩選]               │
│  使用者     │  ┌ 送出 │ 使用者 │ 學號 │ 學校 │ 狀態 ┐ ← 表格，列可點 │
│  員工角色   │  待審核 2 件 …                          [載入更多]     │
│ 學校        │                              ┌ 抽屜（右側 560px）┐    │
│  學校主檔   │                              │ 學生證申請   [關閉]│    │
│  學生證審核 ⑤│                              └──────────────────┘    │
│ 平台 …      │                                                      │
└────────────┴──────────────────────────────────────────────────┘
```

- 導覽由 `GET /admin/me` 的 `permissions` 決定：沒有權限的項目與整組都**從 DOM 移除**（不是停用）。`student_id.review` 持有者在「學生證審核」旁顯示待審數。< 800px 側欄收成「選單」按鈕。
- 每頁開頭 `enter()`（`admin/src/lib/shell.ts`）：`/admin/me` → 401 導到登入頁（`return` 回來）；403 `auth.errSecondFactorRequired` → 「需要通行密鑰登入」；其他 403 → 「這個帳號沒有管理權限」；有員工角色但缺這頁的權限 → 「你的角色看不到這個頁面」；其他錯誤 → 錯誤文字＋重試。伺服器仍每個路由再檢查一次。
- 區域範圍：學生證審核與學校驗證的地區篩選，全域範圍給文字欄，地區範圍只給自己的地區（下拉）並顯示範圍提示；選範圍外的地區伺服器回 403 `admin.errRegionForbidden`，範圍外的單筆回 404。

### 15.2 頁面與用到的 API

| 頁 | 權限 | API |
| --- | --- | --- |
| 儀表板 | 任一員工 | `GET /admin/me`、`GET /admin/student-id-requests?limit=1`（待審數）、`GET /admin/audit?limit=8` |
| 使用者 | `users.read`；鎖定需 `users.lock` | `GET /admin/users?q=`（至少 2 字，沒有「全部列出」）、`GET /admin/users/{id}`、`POST …/lock｜unlock` |
| 員工角色 | `staff.read`；授予／撤銷需 `staff.manage` | `GET /admin/staff?role=&user=`、`GET /admin/staff/roles`、`POST /admin/staff`、`DELETE /admin/staff/{id}` |
| 學校主檔 | `schools.read`；編輯／新增／匯入需 `schools.write`；SSO 需 `schools.sso` | `GET /admin/schools`、`POST /admin/schools/import`（預覽→套用，單筆編輯也走這條）、`GET／PUT／DELETE /admin/schools/{id}/sso` |
| 學生證審核 | `student_id.review`（依地區） | `GET /admin/student-id-requests`、`…/{id}`、`…/{id}/image`（blob）、`POST …/approve｜reject` |
| 學校驗證 | `school_verification.read`；撤銷需 `.revoke`（依地區） | `GET /admin/school-verifications`、`POST …/{id}/revoke` |
| 產品登記 | `clients.read`；改需 `clients.write` | `GET /admin/clients`、`PATCH /admin/clients/{id}`（危險變更先確認：停用產品、拿掉 redirect URI） |
| 條款版本 | `terms.read`；發布需 `terms.publish` | `GET /admin/terms`、`POST /admin/terms/{document}`（行為與舊頁相同） |
| 平台設定 | `settings.read`；改需 `settings.write` | `GET /admin/settings`、`PUT /admin/settings/{key}` |
| 稽核紀錄 | `audit.read` | `GET /admin/audit?action=&actor=&target=&before=` |

**API 沒有、UI 也沒有做的**：建立或刪除 client；單一學校的 PATCH（用 import 的單筆項目代替）；列出地區／城市的管理路由（員工角色的地區選單與學校主檔的地區篩選改由 `GET /admin/schools` 推出地區，沒有 `schools.read` 時改成手動輸入代碼）；使用者的「全部列出」或依狀態篩選；稽核的日期範圍（只有 `before` 游標，同一毫秒的事件翻頁時可能被略過）；撤銷時的稽核對象是被授權者而不是授權列。

### 15.3 共用樣式與程式的方式

不用 npm workspaces，也不複製檔案：`admin/` 以**相對路徑與別名 import web 的檔案**，所以只有一份：

- CSS：`admin/src/styles/admin.css` 以 `@import "../../../web/src/styles/{tokens,base,components}.css"` 開頭，再加管理後台自己的版面（側欄、表格、抽屜、篩選）。換皮改 `web/src/styles/tokens.css`，兩邊同時生效。
- i18n：`@web/i18n`（`pickLang`、`translate`、`errorTextFor`、`DICTS`）與 `@web/i18n/runtime`（單一語言、無閃爍、`data-t`）原封使用；管理後台的字串在 `admin/src/i18n/{zh-TW,zh-HK,en}.ts`，`extendDictionaries()` 併入。從搬走的三頁而來的 key 已從 web 字典移到這裡，web 沒有一份副本。`admin/src/i18n/runtime.ts` 先載入自己的字典再載入 web 的 runtime（ES 模組依序執行，runtime 一載入就翻譯頁面），所以管理後台的程式一律從它 import。
- API client、DOM 小工具：`@web/lib/api`、`@web/lib/dom`。**不**引入 web 的頁面與頁面腳本。
- 風險與取捨：改 web 的 `components.css` 或 runtime 會影響 admin，因此 `npm run check` 兩邊都建置、測試。`astro dev` 單獨跑 admin 需要 `server.fs.allow: ['..']`（已設）並把 `/account/api` 代理到 8787；日常看畫面用根目錄 `npm run build` ＋ `wrangler dev`。
- 標誌：`/account/admin/brand/cycleuni/*.svg`（`sync:brand` 複製）；`boot.js` 與標頭外的資源直接用 web 的 `/account/boot.js`。

### 15.4 視覺 token 與產品專屬樣式在哪裡

- 視覺值（色彩 `--ink --paper --signal --accent …`、字型、字級、間距、圓角、陰影、動態）：**只在** `web/src/styles/tokens.css`。品牌色 `--ink`（#1C2140）、`--paper-warm`（#F5F1E8）、`--signal`（#E5533C）依 CycleUni 標誌。`--accent` 仍是舊的深綠，待設計師決定。
- 產品專屬：**只在** `web/src/styles/product.css`（產品標誌、`html[data-product=unicou]` 的強調色）與 `web/src/lib/products.ts`（設定 `data-product`）。管理後台沒有產品情境。
- 還有的硬值：`account.css` 內部分排版數字（版面尺寸）與 `admin.css` 的 `min-width`、抽屜寬度等版面常數，沒有顏色與品牌值。

### 15.5 文案

三種語言各一份，key 見 `admin/src/i18n`；測試（`admin/test/i18n.test.ts`）檢查 key 對等、`{placeholder}` 一致、英文沒有中文、沒有雙語混排、原始碼沒有中文、每個程式用到的 key 都存在、每個員工角色與每個 `admin.err*` 錯誤碼都有自己的文字。語氣同 §10.2：說清楚後果（例：「停用 UniBooks 後，沒有人能登入它。確定停用？」「你只能處理這些地區的項目：TW。其他地區的項目不會出現，也不能開啟。」）。
