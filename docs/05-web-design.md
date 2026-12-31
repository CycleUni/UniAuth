# 託管頁與管理後台的視覺設計

範圍：`web/` 的 CycleUni 帳號託管頁（`cycleuni.com/account/*`）與 `admin/` 的管理後台（`/account/admin`）。本文件是兩者共用的設計規劃：原則、token、字型、間距、元件、頁首（含大字標）、管理後台外框、行為說明（逐頁）、響應式、無障礙、文案、狀態、實測與待決事項。

**一句話**：CycleUni 帳號頁是**安靜、乾淨的工具型介面**：冷灰的頁面底、白色的面、墨藍（`#1C2140`）的字與主按鈕、幾乎沒有陰影與圓角；唯一的顏色是標誌上的番茄紅小點（登入頁上 Google 的 G 依其規範保留原色，是例外）。它**不屬於任何一個產品**：沒有綠色、沒有暖紙帶、沒有襯線字、沒有短線標題，所以之後 UniBooks、UniCou 或新產品怎麼改版，這些頁都不必跟著改。

> **方向修正（第三版）**：第二版為了「像 UniBooks」直接複製了 UniBooks 的 token（深綠 `#1E5C46`、暖紙帶、Fraunces 字標、陰影、16px 圓角、短線標題），管理後台又以 import 繼承它，結果帳號頁與後台都被誤認成 UniBooks，也把未來的產品定位綁死。這一版**移除**那條血統而不是在上面疊東西：token 全部重訂（角色命名，見 §3）、Fraunces 與其字型檔已不存在、字型改為品牌字型 Plus Jakarta Sans（拉丁字母子集，自行託管）、字標改用品牌套件的 SVG 並放大到看得清楚。

## 0. 設計依據

1. **品牌套件**（`vendor/cycleuni-logo` 子模組；`npm run sync:brand` 複製進兩個專案的 `public/`，不進版控）：墨藍 `#1C2140`、米白 `#F5F1E8`、番茄紅 `#E5533C`；字型 Plus Jakarta Sans（SIL OFL 1.1；Cycle 800、Uni 500，字標已轉外框）。
2. **不參考**：UniBooks 與 UniCou 的 token 與版面。UniCou 的管理後台**只**借一個做法：標誌後面放一個小標籤（見 §6.2，已讀過 `UniCou/admin/src/layouts/Layout.astro` 與 `styles/global.css` 的真實標記與樣式，只重現「字距拉開的大寫小標籤」這個樣式模式，顏色與尺寸另訂）。
3. **比對方式**：同時打開 `unibooks-rpc`（`localhost:8788`）與本站，確認兩者不再像同一家的頁面：UniBooks＝綠、暖紙、襯線、陰影；這裡＝墨藍、冷灰、無襯線、無陰影。

## 1. 目標與非目標

目標

1. 學生從產品跳來登入，**三步內回到產品**；知道自己是在登入哪個產品。
2. 信中連結的頁面（確認 Email、重設密碼）永遠有明確結果與下一步。
3. 帳號管理頁讓人一眼看到「我是誰、有哪些登入方式」，再往下改。
4. **整潔、不被誤認成任何產品**；字標清楚可見。
5. 繁中（台灣）、繁中（香港）、英文各自完整，**同一時間只顯示一種語言**，無語言閃爍。
6. WCAG 2.2 AA。

非目標：不做品牌行銷頁；不做主題切換按鈕（跟隨系統）；不在帳號頁內加入產品功能；不引入 UI 框架、第三方網路字型或圖示庫（CSP：`default-src 'self'`、無 `unsafe-inline`；唯一的字型檔是自行託管的 Plus Jakarta Sans 拉丁子集，`font-src 'self'`）。

## 2. 設計原則（與每一條的理由）

| 原則 | 做法 | 理由 |
| --- | --- | --- |
| 中性優先 | 灰藍調的中性色＋墨藍文字；只有標誌帶紅 | 產品會換風格；帳號頁是它們的共同入口，不該替任何一個背書 |
| 平，不是疊 | 面只靠 1px 細線與底色差區分；整個系統只有對話框有一個陰影；圓角 3／4／6px | 陰影與大圓角正是「範本感」與 UniBooks 感的來源 |
| 結構靠規線，不靠卡片 | 帳號首頁的區塊是「全寬 2px 墨線＋標題＋內容」，不是一疊圓角卡片；管理後台的儀表板是一條以 1px 線隔開的數字帶，不是等寬卡片格 | 避免一律圓角卡片格的版型 |
| 顏色不單獨表意 | 狀態＝圓點＋文字（實心、空心環）；訊息＝符號（`!`、`✓`）＋底色；連結＝底線，不是色彩 | 色盲、強制色彩模式、也避免連結色綁死某個產品色 |
| 番茄紅只用在圖形 | 標誌、待審數量旁的小點；**從不當文字**，也不單獨傳達意義 | 對比不夠（§3）；品牌色要稀有才有辨識度 |
| 密度分開 | 帳號頁寬鬆（14px、40px 控制項、44px 觸控）；管理後台緊湊（13px 表格、30px 小按鈕、左側導覽列） | 學生用手機一次做一件事；工作人員整天看表格 |
| 沒有裝飾 | 無漸層、光暈、玻璃、emoji、每列一個圖示、置中英雄區 | 這些是 AI 範本的特徵，也不傳達資訊 |

## 3. 色彩 token 與對比（計算值）

token 只有一份：`web/src/styles/tokens.css`（`web/` 與 `admin/` 都 import，見 §15）。名稱依**角色**命名，不依色相命名，換色只改值。

| token | 淺色 | 深色 | 用途 |
| --- | --- | --- | --- |
| `--ink` | `#1C2140` | `#F5F1E8` | 文字、主按鈕底、焦點環、頭像底 |
| `--ink-2` | `#454B66` | `#C5C8D6` | 次要文字、連結列 |
| `--muted` | `#5A6078` | `#9EA3BA` | 標籤、說明、表頭 |
| `--paper` | `#F5F6F8` | `#0F1226` | 頁面底 |
| `--surface` | `#FFFFFF` | `#171A33` | 面（卡片、欄位、表格、對話框、頁首） |
| `--sunken` | `#ECEEF3` | `#1F2340` | 表頭、列 hover、次要訊息底、載入灰條 |
| `--line` | `#DFE2EA` | `#2A2F4D` | 裝飾線（列與列之間） |
| `--line-strong` | `#868CA3` | `#6F7596` | 所有可操作元件的邊 |
| `--signal` | `#E5533C` | `#F0715C` | 番茄紅（只用在圖形） |
| `--on-ink` | `#F5F1E8` | `#1C2140` | 放在 `--ink` 或 `--primary` 上的字 |
| `--primary` / `--primary-hover` | `#1C2140` / `#2E3560` | `#F5F1E8` / `#FFFFFF` | 主按鈕 |
| `--danger` / `--danger-bg` | `#B02A18` / `#FBEBE8` | `#F59A8C` / `#3A1D25` | 錯誤、刪除（番茄紅加深到可當文字） |
| `--warn` / `--warn-bg` | `#8A5200` / `#FAF0DC` | `#E8B25C` / `#33290F` | 待處理 |
| `--ok` / `--ok-bg` | `#17724A` / `#E6F3EC` | `#6FCF9B` / `#12332A` | 成功 |

**對比（WCAG 比值，以腳本計算；淺／深）**

| 組合 | 淺色 | 深色 | 要求 |
| --- | --- | --- | --- |
| `--ink` 在 `--surface`／`--paper` | 15.66／14.48 | 15.12／16.42 | 4.5 |
| `--ink-2` 在 surface／paper | 8.57／7.92 | 10.23／11.11 | 4.5 |
| `--muted` 在 surface／paper／sunken | 6.21／5.75／5.35 | 6.82／7.40／6.12 | 4.5 |
| `--line-strong` 在 surface／paper（欄位、按鈕的邊） | 3.34／3.09 | 3.78／4.11 | 3（UI 元件） |
| 主按鈕字 `--on-ink` 在 `--primary`／hover | 13.89／10.38 | 13.89（hover：白底墨字，更高） | 4.5 |
| `--danger` 在 surface／`--danger-bg` | 6.58／5.69 | 8.02／7.15 | 4.5 |
| `--warn` 在 surface／`--warn-bg` | 6.39／5.65 | 8.89／7.48 | 4.5 |
| `--ok` 在 surface／`--ok-bg` | 5.93／5.19 | 8.99／7.23 | 4.5 |
| **番茄紅 `#E5533C` 在白 `#FFFFFF`** | **3.73** | | 圖形 3、文字 4.5 ✗ |
| **番茄紅在墨藍 `#1C2140`** | **4.20** | | 小字 4.5 ✗ |
| **番茄紅在米白 `#F5F1E8`** | **3.31** | | 小字 4.5 ✗ |
| 米白在番茄紅（白字放在紅底上） | 3.31／3.73（白） | | ✗ |
| 深色 `--signal #F0715C` 在 surface／paper | | 5.86／6.36 | |

結論與規則：番茄紅在三個品牌底色上都**低於 4.5:1**，所以只當**圖形**（標誌、7px 的待審圓點；圓點旁一定有墨色數字）；錯誤文字用同色系加深的 `--danger`。主按鈕決定用**墨藍底、米白字**（深色主題反過來：米白底、墨藍字），不用番茄紅按鈕。焦點環是 2px `--ink`＋2px 間隙，在每個底上都 ≥ 14:1。

