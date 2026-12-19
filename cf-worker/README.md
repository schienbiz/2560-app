# cf-worker — 2560 固定前端（Cloudflare Worker）

2560 的**固定 webhook 入口**。所有對外連結（LINE webhook / LIFF / Telegram / GitHub Actions `APP_URL`）都指向這個 Worker，由它透明反向代理到目前 active 的 Render 後端。切換後端只改 Worker 的 `BACKEND` 變數，webhook 永遠不用動。

- **線上網址**：`https://two560-app.atungc2020.workers.dev`
- **現役後端**：`two560-app-2.onrender.com`（atungc2020 Render，免費）
- **交替後端**：`two560-app.onrender.com`（schienbiz，7/1 後當休眠交替後端）
- **CF 帳號**：見本機密碼管理器（公開 repo 不放個人 email）

## 為什麼這樣設計
- 兩個 Render 帳號的服務當**可互換後端**，前端固定在 CF edge（無單點、免網域）。
- 透明代理保留 raw body（LINE `x-line-signature` HMAC 仍驗得過）、WebSocket 直通。
- 上游 Host 由目標 URL 決定（CF 不允許偽造 Host）→ Render 正確路由。

## `/__up` edge-only 健康檢查（重要）
監控**只能打 `/__up`**：它直接從 Worker 邊緣回 200、**不 fetch 後端** → 高頻 ping 也**不會喚醒(keepalive)睡著的 Render 後端**，避免「監控變 keepalive 燒爆免費池」。後端是否被停權由 AI-PM 的 Render API 狀態監控覆蓋。**絕不要拿會穿透後端的 `/health` 去做排程監控。**

## 部署
```bash
cd cf-worker
CLOUDFLARE_API_TOKEN=<Worker 所在帳號的 token> npx wrangler deploy
```
- **不要 `npx wrangler login`**：那會改掉本機全域 wrangler 登入（其他專案共用）。用該帳號的 API token（範本 *Edit Cloudflare Workers*）放環境變數即可。
- **不能再用 dashboard「Edit code」貼檔**：2026-12-12 起 Worker 是兩個模組（`worker.js` import `cron.js`），貼單檔會缺 `cron.js`。只用 `wrangler deploy`。
- `wrangler deploy` 會用 `wrangler.toml` 的 `[vars]` **覆蓋** dashboard 上改過的變數；toml 才是準。
- 部署前先 `npx wrangler deploy --dry-run` 看 bindings；改了 `worker.js` 結構要先跑 `npx wrangler dev --test-scheduled` 確認 workerd 起得來（見下「主模組只能 export 函式」）。

## Cron Trigger（取代 GitHub Actions 排程，2026-12-12）
**為什麼**：GitHub 排程 12-05..12-12 延遲 5–17.5 小時（美股開盤前提醒收盤後才到），且 public repo 60 天無活動 GitHub 會自動停用排程。改由一個 `*/30 * * * *` trigger 觸發，`cron.js` 依 **排定時間**（非實際觸發時間）的 UTC 時:分＋星期查 `CRON_SLOTS` 派工；呼叫走 Worker 自己的 fetch（沿用主→備援）。

| UTC | 星期 | 工作 | 端點 |
|---|---|---|---|
| 00:00 | 每天 | 早報 | `/internal/morning-summary` |
| 00:30 | 每天 | 提醒 台股+加密 | `/internal/remind?market=tw,crypto` |
| 01:00 | 每天 | 掃描 加密 | `/internal/scan?market=crypto` |
| 06:00 | 一–五 | 掃描 台股 | `/internal/scan?market=tw` |
| 10:00 | 每天 | 成效回填 | `/internal/outcome` |
| 12:30 | 一–五 | 提醒 美股 | `/internal/remind?market=us` |
| 22:00 | 一–五 | 掃描 美股 | `/internal/scan?market=us` |

