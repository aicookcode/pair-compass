# Pair Compass

Pair Compass 是一个本地的“可验证研究仪表盘”，用于复核视频中提到的防御 ETF / QQQ 相对强弱指标。它只计算信号、展示数据质量和做信号回测，不连接券商，也不会自动下单。

新用户先看 [功能说明与操作指引](docs/USER_GUIDE.md)；需要了解每个文件和接口时看 [代码资源地图](docs/PROJECT_MAP.md)；需要上传 GitHub 时看 [GitHub 上传说明](docs/GITHUB_UPLOAD.md)；需要上线时按 [Cloudflare Worker 逐步部署手册](CLOUDFLARE.md) 操作。

线上站点使用自定义域名 [tradeview.de5.net](https://tradeview.de5.net/)。首页之外，公开说明页包括 [关于](https://tradeview.de5.net/about)、[方法说明](https://tradeview.de5.net/methodology)、[数据来源](https://tradeview.de5.net/data-sources)、[风险披露](https://tradeview.de5.net/risk-disclosure)、[隐私](https://tradeview.de5.net/privacy)、[条款](https://tradeview.de5.net/terms) 和 [联系](https://tradeview.de5.net/contact)。这些页面让研究口径、数据边界和使用限制在没有登录、没有交互参数的情况下也能被阅读和复核。

Yahoo 复权价与 Nasdaq 普通收盘价的实际差异、对 30 日信号的影响和整组切换原则见 [价格口径对照报告](ADJUSTED_VS_RAW.md)。

## 数据接口路由

运行时不读取 CSV，也不要求任何行情 API Key。`market_data.py` 提供统一的日线价格接口和按标的逐个降级的路由，默认顺序是：

1. **Yahoo Finance Chart JSON**：`query2.finance.yahoo.com`，失败时切换 `query1.finance.yahoo.com`；不需要 key，优先使用 `adjclose`，没有复权字段时才使用 close。GitHub 参考：[MatthiWare/YahooFinance.Core](https://github.com/MatthiWare/YahooFinance.Core)、[obendidi/pstock](https://github.com/obendidi/pstock)。
2. **Nasdaq Historical JSON**：`api.nasdaq.com/api/quote/{symbol}/historical`；不需要 key，也不下载 CSV，读取 ETF 历史 close。GitHub 参考：[DavidTanderup/Stock-ETF-Historical-Data](https://github.com/DavidTanderup/Stock-ETF-Historical-Data)。

配置示例：

```text
MARKET_DATA_PROVIDERS=yahoo_chart,nasdaq_historical
```

接口会并行请求 QQQ、CGDV、VTV、SCHD，但一次完整计算会坚持使用同一供应商的同一价格口径。Yahoo 无法完整返回四个标的时，整组切换到 Nasdaq，避免一部分标的使用复权价、另一部分使用普通收盘价；`/api/data-health` 会返回实际使用的来源、抓取时间和失败原因。Worker 盘中、周末和当天已完成更新的时段只读日快照缓存；进入纽约时间收盘后，如果当天还没有成功快照才请求供应商一次。部署了 D1 时，完整快照会保存到 `market_snapshots`，Worker 重启后仍可复用。

Yahoo 返回复权收盘价，Nasdaq 公开历史接口主要返回未复权收盘价。发生故障切换时，页面会在数据源字段中明确显示 `nasdaq_historical`，研究结果仍只在数据完整、日期有效且未过期时显示。两个来源的授权、限流和历史覆盖会变化；请遵守各站点条款，不要将数据转售为交易所授权行情。

## 运行

```text
python -m pip install -r requirements.txt
python app.py
```

打开 `http://127.0.0.1:5000`。没有可用实时接口，或数据不完整、过期、日期异常时，研究 API 返回 HTTP 503，前端会隐藏研究卡片并显示重新获取提示。项目不会生成或读取演示行情。

本地 Flask 与 Cloudflare Wrangler 是两条独立运行路径。运行 Flask 不需要占用 Wrangler 使用的端口；运行 Wrangler 预览时请使用项目目录中的命令，避免调用另一项目的配置。

## 部署到 Cloudflare Worker

项目已包含 worker.js、wrangler.toml 和 migrations/，无需 Python 运行时即可部署。Worker 使用 Cloudflare Static Assets 提供页面，并在边缘侧请求真实行情接口、计算指标。

推荐通过 **GitHub 自动部署到 Cloudflare Workers**（支持 Cloudflare Workers Builds 原生关联 GitHub，或 GitHub Actions 自动测试并部署），本机无需登录 Wrangler：

1. 将代码推送到 GitHub main 分支。
2. 在 Cloudflare Dashboard → **Workers & Pages** → 绑定 GitHub 仓库：
   - **Build command**：
pm run check
   - **Deploy command**：
px wrangler d1 migrations apply pair-atlas --remote && npx wrangler deploy
3. 邮箱提醒 Secrets（BREVO_API_KEY、BREVO_FROM_EMAIL、RESEND_API_KEY、RESEND_FROM_EMAIL）直接在 Cloudflare 控制台 Worker 的 **Settings → Variables and Secrets** 中配置。

完整的 GitHub 推送、Cloudflare 关联配置、GitHub Actions 模板和上线核验步骤见 [docs/GITHUB_UPLOAD.md](docs/GITHUB_UPLOAD.md) 与 [CLOUDFLARE.md](CLOUDFLARE.md)。

wrangler.toml 同时固定了当前 Cloudflare 账号的 ccount_id 和 D1 database_id。部署到其他 Cloudflare 账号时，请先在目标账号创建 D1 数据库，并替换这两个资源标识以及自定义域名配置。

两个行情路由都不需要 API Key。部署前只需确认项目变量保持为：

```text
MARKET_DATA_PROVIDERS=yahoo_chart,nasdaq_historical
```

详细的本地预览、路由顺序、邮箱 Secrets 配置和部署检查见 [CLOUDFLARE.md](CLOUDFLARE.md)。部署后访问 `/api/data-health`，只有 `available: true` 且 `is_live: true` 时才会显示研究结果；所有真实接口不可用时页面会友好提示，不会填充演示数据。

页面每 60 分钟检查一次；Worker 在盘中和周末只返回缓存，只有进入纽约时间收盘后且当天尚未更新时才请求行情源一次。Cloudflare Worker 的服务器端任务也每小时检查一次收盘数据，用于后台状态变化邮件。60 分钟是收盘数据发布后的轮询频率，盘中未完成的日线不会触发日线状态信号。研究数据由一个 `/api/dashboard` 聚合请求返回，Worker 会在同一行情快照和参数下复用指标计算，避免总览、配对、信号和回测重复计算。检测到相对状态切换，或在成长/过渡期间发生绝对防守触发、连续 3 个收盘日后解除时，会显示站内提示。点击右上角“开启提醒”并允许浏览器通知后，还会收到系统级新信号通知；关闭页面后不会继续推送。

邮箱提醒需要 Cloudflare D1 保存订阅地址，并配置 Brevo 或 Resend 发件服务；当前 Worker 优先使用 Brevo，失败时回退到 Resend。完整步骤见 [CLOUDFLARE.md](CLOUDFLARE.md)。页面绑定入口会在邮件服务未配置时显示友好提示，不会声称绑定成功。当前同时有效的绑定上限由 `EMAIL_BINDING_CAPACITY` 控制，默认 500；达到上限后暂停新绑定，解绑保持开放。使用率超过 90% 时，系统向 `CAPACITY_ALERT_EMAIL` 发送一次管理员预警。这个绑定上限不等于两家服务商的每日发送额度，实际发信仍取决于各自套餐和当天用量。

验证码发信前会在 D1 原子预占名额，避免并发请求绕过冷却时间。相同邮箱或网络至少间隔 60 秒；过去 24 小时同一邮箱最多 4 次、同一 IP 最多 20 次；全站新绑定验证码最多 40 次，绑定与解绑合计最多 60 次，给解绑留出余量。失败的发送尝试也计入限制，防止上游故障时反复重试耗尽额度。验证码有效期 10 分钟，错误输入最多 5 次。

## API

- `GET /api/dashboard?lookback=30&threshold=0.015&confirm_days=2`（页面使用的聚合研究接口，一次返回总览、配对、信号、回测和数据健康状态）
- `GET /api/overview?lookback=30&threshold=0.015&confirm_days=2`
- `GET /api/pairs?lookback=30`
- `GET /api/signals?lookback=30&threshold=0.015&confirm_days=2`
- `GET /api/backtest?lookback=30&threshold=0.015&confirm_days=2`
- `GET /api/data-health`
- `GET /api/notifications/status`（包含当前有效绑定数、上限与是否已满；不暴露邮箱明细）
- `POST /api/notifications/bind/request`，body：`{"email":"name@example.com"}`，请求绑定验证码
- `POST /api/notifications/bind/verify`，body：`{"email":"name@example.com","verification_id":"...","code":"123456"}`，验证并完成绑定
- `POST /api/notifications/unbind/request`，请求解绑验证码
- `POST /api/notifications/unbind/verify`，验证并完成解绑

参数会被严格校验；非法值返回 HTTP 400，实时数据不可用返回 HTTP 503。

## 指标约定

```text
pair_i(t) = AdjClose(defensive_i, t) / AdjClose(QQQ, t)
change_i(t, L) = pair_i(t) / pair_i(t-L) - 1
```

防御 ETF 相对 QQQ 走弱记为成长票，走强记为防御票。当前网站要求 CGDV、VTV、SCHD 三个防御方向都有有效历史，并使用 1.5% 阈值、三票同向、连续 2 个交易日确认；阈值和确认天数是基于真实历史多轮回测得到的工程默认值，视频没有公开这些精确参数。CGDV 上市前不产生三资产共识，回测从三资产共同历史且完成观察窗口后开始。信号只在收盘后计算，回测从下一交易日开始使用：例如 9 月 30 日收盘确认成长占优，9 月 30 日的波动不计入刚生成的信号，策略从 10 月 1 日开始按成长规则计算，以避免未来数据泄漏。回测策略还要求 QQQ 不得从近 15 个交易日高点回撤超过 8%；触发后下一交易日退出，连续 3 个收盘日恢复条件后才重新允许 QQQ 仓位。完整校准过程见 [CALIBRATION.md](CALIBRATION.md)。

## 验证

```text
python -W error::ResourceWarning -m unittest discover -s tests
python -m py_compile app.py market_data.py pair_metric.py calibrate_parameters.py calibrate_absolute_filter.py compare_filter_models.py
python calibrate_absolute_filter.py
python compare_filter_models.py
```

`calibrate_absolute_filter.py` 会通过当前真实行情路由重跑候选绝对过滤条件，并打印分段收益、回撤、Sharpe 和过滤切换次数；它严格使用收盘确认、下一交易日执行，不读取 CSV，也不会写入或发送任何交易指令。
`compare_filter_models.py` 会在相同信号和执行口径下对照 15 日高点回撤、MA50、MA200 和 MA50+MA200，帮助检查绝对过滤是否对参数过度敏感。