## 4. 字型與字級

- 字型：**Plus Jakarta Sans**（可變字重 200–800，拉丁子集，27 KB，`web/src/styles/fonts/plus-jakarta-sans-latin-wght-normal.woff2`，授權 `OFL.txt` 同目錄）。`@font-face` 在 `tokens.css`，字型檔隨各專案的 CSS 打包到自己的 `_astro/`（`font-src 'self'`，沒有內嵌成 data URL）。`unicode-range` 只含拉丁，**中文一律落到系統字型**：`ui-sans-serif, -apple-system, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", system-ui`。不託管 CJK 字型（單檔數 MB）。
- 為什麼不是襯線：襯線（UniBooks 的 Fraunces）是 UniBooks 的辨識；品牌字標本身就是 Plus Jakarta Sans，介面用同一個字型最一致。
- 字級（px）：`--text-2xl 26`（帳號首頁的姓名）、`--text-xl 22`（頁面與卡片標題；管理後台頁標題 20）、`--text-lg 17`（區塊標題）、`--text-md 16`（觸控輸入，避免 iOS 放大）、`--text-base 14`（內文）、`--text-sm 13`（表格、次要行）、`--text-xs 12`（標籤、狀態）。標題字重 700、字距 −0.01em；內文 400；標籤與按鈕 600。數字一律等寬（`tabular-nums`）。
- 行高：內文 1.6，標題 1.3。

## 5. 間距、形狀、動態

- 間距：4px 單位：`--space-1…8` ＝ 4、8、12、16、24、32、48、72。
- 形狀：`--radius-s 3`（標籤、ADMIN）、`--radius 4`（按鈕、欄位、面板、列）、`--radius-l 6`（只有對話框）。**沒有**陰影，只有對話框一個 `0 8px 28px` 的邊緣陰影，因為它浮在遮罩上。
- 動態：`--motion .14s`，用在色彩與邊框轉換；載入圈、灰條脈動、頁首載入線與轉動的 CycleUni 標誌（§8 的「載入」）。帳號首頁另有兩種 160ms 的動態（`web/src/lib/lists.ts`）：新的或改過的列原地淡入、其下的內容從原位置滑到新位置；頁面一開始就是最終狀態，動態只是過渡，不擋操作。`prefers-reduced-motion` 全部停止（按鈕裡的載入圈改成三個靜止的點）。載入狀態一律等 `--busy-delay`（.25s，與 `lib/dom.ts` 的 `BUSY_DELAY` 相同）才出現，很快就有結果時不閃一下。沒有裝飾用的進場、沒有上浮、沒有按下縮放。
- 版面常數：`--header-h`（68px，手機 56px；管理後台 56／52px）、`--logo-h`（32px，手機 26px；管理後台 28／26px）、`--column 1120px`、`--gutter 16px`。**所有 sticky 位置與錨點位移都由 `--header-h` 推出**，改頁首高度只動一個值。

## 6. 元件

### 6.1 頁首與大字標

```
┌─────────────────────────────────────────────────────────────┐
│ [C·CycleUni]  帳號                          繁體中文(台灣) ▾  │  ← 68px（手機 56px），白底，底線 1px
└─────────────────────────────────────────────────────────────┘
```

- **字標**：品牌套件的透明底橫式字標（淺／深各一，用 `<picture>` 與 `prefers-color-scheme` 切換）。原檔畫在 304×120 的畫板上，墨跡只佔高度的約 55%，所以過去設 30px 高時，字標實際只有約 16px。`scripts/sync-brand.mjs` 在複製時**只改 `viewBox`**（裁到墨跡，圖形不動；原檔不變，仍以標誌 repo 為準；如標誌 repo 的畫板改了，腳本會直接報錯要求重新量測），因此 CSS 的 `height` 就是看得見的高度：桌面 **32px**（管理後台 28px）、手機 **26px**，頁尾 20px。favicon 也用裁過的圖示，不再縮成一個小點。
- 驗證：瀏覽器量得頁首字標 1280 寬時 32px 高（管理後台 28px 高、105px 寬）。
- 「帳號」是字標後的 13px／600 muted 文字，沒有分隔線方塊。
- 語言選單是**一般的小型下拉**（有邊框、32px，觸控 44px），不是虛線文字選單。手機上寫出完整名稱（截斷後台灣與香港的繁中看起來一樣）；只有旁邊還有名稱與登出時才限寬。< 375px 收起「帳號」二字讓出位置。
- 登入與授權卡片**不再重複放大字標**：頁首已經有 32px 的字標；卡片的上緣留給「這次登入哪個產品」。

### 6.2 管理後台的 ADMIN 標籤

照 UniCou 管理後台的做法：標誌後面一個小標籤。UniCou 的標記是 `<a class="brand"><img mark/><span class="brand-name">UniCou</span><span class="brand-tag">ADMIN</span></a>`，樣式是 `font: 700 11px/1 sans; letter-spacing: .14em; padding: 5px 8px; border-radius: 4px`，底色為強調色淡色、字為強調色。這裡只重現這個**模式**：`<span class="tag">ADMIN</span>`，同樣的 11px／700／字距 .14em／5px 8px，但**墨底米白字**、3px 圓角（深色主題自動反相），不帶任何產品或強調色，所以在手機上也一眼分得出「這是後台」，且不會跟 UniCou 的後台混在一起。文字是字面的 `ADMIN`（不翻譯，與 UniCou 相同；頁面 `<title>` 仍帶翻譯後的「管理後台」）。

### 6.3 其他元件

| 元件 | 規格 |
| --- | --- |
| 按鈕 | 40px（觸控 44px），14px／600，4px；主要＝墨藍底米白字；`.secondary`＝白底、`--line-strong` 邊；`.danger`＝白底、`--danger` 邊與字；`.small` 30px；hover 只換底色；停用 opacity .5 |
| 登入方式按鈕（`.social`） | 次要按鈕，左側 12px 處一個 18px 圖示，文字在其餘寬度置中。**全部是我們自己的按鈕**，同一個樣式（Google 自己的按鈕不能改外觀，所以不用）；Google 按下後，支援 FedCM 的瀏覽器在畫面中央開 Google 的帳號視窗，其他瀏覽器轉址登入；打開登入頁時也會自動跳出 Google 的小視窗（[02](02-rpc-api.md) §4.5），使用者一開始用別的方式登入就收起。帳號首頁的「連結 Google」用同樣的按鈕。通行密鑰沒有常駐按鈕：由瀏覽器列在 Email 欄位的自動填入建議裡（`web/src/lib/passkey-autofill.ts`），只有瀏覽器做不到、或產品以 `method=passkey` 指定時才顯示按鈕。圖示在 `web/src/styles/icons/`：Google 的 G 用原色不改、Apple 標誌只用純黑（深色主題純白）、通行密鑰是與帳號首頁相同的鑰匙；學校按鈕沒有圖示。圖示畫在 `::before`，因為換語言會換掉按鈕的全部文字；`verify-dist.mjs` 會擋下在 `data-t` 元素裡放其他元素的頁面 |
| 欄位 | 40px（觸控 44px、16px 字），1px `--line-strong` 邊，4px，白底；hover 邊變 `--ink-2`；focus 邊變 `--ink` 加焦點環；標籤在上，13px／600，**不用 placeholder 當標籤** |
| 訊息 | `--sunken` 底（錯誤、成功用 `--danger-bg`、`--ok-bg`）＋符號 `!`／`✓`／轉圈；`role` 依狀況。上一次的錯誤在重試期間變淡（`stale()`）而不是消失，下方不跳動 |
| 狀態標籤 `.badge` | 7px 圓點＋12px／600 文字：預設空心環（muted）、`.ok` 實心 ok、`.warn` 實心 warn、`.bad` 實心 danger 且字也是 danger。**圓點加文字**，不是色塊 |
| 面板 `.panel` | 白底、1px `--line`、4px、內距 24（手機 16）；帳號首頁的區塊內不用面板 |
| 列 `.row` | 12px 上下內距、列間 1px `--line`；第一欄 600 |
| 空狀態 | 一行 13px muted 文字，上下 16px。沒有虛線框、紙紋、插圖 |
| 對話框 | 白底、1px `--line-strong`、6px、唯一的陰影；`::backdrop` 為 50% 墨色 |
| 連結 | 墨色＋1px 底線（hover 2px），底線才是「這是連結」的訊號 |
| 頁尾 | 頂線 1px；20px 字標＋一句話＋服務條款／隱私權聲明；連結 32px（觸控 44px） |

### 6.4 認證卡片與產品情境

