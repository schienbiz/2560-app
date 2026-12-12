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
**Phase 0 — shadow（本 PR）**
1. 部署（見上「部署」）。trigger 建立／修改最多 15 分鐘才生效。
2. 跑 2–3 天後看 dashboard → two560-app → Logs（Workers Logs），篩 `"cron":"shadow"`：
   - `lagMs` 分布（觸發準時度官方文件沒寫，這就是要量的）；
   - **同一個 `scheduledTime` 出現兩次＝重複觸發**（早報沒有去重，live 前必須確認沒有）。

**Phase 1 — live（另開 PR，shadow 數據 OK 才做）**
1. `npx wrangler secret put INTERNAL_SECRET`、`HEALTH_CHECK_BOT_TOKEN`、`HEALTH_CHECK_CHAT_ID`（值同 GitHub secrets）。
2. PR：7 個 workflow 由 `schedule` 觸發時直接 `exit 0`（保留 `workflow_dispatch` 手動補跑）→ 合併。
3. 確認沒有合併前就排進來的遲到 run：`gh run list --event schedule --status queued` 與 `--status in_progress` 都空（遲到的 run 用的是建立當時的 workflow 檔）。
4. `CRON_MODE = "live"` → deploy。
5. 隔天再刪 `schedule:` 行，同時把 drift 測試改成對固定清單。
❗ 新舊不可同時 live：早報沒有去重，會發兩份。

**Phase 2（之後）**：`/__cron` edge-only 回各工作最後成功時間，過期回 500，接外部監控。

## 切換後端
改 `wrangler.toml` 的 `BACKEND` 後 `npx wrangler deploy`；或 dashboard → Settings → Variables 改 `BACKEND`（秒級、自動重佈）。

## ⚠️ 這個 repo 刻意保持 public（不要轉 private）
此 repo `schienbiz/2560-app` **刻意 public**，是這套交替互補架構的前提，**不要轉 private**：
- 現役後端在 **atungc2020** Render 帳號，跨帳號接 schienbiz 的 **private** repo 是 GitHub App 死結（App 綁單一帳號安裝）。
- `.github/workflows/deploy-sync.yml` 靠 re-clone 公開 repo 觸發兩後端同步；轉 private 會**無聲失敗**，atungc2020 停止自動更新。
- 已確認：tracked 檔無寫死 secret、`.env` 未被 git 追蹤、git 歷史無 `.env`。所有機密走 Render env / GitHub Actions secrets。

若哪天非 private 不可，須同時：(a) atungc2020 改用 deploy-hook-only（不靠 clone）；(b) 解決跨帳號 GitHub 授權。在那之前，**把「轉 private」當成不存在的選項**。