`tests/cf-worker-cron.test.ts` 會比對這張表與 `.github/workflows/*.yml`，不一致就紅。`backup`（需 pg_dump）與 `health-check`（獨立觀察者）留在 GitHub。

**`CRON_MODE`**：只有剛好 `"live"` 才打後端；其他值或沒設＝`shadow`，每次觸發只記一行 log（`scheduledTime`、`lagMs`、`jobs`），不碰後端。打錯字只會往安全方向錯。

**與 workflow 一致**：先 `/health` 喚醒（4 次 × 30 秒、間隔 20 秒，失敗也照打）、相同逾時、失敗＝連不上／非 2xx／非 JSON／`ok !== true` → 發到同一個 Telegram（`HEALTH_CHECK_*`）。**刻意不同**：掃描只重試 1 次（GitHub 2 次），最壞情況 ≈ 11.5 分 < cron 15 分上限（測試會擋）。只有掃描會重試（有 claims 去重）；早報/提醒/回填一律不重送。

**主模組只能 export 函式**：workerd 把 `worker.js` 的每個具名 export 當 entrypoint，export 常數會讓整個 Worker 起不來（12-12 `wrangler dev` 實測）。常數放 `cron.js`；測試會檢查。

### 上線步驟
**Phase 0 — shadow（PR #31，2026-12-13 部署）— ✅ 完成**
- 12-13 04:30Z → 12-14 22:00Z 實測：每個 `:00`/`:30` 都觸發、**同一個 `scheduledTime` 0 次重複**、0 錯誤；平日槽（06:00 / 12:30 / 22:00）各觸發 1 次、派對工作。同期 GitHub 排程延遲 8.3–17.5 小時。
- **延遲要用「實際時間 − 名目 :00/:30」算（固定約 32 秒）**：CF 把 `scheduledTime` 設在該分鐘內的某一秒（例如 `:00:31`），`lagMs` 只量到那一秒之後（約 1 秒），會低估。
- 查 Workers Logs 時 `$workers.eventType` 的值是 **`scheduled`**（不是 `cron`；用 `cron` 過濾會得到 0 筆）。
- timeout 實測（12-14，`wrangler dev` + 本機慢伺服器）：`AbortSignal.timeout` 有效：240 秒中斷、隔 20 秒重試、第二次也逾時 → `no response (TimeoutError)`、`attempts: 2`。

**Phase 1 — live（本 PR）** — 合併／部署前都要再確認一次這份清單。
1. **秘密值（值不經過聊天、不印出）**：`HEALTH_CHECK_*` 在本機 `~/.2560-alert-secrets`（@two560_bot → 擁有者私訊，2026-12-14 設定，GitHub secrets 同值）；`INTERNAL_SECRET` 在 repo 根目錄 `.env`。
   - 先驗證 `INTERNAL_SECRET` 跟線上一致：`POST $APP_URL/internal/scan?market=__none__`，回 200 `ok:true`＝一致、回 403＝不一致。這個呼叫沒有副作用：沒有 alert 符合不存在的市場，會在抓資料、寫入、推播之前就 return。
   - `grep '^INTERNAL_SECRET=' ../.env | cut -d= -f2- | tr -d '\r\n' | npx wrangler secret put INTERNAL_SECRET`；兩個 `HEALTH_CHECK_*` 從 `~/.2560-alert-secrets` 用同樣方式灌入（`tr` 去掉結尾換行：wrangler 會不會自己去掉沒有驗證過）。每次 `secret put` 都會用目前的程式碼（shadow）建一個新版本並部署，沒有風險。