- 卡片：400px、白底、1px `--line`、4px 圓角、**沒有陰影**、內距 32（手機 24／16），放在 `--paper` 底上；頁面頂端留 48px（手機 24px），不置中到螢幕中央。
- 卡片頭（`Card.astro`）：先是一行**產品情境**（20px 的產品小標誌＋「登入以繼續使用 UniBooks」，13px／600 muted），再是標題 h1（22px）。沒有產品脈絡（直接開登入頁、忘記密碼）時只有標題。登入、註冊、授權三頁都有這一行（授權頁只寫產品名，標題已說明用途）。
- 卡片底部（`.card-foot`）：細線下一行置中的另一條路：登入頁「還沒有帳號？註冊」、註冊頁「已經有帳號？登入」、忘記密碼「回到登入」。「忘記密碼」留在登入按鈕下方。
- **第一次繪製就是最後的形狀**：Turnstile 先留 65px（`#ts.reserved`，元件有結果或載入失敗後改由它自己的高度決定）；Google／Apple 是否啟用、頁尾連結由建置時的公開設定直接寫進 HTML；產品情境行與「先不顯示表單」由 `boot.js` 看網址加上 `html.for-product`／`html.no-form-yet`，頁面腳本接手後移除；學校按鈕由伺服器取得，接在清單最後。
- 由腳本移入焦點的標題與結果（`tabindex="-1"`）不畫焦點環：它們不是控制項，移焦點只為了讓報讀器讀出。
- **產品只在這一行出現**：頁面的顏色、按鈕、連結完全不隨產品改變（舊版的 `html[data-product]` 強調色切換已刪除，`applyProduct` 不再寫 `<html>`）。

## 7. 帳號首頁的結構

```
 ┌ 頁首 ────────────────────────────────────────────────────────┐
 │ 個人資料     │ ━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 2px 墨線              │  ← 目前項
 │ 登入方式     │ 個人資料                                          │  ← 標題 17px，區塊內沒有面板
 │ 登入裝置     │ [P] Platform Admin                               │  ← 頭像 44px 方塊（4px，墨底）＋名稱 26px
 │ 學校        │     name@example.com  ● 已驗證                    │
 │ 使用的產品…  │ ────────────────────────────                     │
 │ 刪除帳號     │ 姓、名、語言 … [儲存] ✓ 完成。                       │
```
- 一次只顯示一個區塊：個人資料（預設）、登入方式、登入裝置、學校、使用的產品與條款、刪除帳號。由網址的 `#` 決定（`/account#methods`），用 CSS 的 `:target` 切換，所以第一次繪製就是對的，上一頁、重新整理、重新登入後都回到同一個區塊；還沒儲存的字在切換後仍保留。不支援 `:has()` 的舊瀏覽器會照舊全部列出。
- 區塊導覽：桌面為左側 168px 垂直清單（目前項左側 2px 墨線，其他 2px `--line`）；< 880px 變成貼在頁首下方的橫向文字列（目前項底線 2px 墨色，並捲到看得見），位置＝`--header-h`。目前項有 `aria-current="page"`。內容最寬 720px。
- 頁首右上角的名稱只在頁面上看不到姓名時出現：捲出畫面後，或在個人資料以外的區塊（位置一直保留，旁邊的按鈕不會移動；手機不顯示）。
- 區塊：全寬 2px `--ink` 上線、`--space-3` 後接標題，內容直接放在頁面底上（欄位白底，列以 1px 線分隔）。刪除帳號區塊的上線與標題為 `--danger`。
- 區塊內的分組以 1px 線隔開。個人資料＝大頭貼、姓名與 Email（唯讀）／姓名與語言／Google 大頭貼／使用者名稱／Email；登入方式＝密碼與已連結的帳號（連續的列）／通行密鑰／兩步驟驗證。一個分組最多一個主要按鈕。
- 不常用的表單（改 Email、設定或移除密碼）收在一列後面（`<details class="fold">`）：列上寫目前的狀態（Email 地址、「已設定」／「尚未設定」），右側按鈕展開；完成後清空並收起，焦點回到那一列。
- 頭像：有 `avatarUrl` 時顯示圖片（載入完成前與載入失敗時都是名稱的第一個字）。CSP 的 `img-src` 只開放 `https://*.googleusercontent.com` 與 `https://assets.unibooks.app`（匯入的 UniBooks 頭像），其他主機的圖片會退回第一個字。
- 帳號有照片時，個人資料裡有一列「顯示 Google 大頭貼」：左邊是照片，右邊是開關，按下立即生效。關閉後頁首換成名字的第一個字，這一列仍看得到照片。沒有照片的帳號（只用 Apple、學校或密碼）沒有這一列。
- 使用者名稱：「@」固定在欄位內（`aria-hidden`，另有給螢幕報讀的說明），不屬於輸入值；打進或貼上的開頭「@」會自動去掉。
- 移除登入方式：Google／Apple／學校帳號、密碼、每把通行密鑰各算一種，還有另一種時才出現「移除」；只剩一種時改為一行說明（`canRemoveMethod()`，`web/src/lib/methods.ts`，與伺服器的 `methodCount` 相同）。
- 連結校園帳號（`/account#methods`，「連結 Google」旁）：還沒有校園帳號、且有學校開著學校登入並有信箱網域時才出現。一個學校 Email 欄位與一個按鈕，由網域找出學校（找不到時在按鈕旁說這所學校尚未開放登入）；帳號自己的 Email 已對到學校時只有寫著校名的按鈕。沒有設定信箱網域的學校不能在這裡連結。需要再次確認身分時，回來後接著做。
- 通行密鑰列：提供者圖示（淺／深色，沒有或載入失敗時是鑰匙圖示）、名稱、提供者（與名稱不同時）、建立與最近使用時間、「重新命名」（就地編輯：Enter 儲存、Esc 取消，焦點回到按鈕）、「移除」。
- 兩步驟驗證：開關（`role="switch"`），伺服器確認後才移動；沒有通行密鑰時停用並說明，關閉前先確認。
- 學校區塊：每個地區一塊（學校名稱＋狀態標籤＋標籤／值各行）。學生證申請顯示審核中／未通過（附原因）／已通過；審核中有「撤回」（先確認）。下面兩個收合列：「用學校 Email 驗證」（地址 → 寄出連結，結果行寫寄到哪裡；地址就是已確認的登入 Email 時直接驗證；信中連結見 §10.3）與「用學生證驗證」（選學校、學號、照片；學校清單打開時才讀 `GET /schools`）。已連結校園帳號的人兩列都不顯示：學校已說明他是誰。
- 合併帳號（`/account#methods`）：連結時發現那個登入方式屬於另一個帳號、且伺服器給了合併憑證（02 §5），連結列下方出現「合併另一個帳號」：「合併帳號」與「取消」。按下先用確認對話框說明哪個帳號留下、什麼會移過來、什麼不保留、不能復原。需要等產品搬資料時，結果行寫「正在合併」並每 4 秒查一次（重新整理後接著查）。被拒絕的原因各有文字（對方受限、對方開啟兩步驟驗證、已有合併進行中、用過不同產品、憑證過期、產品拒絕、逾時）。
- 回饋：每個分組（`[data-acts]`）有自己的結果行（`[data-state]`，`role="status"`，一開始就在 DOM），結果出現在按下的按鈕旁邊或該列表下方，不再是整頁一條。成功是 `✓` 加文字、沒有底色，6 秒後離開；失敗才有 `--danger-bg` 底色，留到下一次操作；要使用者再做一件事的（確認信已寄出）也留著。頁上方的貼頂訊息條（位置＝`--header-h`＋8px，手機再加導覽列高度）只說整頁的事：變更已完成但資料沒有更新（附「再試一次」）。
- 重畫：操作後重讀 `/me/overview`，只重畫資料有變的列（`syncList`）；沒變的列、正在編輯的表單、別的表單裡還沒儲存的字都保留。換語言只重畫，不發請求。焦點若因重畫而消失，依序回到：按鈕本身、收合列、同一列（或補上它位置的列）的第一個按鈕、區塊標題。

## 8. 管理後台

管理後台的**版面不同於帳號頁**（更密、有左側導覽列），**token 相同**。

```
┌ [CycleUni] [ADMIN]                            Platform Admin  我的帳號  [語言 ▾] ┐ ← 56px
├──────────────┬──────────────────────────────────────────────────┤
│ 總覽          │ 學生證審核                                         │ ← 頁標題 20px，底線 1px
│  儀表板       │                                                      │
│ 人員          │ 狀態 [待審核 ▾] 地區 [全部 ▾] 學校 [____] [套用篩選]  │ ← 篩選：標籤 12px muted，控制項 32px
│  使用者       │ ┌送出────┬使用者──┬學號────┬學校─────┬狀態──┐       │
│  員工角色     │ │ …       │ …      │        │          │● 待審 │ ← 表格 13px
│ 學校          │ └────────┴────────┴────────┴──────────┴──────┘       │
│  學生證審核 ● 5│                                                      │
│ 平台 …        │                                                      │
└──────────────┴──────────────────────────────────────────────────┘
```

