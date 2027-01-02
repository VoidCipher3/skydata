# skydata

《Sky: Children of the Light（光·遇）》每日任務與商店資訊追蹤站，支援繁中／簡中／English。非官方專案，內容如與遊戲有落差，請以遊戲公告為準。

網址：https://voidcipher3.github.io/skydata

## 頁面

| 頁面 | 內容 |
|---|---|
| `index.html` | 首頁 |
| `quest.html` | 今日／明日任務、蠟燭位置、歷史查詢、任務查詢與頻率 |
| `iap.html` | 禮包價格、內容物、上架狀態 |
| `shop.html` | 遊戲內商店價格、限購、重置時間 |
| `pickups.html` | 各地圖的燭光發放點、每日上限、進行狀態、版本變動 |
| `history.html` | 禮包與商店的資料變動，可對照任意兩個時間點 |

## 更新流程

Cloudflare Worker 定時觸發 GitHub Actions（`.github/workflows/daily_quest.yml`），依序執行：

1. `fetch_raw.py`：登入遊戲 API，原始回應存到 `raw/`
2. 下載圖片站的 `manifest.json`
3. `fetch_strings.py`、`build_i18n.py`：下載最新語言包，更新 `i18n/`
4. `build_quest.py`：產生 `data.json` 與 `archive/`，並呼叫 `build_quest_stats.py` 更新 `data/quest_stats.json`
5. `build_shop.py`：產生 `data/iap.json`、`shop.json`、`events.json`
6. 檢查輸出的 JSON 與資料時間
7. `build_diff.py`：和上次比對，累積到 `data/history/`
8. 部署 Worker，commit 並 push

第 3、7 步失敗不會中斷流程：前者沿用既有翻譯，後者下次執行時補上。但 workflow 仍會顯示成功，要點進去才看得到。

### 排程

每天在遊戲刷新前 30 分與刷新當下各跑一次，也可以在任務頁用密碼手動刷新。

| | 台灣時間 |
|---|---|
| 夏令 | 14:30、15:00 |
| 冬令 | 15:30、16:00 |

`worker/wrangler.toml` 的 `crons` 只認 UTC，所以兩季的時間都排，再由 `worker/src/index.js` 的 `CRON_RUN_AT` 依洛杉磯時間放行。**改排程時兩邊要一起改。**

## 專案架構

```text
.github/workflows/
├── daily_quest.yml      檔名要和 wrangler.toml 的 GH_WORKFLOW_FILE 一致
└── level_pickups.yml    燭光發放設定，遊戲改版才抓

scripts/
├── fetch_raw.py         抓遊戲 API
├── fetch_strings.py     從 skydownload 下載語言包
├── build_quest.py       每日任務與歷史
├── build_quest_stats.py 任務出現日期與間隔統計
├── build_shop.py        禮包、商店、活動
├── build_diff.py        變動紀錄
├── build_i18n.py        多語系資料
├── fetch_level_pickups.py   抓各地圖的燭光發放設定
├── build_level_pickups.py   整理並和上一版比對
├── build_event_seen.py      發放活動最近一次出現在排程的日期
└── shop_common.py       共用模組

assets/
├── shop.js              禮包、商店、對照頁共用
├── history.js           對照頁
├── pickups.js           地圖燭光頁
├── quest-stats.js       任務查詢與頻率
└── shop.css

data.json                每日任務
archive/                 每月任務歷史
data/
├── iap.json
├── shop.json
├── events.json          活動時間、重置時間、幣別
├── quest_stats.json     任務統計，由 archive/ 重建
├── event_seen.json      發放活動最近出現日期，由 skyevent 封存重建
├── level_pickups/
│   ├── current.json     燭光發放設定，也是下次比對的基準
│   └── changes.json     各版本變動，無法重建
└── history/
    ├── changes.json     變動紀錄，無法重建
    └── baseline.json    下次比對的基準

i18n/
├── ui.*.json            介面文字，手動維護
├── quests.*.json        任務文字，自動產生
├── shops.json           商店與 NPC 的名稱、順序，手動維護
├── pickups.json         地圖與額度池的名稱，手動維護
└── items.*.json         commerce 自動產生，items 手動翻譯

config/
├── tier_price.json      禮包 tier 對應的各幣別價格
└── quest_ids_backfill.json  2026-12-30 以前的任務 key，不要重新產生
worker/                  定時觸發、手動刷新、網站伺服
```

## 重要設計

### 圖片

圖片是否存在直接查圖片站的 `manifest.json`，不逐張探測。`manifest.aliases` 用來對上不同資料來源的圖片名稱，缺了它，商店圖片覆蓋率會大幅下降。

染料圖是白色線稿，前端用 SVG `feColorMatrix` 上色，色碼在 `assets/shop.js` 的 `DYE_COLORS`，和 skytrust 相同。

季票與季蠟包的圖示是範本變數，build 會依活動排程的 `season_NN` 換成當季的圖，換季不用手動改。

### 上架狀態

Build 不寫死狀態，只保存 `eventName`，由前端依 `events.json` 和目前時間即時判斷：常駐、上架中、即將上架、目前不可購買。活動開始後不必等下一次 build。

上游不提供已結束的活動，所以「已結束」和「還沒排檔期」無法分辨，一律顯示「目前不可購買」。

### 密集版

`shop.html` 與 `iap.html` 可切換「密集／詳細」，預設密集：一間店一塊，格子順序照 API 原始順序，和遊戲內一致。