2. **合併本 PR 的時段：13:00–21:30Z**（台北 21:00–05:30），讓合併到上線之間沒有任何時段。
3. **等遲到的 run 跑完**：`gh run list --event schedule --status queued` 和 `--status in_progress` 都要是空的。合併**之後**才建立的 run 會用新的 workflow 檔而被跳過（看它的 head SHA＝合併 commit、job 狀態是 skipped）。
4. **部署**（先 `git pull --ff-only` 到含本 PR 的 main）：輸出必須同時看到 `env.CRON_MODE ("live")` 和 `schedule: */30 * * * *`。**避開任何時段前後 15 分鐘**：`wrangler dev` 重新載入時會把還在跑的 scheduled 事件再跑一次（12-14 實測）；正式環境部署時會怎樣沒有驗證過，避開就不用賭。
5. **補跑（一定要做）**：GitHub 延遲 8–17.5 小時，所以合併前一段時間內、run 還沒被建立的時段，之後建立時會被跳過，而 Cloudflare 只負責上線**之後**的時段 → 那些工作兩邊都沒跑。7 個 workflow 逐一比對「最後一次真的有執行的 run」與之後的名目時段，缺的用 `gh workflow run <檔名>` 補：掃描可以放心補（claims 去重）、提醒會查 `sent:false`、回填本來就會自己補回（可省略）、**早報只有在那天沒發出時才補**。
6. 看第一個 live 時段：Workers Logs 有 `{"cron":"result",…,"ok":true}`，且沒有收到 🔴 告警。
7. ✅（2026-12-16）刪掉 7 個 workflow 的 `schedule:` 行；每個 workflow 改用註解寫明自己對應的 `cron.js` 時段，drift 測試比對這行註解。跳過判斷保留，萬一有人把 `schedule:` 加回去也不會兩邊同時跑。
- **回滾順序**：先把 `CRON_MODE` 改回 `"shadow"` 並部署，**再**撤掉 workflow 裡的跳過判斷；順序反過來，就會有一段時間兩邊同時在跑（早報發兩份）。
- ❗ 新舊不可同時 live：早報沒有去重，會發兩份。`tests/cf-worker-cron.test.ts` 會擋住「toml 是 live，但還有 workflow 會在排程時執行」。

**Phase 2（之後）**：`/__cron` edge-only 回各工作最後成功時間，過期回 500，接外部監控。

## 切換後端
改 `wrangler.toml` 的 `BACKEND` 後 `npx wrangler deploy`；或 dashboard → Settings → Variables 改 `BACKEND`（秒級、自動重佈）。

## ⚠️ 這個 repo 刻意保持 public（不要轉 private）
此 repo `schienbiz/2560-app` **刻意 public**，是這套交替互補架構的前提，**不要轉 private**：
- 現役後端在 **atungc2020** Render 帳號，跨帳號接 schienbiz 的 **private** repo 是 GitHub App 死結（App 綁單一帳號安裝）。
- `.github/workflows/deploy-sync.yml` 靠 re-clone 公開 repo 觸發兩後端同步；轉 private 會**無聲失敗**，atungc2020 停止自動更新。
- 已確認：tracked 檔無寫死 secret、`.env` 未被 git 追蹤、git 歷史無 `.env`。所有機密走 Render env / GitHub Actions secrets。

若哪天非 private 不可，須同時：(a) atungc2020 改用 deploy-hook-only（不靠 clone）；(b) 解決跨帳號 GitHub 授權。在那之前，**把「轉 private」當成不存在的選項**。

### 429 交給 GitHub 補跑（2026-12-19）

- cron 改在每小時 :07、:37 觸發（時段照分鐘對應，不變）。
- 工作被 Render 前端回 429 擋下時，Worker 用 `GH_DISPATCH_TOKEN` 觸發同名 workflow（`via=primary`，GitHub runner 直連 Render，不經 Worker 共用 IP），並發 🟡 通知；補跑本身失敗會由 workflow 發 🔴。
- `GH_DISPATCH_TOKEN`：GitHub fine-grained token，只給 schienbiz/2560-app 的 Actions: Read and write。用 `wrangler secret put GH_DISPATCH_TOKEN --name two560-app`（stdin 灌入，不經聊天）。沒有它時 🔴 告警會寫明原因。
