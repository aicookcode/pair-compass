# Pair Compass：Cloudflare Workers 部署与运维说明

项目使用 Cloudflare Worker、Static Assets 和 D1：Worker 请求真实行情并计算指标，Static Assets 提供页面，D1 保存邮箱订阅、模型状态、每日行情快照和前向观察记录。Python 只用于本地 Flask、测试和参数校准；线上 Worker 不需要 Python。

本项目推荐通过 **GitHub 自动部署到 Cloudflare Workers**，无需在本机登录 Wrangler 或运行本地发布脚本。

---

## 1. 通过 GitHub 自动部署（推荐）

完整图文与命令步骤见 [docs/GITHUB_UPLOAD.md](docs/GITHUB_UPLOAD.md)。核心要点如下：

- **Cloudflare Workers 原生关联 GitHub（Workers Builds）**：
  - 在 Cloudflare Dashboard → **Workers & Pages** → 选中 Worker `pair-atlas`（或新建并选择 **Import a repository**）→ **Settings → Build → Connect**。
  - **Production branch**：`main`
  - **Build command**：`npm run check`
  - **Deploy command**：`npx wrangler d1 migrations apply pair-atlas --remote && npx wrangler deploy`
- **GitHub Actions 自动测试并部署**：
  - 在 GitHub 仓库配置 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，并添加 [docs/GITHUB_UPLOAD.md](docs/GITHUB_UPLOAD.md) 中的 Workflow 模板。

> 注意：Workers Builds 与 GitHub Actions 只需启用其中一种，避免同一次推送触发两次部署。

---

## 2. D1 数据库与邮箱 Secrets 配置（控制台完成）

### D1 数据库
- 若部署到已有账号（`pair-atlas`）：`wrangler.toml` 中已绑定 `database_name = "pair-atlas"` 与对应 `database_id`，推送后部署命令会自动应用 `migrations/` 中尚未执行的 SQL 迁移（幂等，不重复执行）。
- 若部署到全新 Cloudflare 账号：在 Cloudflare Dashboard → **Storage & Databases → D1 SQL Database** 新建数据库，将返回的 `database_id`、`database_name` 和 `account_id` 填入 `wrangler.toml` 并提交到 GitHub。
- 日常查表或排查数据可直接在 Cloudflare 控制台的 **D1 Console** 中执行 SQL。

### 邮箱提醒 Secrets（可选）
行情接口不需要 API Key。邮箱提醒优先使用 Brevo，失败时回退到 Resend。所有密钥均在 Cloudflare Dashboard → Worker → **Settings → Variables and Secrets** 中以 Secret 形式配置，**绝不写入代码仓库**：

- `BREVO_API_KEY`
- `BREVO_FROM_EMAIL`（Brevo 已验证发件人，例如 `Pair Compass <alerts@mail.tradeview.de5.net>`）
- `RESEND_API_KEY`（备用）
- `RESEND_FROM_EMAIL`（Resend 已验证发件人，例如 `Pair Compass <alerts@tradeview.de5.net>`）

### 容量与限流变量（`wrangler.toml` `[vars]`）
- `EMAIL_BINDING_CAPACITY`（默认 `500`）：同时有效的绑定邮箱上限。使用率超过 90% 时向 `CAPACITY_ALERT_EMAIL` 发送一次管理员预警；达到上限后暂停新绑定，解绑保持开放。
- `EMAIL_VERIFICATION_BIND_24H_LIMIT`（默认 `40`）与 `EMAIL_VERIFICATION_TOTAL_24H_LIMIT`（默认 `60`）：全站滚动 24 小时验证码发送限额；单邮箱 4 次、单 IP 20 次，相同邮箱或 IP 至少间隔 60 秒，发送前在 D1 原子预占名额。

---

## 3. 行情接口与缓存策略

Pair Compass 使用两个不需要 API Key 的公开 JSON 路由：`yahoo_chart`（优先复权收盘价 `adjclose`）与 `nasdaq_historical`（普通收盘价备用）。Worker 按供应商整组切换，单次计算中 `QQQ`、`CGDV`、`VTV`、`SCHD` 四个标的必须来自同一供应商。

页面与 Cloudflare 定时任务（Cron：`0 * * * *`）每 60 分钟检查一次。盘中、周末和当天已有成功快照时，只读取内存或 D1 的 `market_snapshots`；进入纽约时间收盘后当天首次检查才拉取行情源并写入快照，不会把盘中未完成日线当作收盘信号。

---

## 4. 本地代码检查与预览（可选）

本地开发时无需登录 Cloudflare 账号，可直接运行语法与回归测试：

```powershell
npm.cmd install --include=dev --include=optional
npm.cmd run check
npm.cmd run test:seo
npm.cmd run test:pair
npm.cmd run test:research
npm.cmd run test:capacity
npm.cmd run test:email-abuse
python -W error::ResourceWarning -m unittest discover -s tests -p 'test_*.py'
```

如需本地启动 Worker 预览：

```powershell
Copy-Item .dev.vars.example .dev.vars
npx.cmd --no-install wrangler dev
```

---

## 5. 上线验证与日志查看

部署完成后核验线上站点（以 `https://tradeview.de5.net` 为例）：

```powershell
Invoke-RestMethod "https://tradeview.de5.net/api/data-health" | ConvertTo-Json -Depth 8
Invoke-RestMethod "https://tradeview.de5.net/api/dashboard?lookback=30&threshold=0.015&confirm_days=2" | ConvertTo-Json -Depth 4
Invoke-WebRequest "https://tradeview.de5.net/" | Select-Object StatusCode
Invoke-WebRequest "https://tradeview.de5.net/zh/" | Select-Object StatusCode
```

核验要点：
- `/api/data-health` 返回 `available: true`、`is_live: true`、`issues` 为空数组，四个标的日期一致。
- 首页 `/` 与中文页 `/zh/` 返回 HTTP 200，参数错误返回 400，真实行情不可用返回 503。
- 线上运行日志和 Cron 执行记录可直接在 Cloudflare Dashboard → Worker → **Observability / Logs** 查看。

---

## 6. 成本与数据边界

项目使用公开行情接口和 Cloudflare 免费额度。供应商的速率、历史覆盖、复权字段、授权和再分发条款可能变化，上线前请留意最新条款。Worker 只提供研究数据和信号展示，不连接券商，也不会自动下单。
