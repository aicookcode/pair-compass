# 上传到 GitHub 并通过 GitHub 部署到 Cloudflare

本指引适用于将 **Pair Compass** 的纯净代码包推送到 GitHub，并通过 GitHub 自动部署到 Cloudflare Workers（含 Static Assets、D1 数据库和定时任务）。

---

## 1. 上传前安全核对

纯净版本已排除以下内容，**切勿提交到 GitHub**：

- `.dev.vars`、`.env`、`.env.*`（本地密钥与环境变量）
- `.wrangler/`、`node_modules/`、`__pycache__/`、`.pytest_cache/`
- `*.png` 本地截图、`index_cn_texts.txt`、`*.zip` 归档、`_compare_*/` 对比目录
- `PROJECT_HANDOFF.md`（内部交接文档，含本机绝对路径与会话记录）

> **关于 `wrangler.toml`**：文件中的 `account_id`、`database_id`、`routes` 属于 Cloudflare 资源标识，不是密钥。
> - 如果部署到**当前同一个 Cloudflare 账号（`pair-atlas` / `tradeview.de5.net`）**，保留原样即可直接部署。
> - 如果部署到**新的 Cloudflare 账号**，请先按 [CLOUDFLARE.md](../CLOUDFLARE.md) 创建新 D1 数据库，并替换 `wrangler.toml` 中的 `account_id`、`database_name`、`database_id`、`routes` 与 `CAPACITY_ALERT_EMAIL`。
> - 邮箱服务密钥（`BREVO_API_KEY`、`RESEND_API_KEY`、`BREVO_FROM_EMAIL`、`RESEND_FROM_EMAIL`）**只保存在 Cloudflare Worker Secrets 中**，绝不写入仓库。

---

## 2. 将纯净版本推送到 GitHub

以下操作在**纯净项目根目录**（包含 `wrangler.toml`、`worker.js`、`package.json` 的目录）执行。

### 2.1 初始化仓库并检查文件清单

```powershell
git init
git status --short --ignored
```

确认输出中没有 `.dev.vars`、`.wrangler`、`node_modules` 或任何真实密钥。

### 2.2 首次提交并推送到 GitHub

先在 GitHub 上新建一个空仓库（建议不勾选初始化 README / `.gitignore`，避免合并冲突），然后执行：

```powershell
git add .
git commit -m "chore: initial clean release of Pair Compass"
git branch -M main
git remote add origin https://github.com/<your-account>/<your-repository>.git
git push -u origin main
```

如果本地已存在 `origin`，改用：

```powershell
git remote set-url origin https://github.com/<your-account>/<your-repository>.git
git push -u origin main
```

---

## 3. 通过 GitHub 部署到 Cloudflare（两种方式任选其一）

### 方式一（推荐）：Cloudflare Workers 原生关联 GitHub（Workers Builds）

无需编写 CI 脚本，Cloudflare 监听 GitHub 分支推送并自动构建发布。

#### 第一步：确认前置资源与 Secrets
1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)。
2. 如果已有线上 Worker `pair-atlas`：进入 **Compute (Workers) → Workers & Pages → `pair-atlas` → Settings → Variables and Secrets**，确认邮箱提醒所需的 Secret 已存在（如启用了邮箱提醒）：
   - `BREVO_API_KEY`
   - `BREVO_FROM_EMAIL`
   - `RESEND_API_KEY`（备用）
   - `RESEND_FROM_EMAIL`（备用）
3. 如果是全新 Cloudflare 账号：先在 **Storage & Databases → D1 SQL Database** 创建数据库，并将返回的 `database_id` 更新到 `wrangler.toml` 后再推送到 GitHub。

#### 第二步：关联 GitHub 仓库
- **已有 Worker `pair-atlas`**：进入 `pair-atlas` → **Settings → Build → Connect**，授权并选择你的 GitHub 仓库。
- **全新创建 Worker**：进入 **Workers & Pages → Create → Workers → Import a repository**，授权并选择你的 GitHub 仓库。

#### 第三步：填写构建与部署配置
在 **Build configuration** 中按如下填写：