- **導覽列**：左側 224px，白底、右線 1px，群組標題 12px muted，項目 34px、13px；目前項＝左側 2px 墨線＋`--sunken` 底＋700。待審數＝7px 番茄紅圓點＋墨色數字。≤ 800px 收成頁首的「選單」按鈕，打開是頁首下方的整面選單（主內容 `inert`，Esc 關閉並把焦點還給按鈕）。選左側導覽列而不是頂部導覽：項目有 10 個以上並依權限增減，側欄不會換行也不會與 ADMIN 標籤爭位置。
- **頁首**：56px，28px 字標＋`ADMIN` 標籤；右側為名稱（muted，最寬 16rem，過長以省略號截斷，完整 Email 放在 title）、我的帳號、登出、語言。手機 52px、字標 26px，觸控裝置上按鈕一律 44px；≤ 800px 頁首只留字標、標籤與「選單」，名稱、語言、我的帳號、登出都在選單最下方。
- **表格**：白底、1px `--line`、4px；表頭 `--sunken` 底、12px／700 muted、下線 `--line-strong`；儲存格 13px、上下 7px；列間 1px `--line`；hover 列 `--sunken`；識別碼用等寬字。狀態＝圓點加文字（§6.3）；次要行（Email、地區）12px muted。欄寬固定（`table-layout: fixed`，日期、狀態、操作、代碼各有寬度），所以骨架與資料的欄位對齊。**依表格容器的寬度變化，不看視窗**：≤ 900px 時間折到日期下一行，讓名稱保有寬度；≤ 700px（手機、抽屜裡的表格）每一列變成一塊，第一行是名稱與狀態，其餘是「標籤　值」，操作在最下面。任何寬度都不截斷，也不橫向捲動。
- **列表狀態行**：篩選與表格之間固定一行（顯示 20 / 42 位使用者），`role="status"`；查詢不合規定的說明也寫在這裡。
- **動作的主次**：一個畫面只有一個主按鈕（使用者頁＝搜尋；學校主檔＝新增學校）。換檢視的「待複審的停權」與「批次匯入」是頁標題右側的次要按鈕；「套用篩選」也是次要，因為選單一改就會套用。表格裡每列重複的危險按鈕只有紅字，邊線維持灰色，hover 才變紅。
- **載入**：列表、抽屜、儀表板都用和內容同形的骨架，0.4 秒後才開始脈動（reduced-motion 時靜止）。重新讀取時舊的列留著。
- **結果行**：成功與失敗固定顯示在畫面右下角；有對話框開著時移到最上層的對話框裡。成功 6 秒後消失，錯誤留到按「關閉」。
- **篩選**：一條平的列，標籤 12px muted 在控制項上方，控制項 32px（觸控 44px），沒有底色。
- **抽屜**：從右側滑出的對話框，560px，白底、左線 1px；標題列貼頂，區塊標題 12px／700 muted。儲存、核准、拒絕、鎖定／解除鎖定帳號等決定列貼在抽屜底部，不必捲到最後，也不和區塊裡的按鈕疊在一起。久久用一次的表單（施加處分、SSO、發布條款）摺疊起來；欄位多的（SSO）依用途分段加框，「啟用」放在最後、儲存之前。關閉後焦點回到打開它的那一列。
- **再次確認身分的對話框**：單欄，由上到下是通行密鑰（主按鈕，焦點在這裡）、用登入視窗確認、（帳號有密碼時）密碼欄與它自己的「確認」、最後是沒有邊框的「取消」。錯誤用錯誤樣式寫在按鈕上方。
- **儀表板**：一個以 1px 線隔出格子的數字帶（`gap:1px` 加線色底），數字 30px／700；不是等寬圓角卡片。
- **與 UniCou 後台的差別**：UniCou 的標籤與導覽以強調色（淡藍）表達、導覽在頂部；這裡的標籤是墨底、導覽在左側、全部中性。

## 9. 使用者與網址

### 9.1 使用者與旅程

| 使用者 | 從哪來 | 旅程 |
| --- | --- | --- |
| 學生（多數，手機為主） | 產品的「登入」→ `/account/login?return=/account/authorize?client_id=…` | 登入（密碼／Google／Apple／passkey／學校）→ 授權頁自動導回產品；第一次或條款更新時多一步同意 |
| 新使用者 | 登入頁的「建立帳號」 | 註冊 → 收驗證信 → 點連結、設定密碼 → 登入 |
| 忘記密碼的人 | 登入頁 | 填 Email → 收信 → 點連結 → 設新密碼 → 登入 |
| 收信的人 | 信中連結 | `/confirm-email`：看到處理中 → 成功或失敗 → 下一步；`/verify-email`、`/reset-password`：設定密碼 → 成功或失敗 → 下一步 |
| 管理帳號的人 | `/account` | 看總覽 → 改資料／密碼／passkey → 看裝置 → 必要時刪除帳號 |
| 同意條款的人 | 授權頁偵測到未同意或有新版 | 看列表 → 閱讀 → 勾選 → 同意並繼續 |
| 管理員（極少） | `/account/admin-terms` | 看各文件現行版本與同意人數 → 發布新版（有二次確認） |
| 收到學校信箱驗證信的人 | 信中連結 `/account/verify-school-email?id=…&token=…` | 看到處理中 → 成功（學校、地區、到期日）／已驗證過／連結失效 → 回到 UniBooks |
| 審核學生證的管理員 | `/account/admin-school-ids` | 篩選（預設待審核）→ 開啟申請看照片與重複學號提示 → 核准，或填原因後拒絕 |
| 處理學校驗證的管理員（客服） | `/account/admin-school-verifications` | 篩選 → 撤銷有效驗證（填原因、確認對話框）|

### 9.2 資訊架構與網址

```
/account                    帳號首頁（需登入；未登入導到 login，return 回來）
/account/login              登入
/account/register           註冊
/account/forgot-password    忘記密碼
/account/reset-password     重設密碼（信中連結）
/account/verify-email       確認 Email（信中連結）：設定密碼後才確認
/account/confirm-email      確認新 Email（信中連結）
/account/authorize          授權＋同意條款（產品導來；多半只閃過「處理中」）
/account/verify-school-email 確認學校信箱（信中連結；只由頁面 POST，連結被掃描器 GET 不會消耗）
/account/school-invite       接受學校管理員邀請（信中連結；行為見 §18.1）
/account/admin/*            管理後台（獨立專案 admin/，見 §8、§18）
/account/admin-terms ...    舊網址，301 到 /account/admin/terms、student-ids、verifications
其他 /account/*（含 /account/admin/*） 找不到頁面（web/src/pages/404.astro → dist/404.html，狀態 404、noindex；網址一律絕對路徑，任何深度都能用；
                            由 Worker 回應且不快取：api/src/middleware/error.ts）。/account/api/* 找不到仍回 JSON 404。
```

管理頁已搬到 `admin/`（§8、§18）；§10 的管理頁段落只保留行為說明，畫面以 §8 為準。

全站外框：頁首（字標、語言）／內容／頁尾（字標、一句話、服務條款、隱私權聲明）。帳號首頁另有區塊導覽。

## 10. 逐頁行為

畫面規格在 §6–§8；這裡只記行為。登入、註冊、忘記密碼、重設密碼都是同一張認證卡片（§6.4）：標題、（可選的）產品情境行、欄位（密碼規則寫在標籤上）、Turnstile（有 site key 時先留位置，§6.4）、滿版主要按鈕、訊息、底部連結（登入頁：忘記密碼，其後以「或」分隔社群與通行密鑰按鈕，最後是「還沒有帳號？註冊」）。登入成功後按鈕維持處理中，直到瀏覽器離開（`leaving()`）；從上一頁快取回來時還原（`releaseBusy()`）。送出時按鈕進入處理中；註冊與忘記密碼成功後表單換成「請查看信箱」結果（§14）。註冊與重設密碼的新密碼要輸入兩次（只在頁面上比對，不一致時訊息顯示在第二欄，只送出一個）。按下送出不會重跑 Turnstile：請求失敗才換新的驗證供重試。重設密碼成功後換成結果與「登入」。

**學校登入不必選學校**（登入與註冊頁，`web/src/lib/school-mode.ts`）：Email 網域是某校的信箱網域、密碼欄又是空的，密碼欄（與只為密碼存在的忘記密碼、Turnstile、註冊頁的再輸入一次）讓出位置，主按鈕改為「前往{學校}登入」（學校自訂按鈕文字時用它）。這些欄位整個收起（不留空白，按鈕跟著上移），焦點所在的欄位不收；讀螢幕軟體以 polite 區域告知一次，焦點不自動移動。密碼欄已有內容（密碼管理員填的）時維持密碼表單。一個文字按鈕可在兩種方式間切換（改用密碼登入／改用密碼註冊／改用{學校}登入）。清單還沒到就按 Enter 時最多等 1.5 秒；清單載入失敗就是原本的密碼表單。有自己登入頁的學校，學校密碼只在學校的頁面輸入；以密碼查核的學校（docs/18）不在這份清單裡，它的地址就是一般的密碼表單。帳號頁連結學校帳號時，地址找不到學校頁面就在原地多一個密碼欄。找不到的學校（沒有信箱網域，或網域與別校相同）保留原本的學校按鈕。

### 10.1 單一目的頁（確認 Email／確認新 Email）

```
  確認 Email
  ⟳ 處理中…                         ← 訊息條（loading）；結果出來後變 成功／失敗
  登入                              ← 下一步連結（主要樣式的連結按鈕）
```
「處理中」與下一步按鈕的位置一開始就留好：訊息條 .25 秒後才顯示，按鈕等結果出來才看得見，結果出現時版位不動。

### 10.2 授權與同意（`authorize`）

大多數情況只看到「處理中」並跳回產品（卡片＋產品標誌＋載入訊息條），不多打 `/me`。頁面停下來時（要同意條款、要通行密鑰、或出錯），才讀一次 `GET /me`，顯示目前登入的帳號，並提供「切換帳號」與「取消，回到 {product}」。條款設定與帳號都讀完才一次顯示，其間維持「處理中」；讀不到帳號時仍可同意，讀不到條款時顯示錯誤。按下同意後回到「處理中」：