- 顯示上架中、常駐，以及已排定時間的（變淡並標開賣日期）；沒有檔期的不顯示
- 商店頁依 `shopName` 分塊，`NoShop` 的商品（多為家具加購）集中放在最後
- 酬賓商店的商品（`tier` 0 且限 `xsolla`）遊戲 API 沒有點數，前端直接讀 skyiap 的 `data/loyalty.json`；讀不到只標「酬賓兌換」
- 限 `funtap` 平台的禮包，密集版不顯示
- 禮包頁依 `npcName`（上游的 `npc_names`）分塊；沒有 NPC 的放最後，並依平台分開
- 商店、NPC 的名稱與順序在 `i18n/shops.json`，只手動維護，CI 不會改寫；名稱留空就顯示代碼
- `itemType` 為 `inventory_unlock` 的是一次性解鎖，玩家買過就會從遊戲商店消失，網站不知道玩家買過什麼，所以一律顯示

### 資料對照

從 2026-12-30 開始累積，不含更早的資料。

- 記的是 API 資料的變動，**不等於上下架**：上游會提前放進還沒開賣的商品
- 商店商品搬到另一間商店時 `id` 會變，所以 `id` 對不上的，再用內部名稱一對一配對
- 圖片網址與換算金額不參與比對
- 單次移除超過 30% 視為上游回傳不完整，不寫入；確認無誤用 `python scripts/build_diff.py --force`
- `changes.json` 刪掉就沒了；要還原時，和 `baseline.json` 一起從 git 還原

### 地圖燭光

`pickups.html` 在瀏覽器端合併兩份資料：

| 資料 | 來源 | 更新 |
|---|---|---|
| 發放設定 | 遊戲 API `get_level_pickups` | 遊戲改版時抓一次 |
| 活動時間 | skyevent 的 `schedule.json` | 每 30 分鐘；讀不到就退回 `data/events.json` |

- 發放設定要每張地圖各打一次（約 117 次），所以只在 skydownload 的版本號改變後才抓，中斷時只補缺的
- `level_pickups.yml` 每天 16:40（台灣）檢查版本。版本沒變就不登入，只更新 `event_seen.json`
- 版本號看 skydownload 的 `md/index.json`，不看 `history.json`：後者在解包前就更新，會拿到舊的地圖清單
- 每張地圖都有的發放點只存一份，是否共通由程式判斷
- 同名 `pool_name` 共用額度、`pool_amount` 是每日上限：2027-01-02 用實際帳號測過部分地圖，相符（未逐池測完）；同名但額度不一致時 build 會停下
- `collected` 等個人欄位在存檔前就拿掉
- `changes.json` 刪掉就沒了；要還原時，和 `current.json` 一起從 git 還原
- 手動執行選 `probe`，會查一個不存在的地圖，確認「全部地圖都有」的發放點是不是伺服器預設附加的

### 任務統計

- 認 `quest_id` 不認文字：官方會改譯文，key 不會變。`archive/` 從 2026-12-31 起直接存 `ids`
- 更早的紀錄只有文字，反推出的 key 固定在 `config/quest_ids_backfill.json`；分不出是哪個 key 時寫成 `a|b`
- 三語文字都相同的 key 合併成同一種任務
- 頻率以有紀錄的天數為分母，跨過缺漏日期的間隔不列入
- 只陳述紀錄，不預測下次出現時間

### 翻譯

- `quests` 與 `commerce` 來自遊戲語言包，自動更新
- 商店商品名（`items`）：魔法、祝福類從語言包自動填；裝扮、道具類語言包沒有，要手動填，空白時前端顯示資產代碼
- 三區都只增不刪，商品下架後名稱仍會保留

### 時間

- 內部統一使用 epoch 秒，只在顯示時轉成當地時間
- 遊戲換日使用 `America/Los_Angeles`
- 每日、每週重置會自動外推；每月、每年重置不外推，過期顯示「待更新」
- 倒數旁邊同時顯示絕對時間

### 資料新鮮度

| 年齡 | 行為 |
|---|---|
| `< 26h` | 正常 |
| `26–50h` | 黃色警告 |
| `> 50h` | 紅色警告，停用倒數 |

`meta.fetchedAt` 使用上游 `server_time`，避免 runner 時鐘影響判斷。

## 本機開發

只看頁面，在 repo 根目錄執行後開 http://localhost:8000 ：

```bash
python -m http.server
```

要重新抓資料，先 `pip install requests tzdata`，並在 `.env` 放憑證（格式見 `scripts/fetch_raw.py` 開頭）。

提交前注意：

- CI 會自己 commit，push 前先 `git pull --rebase --autostash`
- `data.json`、`archive/`、`data/` 由 CI 產生，本機重建過就用 `git restore data.json archive data` 還原，不要 commit
- 改 Worker 要先 push：CI 每次都用 repo 的版本重新部署，只在本機部署的修改會被蓋掉

### Secrets

| 位置 | 名稱 |
|---|---|
| GitHub Actions | `B`、`LOGIN_BODY`、`LOGIN_HEADERS`（選用）、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` |
| Cloudflare Worker | `REFRESH_PASSWORD`、`GH_TOKEN` |

## 目前待處理

1. 裝扮、道具類的商店商品名翻譯
2. 商店資料抓取失敗時，不要連累每日任務
3. 超過一天沒更新時主動通知
4. 決定 GitHub Pages／Cloudflare 的正式資料入口

## 授權

見 [LICENSE](LICENSE)。