| 配置项 | 推荐值 | 说明 |
| --- | --- | --- |
| **Production branch** | `main` | 推送到 `main` 时自动发布生产环境 |
| **Root directory** | `/`（留空） | `wrangler.toml` 位于仓库根目录 |
| **Build command** | `npm run check` | 部署前执行 `worker.js` 与 `static/app.js` 语法检查 |
| **Deploy command** | `npx wrangler d1 migrations apply pair-atlas --remote && npx wrangler deploy` | 先应用尚未执行的 D1 迁移（幂等），再发布 Worker 与静态资源 |

> 若更换了 D1 数据库名，请将 Deploy command 中的 `pair-atlas` 替换为 `wrangler.toml` 里的 `database_name`。
> 如果不想每次构建都运行迁移命令，Deploy command 也可仅填 `npx wrangler deploy`，有新迁移时再手动执行。

#### 第四步：保存并触发首次部署
点击 **Save and Deploy**（或向 `main` 推送一次提交），在 Cloudflare 的 **Deployments** 页面即可实时查看构建日志和部署状态。

---

### 方式二：通过 GitHub Actions 自动测试并部署

如果你希望在每次推送 `main` 时先自动跑完项目测试（SEO、配对、研究验证、容量、防刷），通过后再自动应用 D1 迁移并部署到 Cloudflare，可使用 GitHub Actions。

#### 第一步：创建 Cloudflare API Token
1. 打开 Cloudflare Dashboard → 右上角头像 → **My Profile → API Tokens → Create Token**。
2. 选择模板 **Edit Cloudflare Workers**，并在权限中确保包含：
   - `Account` → `Workers Scripts` → **Edit**
   - `Account` → `D1` → **Edit**
   - `Account` → `Account Settings` → **Read**
   - `Zone` → `Workers Routes` → **Edit**（如使用自定义域名 `tradeview.de5.net`）
3. 创建后复制生成的 Token（只显示一次）。

#### 第二步：在 GitHub 仓库配置 Secrets
打开 GitHub 仓库 → **Settings → Secrets and variables → Actions → New repository secret**，添加以下两项：

- `CLOUDFLARE_API_TOKEN`：刚才创建的 API Token
- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare 账号 ID（与 `wrangler.toml` 中 `account_id` 一致）

#### 第三步：添加 Workflow 文件
在仓库中新建 `.github/workflows/deploy-cloudflare.yml` 并提交到 `main`：

```yaml
name: Test and Deploy to Cloudflare Workers

on:
  push:
    branches:
      - main
  workflow_dispatch:

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm

      - name: Install dependencies
        run: npm ci

      - name: Run checks and Node tests
        run: |
          npm run check
          npm run test:seo
          npm run test:pair
          npm run test:research
          npm run test:capacity
          npm run test:email-abuse

      - name: Apply D1 migrations
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          command: d1 migrations apply pair-atlas --remote

      - name: Deploy Worker
        uses: cloudflare/wrangler-action@v3
        with:
          apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}
          accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
          command: deploy
```

> 注意：方式一与方式二**只启用其中一种**，避免同一笔提交触发两次重复部署。

---

## 4. 部署后验证清单

每次通过 GitHub 部署完成后，建议按顺序核验生产站点（以 `https://tradeview.de5.net` 为例）：

```powershell
Invoke-RestMethod "https://tradeview.de5.net/api/data-health" | ConvertTo-Json -Depth 8
Invoke-RestMethod "https://tradeview.de5.net/api/dashboard?lookback=30&threshold=0.015&confirm_days=2" | ConvertTo-Json -Depth 4
Invoke-WebRequest "https://tradeview.de5.net/" | Select-Object StatusCode
Invoke-WebRequest "https://tradeview.de5.net/zh/" | Select-Object StatusCode
```

核验要点：
- `/api/data-health` 返回 `available: true`、`is_live: true`、`issues` 为空，且 `QQQ`、`CGDV`、`VTV`、`SCHD` 四个标的的最新日期一致。
- 英文首页 `/` 与中文首页 `/zh/` 均返回 HTTP 200，语言切换按钮可正常互跳，英文页无残留中文。
- `/api/research/export` 与 `/api/research/observations` 正常返回且 `price_basis` 为英文。