```
  [UB] UniBooks 想使用你的 CycleUni 帳號        ← h1（authorizeHeading；不明的 client 仍是「繼續」）
  ┌──────────────────────────────────────────────┐
  │ [王] 王小明                       切換帳號     │ ← 目前登入的帳號（sunken 底）；切換＝POST /auth/logout 後回登入頁
  │      wang@example.com                         │
  └──────────────────────────────────────────────┘
  使用 UniBooks 前，請先閱讀並同意以下條款。      ← 說明（consentIntro）
  ┌──────────────────────────────────────────────────────┐
  │ ☐ 條款 CycleUni                    版本 2026-12-01      │
  │    [服務條款] [隱私權聲明]                              │
  ├──────────────────────────────────────────────────────┤
  │ ☐ 條款 UniBooks                    版本 2026-12-01      │
  │    [服務條款] [隱私權聲明]                              │
  └──────────────────────────────────────────────────────┘
  [        同意並繼續        ]
  [     取消，回到 UniBooks    ]                 ← 次要按鈕；POST /authorize/cancel 取得帶 error=access_denied 的登記網址
```
一份文件一列：核取方塊整列可點（≥ 44px，文字 600）、版本 12px muted 在文字下一行、兩個小型次要按鈕（開啟閱讀對話框：標題列＋iframe，手機近全螢幕，傳 `theme=light|dark`）。列表為 4px 面板，列間 1px `--line`。

### 10.3 學校信箱確認（`verify-school-email`）

與 §10.1 同型。載入時讀 `id`、`token`，**立刻**用 `history.replaceState` 把兩者從網址移除，再 `POST /account/api/school/email/confirm`（只有 POST，信件掃描器 GET 連結不會消耗 token）。回應只有學校 id 與地區代碼，沒有學校名稱（HTTP 目前沒有學校清單），所以顯示 `TW-NTU（TW）`。

```
  確認學校信箱
  ✓ 學校信箱驗證完成：TW-NTU（TW），有效至 2028/12/10 下午8:57。     ← status 'verified'（無到期日時省略「有效至」）
  你可以回到 UniBooks 繼續使用。
  前往帳號
```
已驗證過（`status:'already'`）顯示「這個學校信箱已經驗證過了：…」同樣是成功樣式；失效、過期、被新連結取代為紅色「連結已失效或已使用過。」；地址被占用、學校未支援等沿用 `school.err*` 的文案（§13.3）。

### 10.4 學生證審核（`admin-school-ids`）

```
  學生證審核                                    ← 頁標題（左側導覽列為目前項）
  ┌ 篩選（無底色）───────────────────────────────────────┐
  │ 狀態 [待審核 ▾]  地區代碼 [__]  學校代碼 [____]  [套用篩選] │
  └─────────────────────────────────────────────┘
  待審核 2 件                                   ← 全部待審，不受篩選影響
  ┌送出──────┬使用者──────┬學號───┬學校──────┬狀態───┐
  │ 2026/12/10 │ Amy Lin       │ B12345 │ TW-NTU（TW）│ ● 待審核 │  ← 點一列開抽屜；手機上一列是一塊（§8）
  └────────┴─────────┴──────┴────────┴──────┘
  [載入更多]                                    ← 滿 50 筆才出現；以最後一筆 createdAt 作 before
```
點一列開啟抽屜（§8；詳情讀取失敗時在抽屜裡重試）：使用者、學號、學校（名稱、id、地區）、使用者宣告的學校、狀態、送出／審核時間、拒絕原因、這位使用者的其他申請、**同校同學號的其他帳號**（重複使用提示）、學生證照片，底部固定 `核准`（先確認）與 `拒絕`（`--danger` 邊，另開對話框填原因，必填 ≤ 500）。已決定的申請不顯示這兩個按鈕與照片。
照片：抽屜開啟後才以 `fetch`（帶 cookie、`cache: 'no-store'`）取 `GET /admin/student-id-requests/{id}/image`（每次讀取伺服器端寫稽核），轉成 blob 網址放進 `<img>`；抽屜關閉、改看別筆或離開頁面時 `URL.revokeObjectURL`，進行中的請求以 `AbortController` 取消。CSP 因此在 `img-src` 加 `blob:`（只有圖片，script／style 不變）。
結果：成功關閉抽屜，那一列離開待審列表，件數與導覽數字減一，結果行顯示「已核准。」／「已拒絕。」；失敗（例如 `school.errAlreadyDecided`、`school.errStudentNumberTaken`）顯示在抽屜或原因對話框內，不關閉。

### 10.5 學校驗證（`admin-school-verifications`）

篩選：驗證狀態（預設有效）、使用者 ID、地區、學校。列：`TW-NTU（TW），學校信箱`、使用者、驗證與到期時間、（已撤銷者）撤銷時間與原因；右側狀態標章（有效／已過期／已撤銷）與 `撤銷驗證`（只有仍有效者）。撤銷開啟確認對話框：說明後果（使用者失去該地區驗證並收到通知信）、原因欄位（必填 ≤ 200）、`撤銷驗證`（`--danger` 邊）／`取消`。分頁同 §10.4。


## 11. 響應式

- 360px 起單欄；欄位、按鈕滿版；Turnstile 置中；導覽為橫向連結列；登入卡片內距 24／16；頁首 56px、字標 26px。
- ≥ 600px：左右留白 24px；姓／名並排。
- ≥ 720px：篩選列多欄。
- ≥ 880px：帳號首頁左導覽（sticky）＋右內容；< 880px 導覽為貼頂的橫向連結列。
- 對話框手機近全螢幕（閱讀）；`100dvh` 並提供 `100vh` 後備；`env(safe-area-inset-*)`。
- 360px 不得水平捲軸；200% 縮放仍可用。

## 12. 無障礙檢查表（WCAG 2.2 AA）

- [x] 內文對比 ≥ 4.5:1，UI 元件與焦點環 ≥ 3:1（淺／深兩套都驗，數字在 §3；token 的組合由 `web/test/styles.test.ts` 檢查）。
- [x] 番茄紅不當文字；狀態不單靠顏色（圓點形狀＋文字）。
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

## 13. 語言與文案

### 13.1 語言

三種：`zh-TW`、`zh-HK`、`en`，完整字典（`web/src/i18n/*.ts`），三者 key 完全一致（測試把關），不允許缺 key 時退回他語。解析順序：`?lang=` → `localStorage.uc_lang` → `navigator.language`（zh-HK／zh-MO → zh-HK，其他 zh → zh-TW，其餘 en）。靜態 HTML 是 zh-TW 字典文字；`boot.js`（外部、阻塞）加 `html.js` 並決定語言；緊接著的 `words.<hash>.js`（`web/scripts/words.mjs` 建置時產生，web 與 admin 各一份，只有靜態頁面用到的 zh-HK 與 en 文字）讓 `boot.js` 在 HTML 解析完就換好文字、標題與 `<html lang>`，不等頁面腳本；兩者必須在 `<title>` 之前。CSS 在語言套用前隱藏 `[data-t]` 與語言選單（3 秒保險後顯示），故無錯語言閃爍。頁首語言選單與帳號頁「語言」選項相同。

帳號儲存的語言（`users.locale`）隨帳號首頁的資料到達：這個瀏覽器還沒有選過語言，或帳號的值與上次看到的（`localStorage` 的 `ua-account-lang`）不同時，採用它並寫入 `uc_lang`，之後的造訪從第一次繪製就正確（新裝置第一次會在資料到達時換一次）。欄位預設值是 `zh-TW`，所以第一次看到 `zh-TW` 時不取代瀏覽器語言。

### 13.2 語氣規則

承襲產品：短、平實、不責怪、不洩漏帳號是否存在；按鈕用動詞（儲存、登入、同意並繼續）；「你」不用「您」；同一概念同一詞（見下表）；不雙語並列；不放行銷句；錯誤＝發生什麼＋怎麼辦；句末句號，按鈕不加；稱呼使用者用「對方」，不用「它」。

中文句子裡不用英文標點串接：清單用「、」，同一句的子句用「，」（`joinList`／`joinClauses`，`web/src/i18n/format.ts`）；英文用 “, ”。時間只到分鐘（`dateStyle: medium`、`timeStyle: short`）；帳號首頁 7 天內的過去時間寫成相對時間（「3 小時前」），更早的與建立、驗證、到期只寫日期；沒有值時用獨立的句子（「建立於 …，尚未使用」），不拼成「最近使用 尚未」。

**術語表**（2026-12-16 統一；網頁與管理後台相同）：

| 概念 | zh-TW | zh-HK | en | 說明 |
| --- | --- | --- | --- | --- |
| passkey | 通行密鑰 | 通行密鑰 | passkey | iOS 與 Android 系統視窗在同一刻顯示的詞；不再保留英文 |
| 帳號的電子郵件地址 | Email | 電郵 | email | 不寫 e-mail、電子郵件、信箱 |
| 學校給的信箱 | 校園信箱 | 校園電郵 | school email／campus email | 不再混用「學校信箱」 |
| 用學校登入的帳號 | 校園帳號 | 校園帳戶 | school account | 不顯示學校的內部代碼 |
| 一個登入中的瀏覽器 | 登入裝置 | 登入裝置 | device | 後台也用這個詞，不寫「使用中的登入」；移除＝「登出」 |
| 帳號 | 帳號 | 帳戶 | account | |

### 13.3 各頁文案（zh-TW ／ zh-HK ／ en）

| 位置 | zh-TW | zh-HK | en |
| --- | --- | --- | --- |
| 字標旁的文字 | 帳號 | 帳戶 | Account |
| 登入 h1／按鈕 | 登入 | 登入 | Sign in |
| 卡片底部 | 還沒有帳號？／已經有帳號？ | 還沒有帳戶？／已經有帳戶？ | No account yet? / Already have an account? |
| 登入 kicker | 登入以繼續使用 {product} | 登入以繼續使用 {product} | Sign in to continue to {product} |
| 連結 | 忘記密碼／建立帳號 | 忘記密碼／建立帳戶 | Forgot password / Create account |
| 註冊 h1 | 註冊 | 註冊 | Create account |
| 忘記密碼 h1／按鈕 | 忘記密碼／送出 | 忘記密碼／提交 | Forgot password / Send |
| 重設密碼 h1／按鈕 | 重設密碼／儲存 | 重設密碼／儲存 | Reset password / Save |
| 確認 Email h1 | 確認 Email | 確認電郵 | Confirm email |
| 處理中／完成 | 處理中…／完成。 | 處理中…／完成。 | Working…／Done. |
| 授權 h1 | {product} 想使用你的 CycleUni 帳號（不明的 client：繼續） | {product} 想使用你的 CycleUni 帳戶 | {product} wants to use your CycleUni account |
| 授權：帳號列／取消 | 切換帳號／取消，回到 {product} | 切換帳戶／取消，回到 {product} | Use another account / Cancel and go back to {product} |
| 同意列 | 我已閱讀並同意 {name} ／ 版本 {version} | 同上 | I have read and agree to {name} / Version {version} |
| 同意按鈕 | 同意並繼續 | 同意並繼續 | Agree and continue |
| 帳號首頁 | 個人資料、登入方式、通行密鑰、登入裝置、學校、使用的產品與條款、刪除帳號 | 帳戶…（同義） | Profile, Sign-in methods, Passkeys, Devices, School, Products and terms, Delete account |
| 頁首（已登入） | 名稱＋登出 | 同 | name + Sign out |
| 空狀態 | 尚未新增通行密鑰。／尚未使用任何產品。 | 同 | No passkeys yet. / You have not used any product yet. |
| 刪除 | 刪除後，你在各產品的資料會匿名處理，無法復原。 | 同 | Once deleted, your data in every product is anonymised. This cannot be undone. |
| 寄出信件 | 請查看信箱／我們寄了一封信到 {email}，請依信裡的說明完成註冊。／重寄 | 請查看收件箱／…／重新發送 | Check your email / We sent an email to {email}. … / Resend |
| 頁尾 | 服務條款、隱私權聲明 | 服務條款、私隱政策 | Terms of Service, Privacy Policy |
| 校園信箱確認 h1 | 確認校園信箱 | 確認校園電郵 | Confirm school email |
| 校園信箱成功 | 校園信箱驗證完成：{school}（{region}），有效至 {expires}。 | 校園電郵驗證完成：…（同） | School email verified: {school} ({region}), valid until {expires}. |
| 已驗證過 | 這個校園信箱已經驗證過了：{school}（{region}）。 | 這個校園電郵已經驗證過了：… | This school email is already verified: … |
| 回產品 | 你可以回到 UniBooks 繼續使用。 | 同 | You can return to UniBooks. |
| 管理頁籤 | 條款版本／學生證審核／學校驗證 | 同 | Terms versions / Student ID review / School verifications |
| 審核動作 | 核准／拒絕／拒絕原因（必填，最多 500 字） | 同 | Approve / Reject / Reason for rejecting (required, 500 characters at most) |
| 撤銷 | 撤銷驗證／撤銷原因（必填，最多 200 字） | 同 | Revoke / Reason for revoking (required, 200 characters at most) |
| 狀態 | 待審核、已核准、已拒絕、已取消；有效、已過期、已撤銷 | 同 | Pending, Approved, Rejected, Cancelled; Active, Expired, Revoked |
| `school.err*` | 15 個錯誤碼各有專屬文案（例：這份申請已經有結果了。） | 同（用語：電郵、帳戶、相片） | e.g. This request has already been decided. |

完整字串以字典檔為準。

## 14. 狀態

| 狀態 | 作法 |
| --- | --- |
| 載入（每一頁） | 第一次繪製就看得到，不必等腳本：頁首底線有一條 `--signal` 色的線來回跑，直到頁面腳本接手（`html.live`）；帳號首頁與管理後台跑到資料到達為止。頁面原文是 zh-TW，所以 `boot.js` 判斷訪客用 zh-TW 時文字立即顯示；其他語言由 `words.<hash>.js` 在解析完時換好文字（§13.1），在那之前標題與標籤的位置先放灰條。`scripts/preload.mjs` 在建置後替每頁加上 `modulepreload`，腳本少等一次來回 |
| 載入（單一目的頁） | 授權、確認 Email、轉往 Google／Apple、第二步：卡片中央是轉動的 CycleUni 標誌（圓點繞著圓環跑，44px），下面一行文字；.25 秒後出現（取代剛按下的按鈕時立即出現，`.now`）。這些頁不再顯示頁首的線 |
| 載入（帳號首頁） | 骨架從第一次繪製就在（名稱、事實、每個列表各有灰條，欄位與按鈕變淡且 `inert`），不論這個瀏覽器有沒有登入過；資料到達後原地淡入，沒有登入則轉往登入頁。灰條 0.4 秒後才開始脈動。骨架的列數與高度取自上次的頁面（`localStorage` 的 `ua-home-shape`，只有高度、寬度與出現過的部分，沒有帳號資料；登出時清除），所以再次造訪版位不跳；第一次造訪用預設列數。讀取失敗：原因＋「再試一次」，不顯示空白表單。載入與完成都由 `role="status"` 報讀 |
| 載入超過 8 秒 | 視窗底部出現「連線比平常慢，還在載入…」與「重新載入」（`boot.js`，所以連頁面腳本下載不到時也有）。只能做一次的動作（確認 Email、授權）只有文字，沒有「重新載入」 |
| 載入（reduced-motion） | 頁首的線靜止並橫跨整個寬度，標誌與灰條靜止，文字照舊 |
| 錯誤 | `--danger-bg` 訊息條（含 `!`），文字＝原因＋下一步；`role=alert` |
| 成功 | `--ok-bg` 訊息條（含 `✓`）；帳號首頁在各分組的結果行（§7）；單一目的頁並附下一步連結 |
| 空 | 一行 muted 說明（見 §13.3），不留空白 |
| 停用 | opacity .5，`cursor: not-allowed` |
| 處理中（按鈕） | 送出後按鈕停用、`aria-busy="true"`，底色不變淡；.25 秒後載入圈疊在文字的位置上，文字仍在（看不見），所以**寬度不變**；同時由頁面唯一的 `role="status"` 區域報讀「處理中…」。完成或失敗後還原並把鍵盤焦點還給按鈕；處理中再按不會重送（`busy()`，`web/src/lib/dom.ts`）。強制色彩模式改為虛線邊、文字照舊。帳號首頁的開關沒有文字，改在結果行寫「處理中…」並讓滑塊脈動 |
| 寄出信件 | 註冊與忘記密碼成功後，表單換成結果：標題「請查看信箱」、寄到哪裡（遮罩後的 Email）、提示、「重寄」（60 秒後可用；Turnstile 先收起，可重寄前 5 秒才再出現並重新驗證；送的是同一個請求，伺服器另有每小時寄信上限）、「回到登入」。忘記密碼保留「如果 {email} 有註冊帳號」的寫法，不洩漏帳號是否存在 |
| 確認 | 不用瀏覽器的 `confirm()`。破壞性操作用自己的對話框（`confirmDialog()`，`web/src/lib/confirm.ts`）：標題寫出動作與對象（「移除通行密鑰「iPhone」？」），確認鈕寫動詞（移除／登出／刪除帳號），焦點預設在「取消」。刪除帳號要先輸入自己的 Email 或「刪除」二字。管理後台同一個元件 |
| 帳號安全鎖定 | 固定文字「…如需協助請聯絡客服」下方附客服信箱（登入所屬產品的，同申訴用的 `supportOf`）；不顯示任何原因或申訴連結 |
| 第二步驗證 | 帳號開啟「兩步驟驗證」時，登入卡換成第二步：標題「用通行密鑰確認」、說明、「使用通行密鑰」（使用者按了才跳出系統視窗）、「用不了通行密鑰？聯絡客服」。密碼與學校登入都一樣，已連結的 Google／Apple 不需要；學校登入轉址回來時直接顯示這一步，等候的驗證已過期或用過則回到登入表單並說明。使用者在系統視窗按取消時顯示「已取消，可再試一次。」，不是錯誤 |
| 離線／服務不可用 | 沿用 `errUnavailable`／`errInternal` 訊息條 |

## 15. 共用方式、產品樣式與換皮

**token 的唯一來源**：`web/src/styles/tokens.css`（顏色、字型、字級、間距、形狀、動態、版面常數）。兩個專案共用同一份，機制沿用原本的做法（不用 workspaces、不複製）：

- `web/src/styles/styles.css` 依序 `@import` `tokens.css`、`base.css`、`components.css`、`product.css`、`account.css`。
- `admin/src/styles/admin.css` 以相對路徑 `@import "../../../web/src/styles/{tokens,base,components}.css"`，再加後台自己的版面（導覽列、表格、抽屜、篩選、儀表板）；它只覆寫三個版面常數（`--header-h`、`--logo-h`、`--rail-w`），不覆寫任何顏色。
- 字型檔放在 `web/src/styles/fonts/`，由 `tokens.css` 以相對 URL 引用；Vite 會把它打包進**各專案自己的** `_astro/`（web：`/account/_astro/`，admin：`/account/admin/_astro/`），所以 admin 不需要知道 web 的路徑，CSP 也不必放寬。
- 元件類別（`.badge`、`.msg`、按鈕、欄位、`.tag`）在 `components.css`，頁首與頁尾也是；後台頁首只縮高度與字標。
- 防呆：改 token 名稱後，用腳本把全部 `var(--…)` 與 `tokens.css` 定義比對（本次已做，0 個未定義，舊名稱 `--accent`、`--paper-warm`、`--surface-card`、`--shadow-*`、`--font-serif` 全部不存在）。

**產品專屬樣式只在** `web/src/styles/product.css` 與 `web/src/lib/products.ts`：產品標誌（20px，產品清單 24px）與認證卡片的情境行。它不改任何 token，所以頁面不會被染色。

**為什麼之後換產品風格不必動這些頁**：(1) 沒有任何元素使用產品色或產品字型；(2) 產品只透過「一個 20px 標誌＋一行字」出現，標誌來自 `public/account/brand/{unibooks,unicou}*.svg`，換標誌只換檔案、新增產品只在 `products.ts` 加一筆；(3) 頁面的「個性」只由 `tokens.css` 決定，且由 CycleUni 品牌套件定義，與產品無關。要整體換皮：改 `tokens.css` 的值（與字型檔），其餘樣式檔不必動。

**帳號信件也是這套樣式**（`api/src/mail/render.ts`）：信件不能載入樣式表，所以把 `tokens.css` 的值抄進去，改 token 時要一起改。

- 版面：紙色底上方放 CycleUni 字標，下面一張白卡（1px 細線、4px 圓角），卡片標題是信件主旨去掉「CycleUni — ／CycleUni：」，頁尾在卡片外。
- 通知的對象（通行密鑰名稱、遮罩後的 Email、審核理由）放在 `--sunken` 灰底框；純文字版仍是一行字。
- 字標：Gmail、Outlook 不顯示 SVG，所以用 PNG（`web/public/account/brand/mail/cycleuni-wordmark-{light,dark}.png`，顯示 120×32，三倍解析度）。用 CycleUni-logo repo 的 `cycleuni-wordmark-transparent-{light,dark}.svg` 裁到 `viewBox="29 25 262 70"`，分別鋪在淺色與深色的紙色上產生；logo 改版時要重產。圖片被擋時顯示替代文字「CycleUni」。

**實作對照**：`Layout.astro`（頁首字標＋「帳號」＋語言選單、略過連結、`<main class="narrow|wide column">`、頁尾）、`Card.astro`（產品標誌＋情境行＋標題）、`admin/src/layouts/Layout.astro`（字標＋ADMIN 標籤＋導覽列）、`scripts/sync-brand.mjs`（複製並裁切字標的 `viewBox`）、`web/public/_headers` 與 `admin/public/_headers`（`font-src 'self'` 早就存在且不需要放寬；沒有 `data:` 字型）。不變：網址、元素 id、`data-t` key、API 呼叫、CSP 的 script／style 規則。`verify-dist.mjs` 與 `admin/test/dist.test.ts` 持續檢查 CSP 無 `unsafe-inline`、沒有行內 script／style。

## 16. 實測

**瀏覽器**（`uniauth` 開發伺服器，瀏覽器窗格）：1280×800 為主（淺色與深色）；375×800（帳號首頁淺色、註冊深色、管理後台學生證審核淺色與深色）；768×900 只看了管理儀表板。語言 en 為主，zh-TW 看了授權、忘記密碼、確認 Email。頁面：登入（含 UniBooks、UniCou 產品情境）、註冊、忘記密碼、確認 Email（錯誤結果）、授權與同意、帳號首頁（含學校區塊與刪除區）；管理後台：儀表板、使用者、員工角色、學生證審核與詳細抽屜，身分為平台管理員與台灣地區審核員（`student_id_reviewer` 地區 TW；只看到 TW 的 2 件與兩個導覽項（儀表板、學生證審核））。與 `unibooks-rpc`（`localhost:8788`）的首頁並排比對：綠色＋暖紙＋襯線＋陰影 vs 墨藍＋冷灰＋無襯線＋無陰影，不再相似。

**量測**：頁首字標 1280 寬為 32px 高（約 126px 寬）、管理後台 28px 高（105px 寬）；`document.fonts` 確認 Plus Jakarta Sans 已載入。

**未驗證**：(1) 標籤、版面在實體手機與 Safari 的表現（只用 Chrome 模擬 375px）；(2) CJK 與 Plus Jakarta Sans 混排的字重落差只看了截圖，沒有做字型對照；(3) 管理後台每一頁都以假的 API 回應在無頭 Chrome 看過（1280 與 375px、淺色與深色）並驗過篩選、對話框、重複按下、失敗重試與鍵盤焦點，但沒有接真的 API、真的通行密鑰，也沒有用真的螢幕閱讀器；(4) 管理後台的英文與 zh-HK 只看了部分頁面；(5) 對比數字是以公式計算，沒有用第三方工具覆核。

## 17. 待決事項（請使用者決定）

1. **主按鈕顏色**：這版是墨藍底米白字。替代是番茄紅按鈕，但白字／米白字在番茄紅上只有 3.7:1／3.3:1，不符合 AA，除非把紅加深（就不是品牌紅）。建議維持墨藍。
2. **CJK 字型**：中文走系統字型，與 Plus Jakarta Sans 的拉丁字母字重不完全一致。若要統一，要託管 Noto Sans TC（OFL；單檔數 MB，需切子集）。
3. **管理後台的 ADMIN 標籤文字**：與 UniCou 一樣是不翻譯的字面 `ADMIN`。若要三語（管理後台），需新增字典 key，並注意標籤只有 11px。
4. **客服／說明連結與信箱**：信箱已決定（2026-12-12，按產品區分；`MAIL_SUPPORT=support@cycleuni.com`，見 [12](12-launch-runbook.md) §7）。頁尾是否放「說明」連結仍待決。
5. **zh-HK 條款頁**：About 站沒有 zh-HK 版本，閱讀視窗 zh-HK 讀者看到繁中（台灣）頁。是否要補？
6. **主題切換**：只跟隨系統。要補手動切換嗎？（一個元素＋一個本機儲存值，需 CSP 與 boot.js 配合。）
7. **登入卡片是否再放大字標**：頁首已是 32px；若要卡片上方再放一個更大的字標或圖示，只是加一個 `<picture>`，但會與頁首重複，所以沒做。

## 18. 管理後台：頁面、API 與行為

> 使用者決定：管理後台是**獨立的 Astro 專案**，掛在 `/account/admin`，做**跨產品**的管理；視覺是安靜、緊湊、中性的工具風格（§8），**所有視覺值只在 token 檔**。

### 18.0 導覽與進頁流程

- 導覽由 `GET /admin/me` 的 `permissions` 與其**範圍**決定（`admin/src/lib/menu.ts`）：沒有權限的項目與整組都**從 DOM 移除**（不是停用）。平台頁要全域授權（學生證審核與學校驗證也接受地區授權）；只對某校持有的權限不會打開平台頁。`student_id.review` 持有者在「學生證審核」旁顯示待審數。
- **學校群組**：持學校授權者多一組「校園登入、管理員、學生證審核、學校驗證、稽核紀錄」，各依該校的權限出現。一所學校顯示校名，多所是側欄上的選單；選擇放在網址 `?school=`，換頁保留，不是自己的學校則退回第一所。兩種授權都有的人兩組都看得到。只有學校授權的人，首頁是第一個學校頁。審核、驗證、稽核頁在學校檢視沒有地區與學校篩選，直接帶 `school`。
- 有 `unicou.*` 權限的人，側欄底部有 UniCou 後台的連結（網址取自建置時內嵌的公開設定 `about.unicou`）。≤ 800px 側欄收成「選單」按鈕。
- `/admin/me` 回來之前，頁面外框（標題、篩選、骨架）已經畫出但是 `inert`，不能操作；拒絕時整個換成說明。上次的導覽項目記在 `sessionStorage`（`ua-admin-nav`），只用來讓骨架的列數相同，**不決定任何權限**，登出或被拒時清除。
- 每頁開頭 `enter(頁面 id)`（`admin/src/lib/shell.ts`）：`/admin/me` → 401 導到登入頁（`return` 回來）；403 `auth.errSecondFactorRequired` → 「需要通行密鑰登入」；其他 403 → 「這個帳號沒有管理權限」；有員工角色但缺這頁的權限 → 「你的角色看不到這個頁面」；其他錯誤 → 錯誤文字＋重試。伺服器仍每個路由再檢查一次。
- 區域範圍：學生證審核與學校驗證的地區篩選，全域範圍給文字欄，地區範圍只給自己的地區（下拉）並在列表下方顯示範圍提示；選範圍外的地區伺服器回 403 `admin.errRegionForbidden`，範圍外的單筆回 404。

### 18.1 頁面與用到的 API

| 頁 | 權限 | API |
| --- | --- | --- |
| 儀表板 | 平台或地區授權 | `GET /admin/me`（含待核准的登入設定數 `draftsWaiting`）、`GET /admin/student-id-requests?limit=1`（待審數）、`GET /admin/audit?limit=8` |
| 使用者 | `users.read`；鎖定需 `users.lock` | `GET /admin/users?q=&state=&cursor=`（平台管理員一進頁就列出全部，可依狀態篩選、「載入更多」；其他角色要先搜尋，至少 2 字）、`GET /admin/users/{id}`、`POST …/lock｜unlock` |
| 員工角色 | `staff.read`；授予／撤銷需 `staff.manage` | `GET /admin/staff?role=&user=`、`GET /admin/staff/roles`、`POST /admin/staff`、`DELETE /admin/staff/{id}` |
| 學校主檔 | `schools.read`；編輯／新增／匯入需 `schools.write`；校園登入與管理員各是一頁，從學校資料連過去 | 一次看一個地區（記在瀏覽器），名稱欄位依地區的語言；匯入預先填好該地區的 GitHub 清單網址。`GET /admin/regions`、`GET /admin/schools`、`GET /admin/schools/source?url=`、`POST /admin/schools`／`PUT /admin/schools/{id}`（單筆新增／編輯，直接儲存）、`POST /admin/schools/import`（批次，預覽→套用）。全域授權的清單另標示「沒有負責人」與「登入設定待核准」，狀態篩選可只看待核准者 |
| 校園登入（`school-sign-in?school=`）| `schools.sso`（學校或全域） | `GET／PUT／DELETE /admin/schools/{id}/sso`、`…/sso/discover`、`…/sso/test`、`…/sso/draft`、`…/sso/draft/approve` |
| 管理員（`school-staff?school=`）| `school_staff.read`；操作需 `.manage` | `GET／POST /admin/schools/{id}/staff`、`PATCH／DELETE …/staff/{grantId}`、`DELETE …/invitations/{id}`、`POST …/resend` |
| 學生證審核 | `student_id.review`（依地區） | `GET /admin/student-id-requests`、`…/{id}`、`…/{id}/image`（blob）、`POST …/approve｜reject` |
| 學校驗證 | `school_verification.read`；撤銷需 `.revoke`（依地區） | `GET /admin/school-verifications`、`POST …/{id}/revoke` |
| 產品登記 | `clients.read` | `GET /admin/clients`。唯讀：值都是部署設定（[04](04-deployment.md) §5.1），以純文字顯示，沒有欄位與儲存按鈕 |
| 條款版本 | `terms.read`；發布需 `terms.publish` | `GET /admin/terms`、`POST /admin/terms/{document}`（行為與舊頁相同） |
| 平台設定 | `settings.read`；改需 `settings.write` | `GET /admin/settings`、`PUT /admin/settings/{key}` |
| 稽核紀錄 | `audit.read` | `GET /admin/audit?action=&actor=&target=&before=` |

**API 沒有、UI 也沒有做的**：建立或刪除 client；單一學校的 PATCH（用 import 的單筆項目代替）；員工角色頁還沒改用 `GET /admin/regions`（它的地區選單由 `GET /admin/schools` 推出地區，沒有 `schools.read` 時改成手動輸入代碼）；稽核的日期範圍（只有 `before` 游標，同一毫秒的事件翻頁時可能被略過）。

**要另外讀取的詳情抽屜**（`admin/src/lib/detail.ts` 的 `detailDrawer`，使用者與學生證審核用）：點一列就立刻開啟，先畫這一列已知的資料，其餘是骨架；同一列再點不會重送請求；換一列時只畫最後一列的回應；讀取中關閉後，晚到的回應不會再打開它；讀取失敗的訊息與「重試」在抽屜裡。鎖定、停權等動作之後用 `reload()` 重讀，讀到之前保留原畫面。學生證照片另外讀取，有自己的重試；每讀一次伺服器就寫一筆稽核，所以重畫抽屜或切換語言不會重讀。

**動作之後的列表**：鎖定、解鎖、處分、核准、撤銷之後，那一列立刻跟著變；不再符合目前篩選的列離開列表，總數與導覽的待審數一起改，不必重新整理。

**待複審的停權**是使用者頁的另一個檢視（同一個表格位置，從頁標題右側切換），不是搜尋結果的一種。

**校園登入頁**：供應商（Google Workspace、Microsoft Entra ID、其他 OpenID Connect、自訂 OAuth 2.0）只在瀏覽器填欄位，資料在 `admin/src/lib/sso-presets.ts`，一列一個供應商。OpenID Connect 用 issuer 讀端點，端點收在展開區；自訂則全部展開。重新導向網址可複製；密鑰只寫不讀；網域從學校自己的網域勾選。尚未核准過的學校，不提供啟用與按鈕文字。有待核准的草稿時，表單顯示草稿的值，上方只列出不同的欄位（目前／變更為），可捨棄；平台管理員可核准（送出看到的版本，409 重新載入並說明），直接儲存前會先確認。測試登入在同一分頁前往供應商，回來後讀一次結果、把 `test` 移出網址，結果只以文字節點呈現。

**管理員頁**：兩張表（管理員、尚未接受的邀請）。三種職務只在選擇時（邀請、變更職務的對話框）各用一行說明。移除前確認，動到自己時問句會講明；最後一位負責人等錯誤顯示在按下的那一列。邀請的 `expired` 顯示「已失效」，重寄即可。

**受邀者**（`/account/school-invite`，web）：`id`、`token` 讀到就移出網址，只存在這個分頁的 `sessionStorage`（儲存被擋時才放進同源的 `return`）。顯示學校、職務、遮蔽的 Email、期限與「接受」。未登入 → 登入或建立帳號；其他帳號 → 登出後改登入；需要通行密鑰 → 新增（另開分頁）後重新登入；登入太久 → 重新登入。接受後依職務連到學校管理頁與／或 UniCou 後台。帳號首頁有職務的人多一節「學校職務」（`GET /me/school-roles`），可放棄。登入頁遇 `sso_error=auth.errEmailUnverified` 改顯示「確認信已寄到學校提供的 Email」。

### 18.2 共用程式（CSS 見 §15）

不用 npm workspaces，也不複製檔案：`admin/` 以**相對路徑與別名 import web 的檔案**，所以只有一份：

- CSS：見 §15。
- i18n：`@web/i18n`（`pickLang`、`translate`、`errorTextFor`、`DICTS`）與 `@web/i18n/runtime`（單一語言、無閃爍、`data-t`）原封使用；管理後台的字串在 `admin/src/i18n/{zh-TW,zh-HK,en}.ts`，`extendDictionaries()` 併入。從搬走的三頁而來的 key 已從 web 字典移到這裡，web 沒有一份副本。`admin/src/i18n/runtime.ts` 先載入自己的字典再載入 web 的 runtime（ES 模組依序執行，runtime 一載入就翻譯頁面），所以管理後台的程式一律從它 import。
- API client、DOM 小工具：`@web/lib/api`、`@web/lib/dom`。**不**引入 web 的頁面與頁面腳本。
- 風險與取捨：改 web 的 `components.css` 或 runtime 會影響 admin，因此 `npm run check` 兩邊都建置、測試。`astro dev` 單獨跑 admin 需要 `server.fs.allow: ['..']`（已設）並把 `/account/api` 代理到 8787；日常看畫面用根目錄 `npm run build` ＋ `wrangler dev`。
- 標誌：`/account/admin/brand/cycleuni/*.svg`（`sync:brand` 複製並裁切 `viewBox`）；`boot.js` 與標頭外的資源直接用 web 的 `/account/boot.js`。

- 列表（`admin/src/lib/list.ts` 是純邏輯，有單元測試；`listpage.ts` 接上畫面）：後送出的查詢才算數，較早查詢的晚到回應丟掉；相同查詢進行中不重送；「載入更多」用畫面上這份列表的條件，不用還沒套用的欄位；失敗時保留已有的列，第一次就失敗則顯示原因＋「重試」。列以 `syncList`（web）原地更新，焦點不掉。
- 動作：`act()`（`admin/src/lib/dom.ts`）包住 web 的 `busy()`，只有按下的按鈕顯示處理中，再按不重送，同組的其他按鈕暫停使用。結果行是 `flash.ts` 的 `say()`。需要原因的動作用 `reasonDialog()`。
- 報讀：`busy()` 報讀「處理中…」的區域在 `<body>` 下，開著 modal 對話框時是 inert；`act()` 因此在最上層的對話框裡另放一個 `role="status"` 區域（`flash.ts` 的 `working()`）。
- 不跳動：依權限才出現的頁標題按鈕，在 `/admin/me` 回來前就佔著位置（看不見）；地區範圍提示放在列表下方，並以 `aria-describedby` 連到地區選單。

### 18.3 文案

字串在 `admin/src/i18n/{zh-TW,zh-HK,en}.ts`，三個檔案的 key 必須相同；語氣規則同 §13.2。
