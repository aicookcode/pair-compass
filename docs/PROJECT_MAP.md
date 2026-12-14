# 代码资源地图

Pair Compass 分为两条运行路径：本地 Flask 研究服务，以及可直接部署的 Cloudflare Worker。两条路径使用同一套指标约定，但 Worker 不依赖 Python 运行时。

新增研究验证接口、前向记录及布局性能测试见 [研究验证说明](RESEARCH_VALIDATION.md)。这部分完整接口由 Worker 提供；本地完整体验使用项目 Wrangler 开发服务。

```text
Investment/
├─ app.py                     本地 Flask API 和静态页面入口
├─ market_data.py             本地真实行情路由与数据质量检查
├─ pair_metric.py             pandas 版配对指标和状态机
├─ worker.js                  Cloudflare Worker API、静态资源转发和定时邮件
├─ static/
│  ├─ index.html              研究仪表盘与首页 SEO 入口
│  ├─ pair-trading.html       Pair trading / relative strength 公开介绍页
│  ├─ research-cases.html     可复算研究案例公开页
│  ├─ about.html              项目定位与使用说明
│  ├─ methodology.html        计算方法公开说明
│  ├─ data-sources.html       行情来源与价格处理说明
│  ├─ app.js                  前端请求、绘图、刷新和提醒
│  ├─ styles.css              页面样式与响应式布局
│  ├─ robots.txt              抓取规则，API 路径 noindex
│  ├─ sitemap.xml             10 个公开可索引页面
│  └─ favicon.svg             图标
├─ migrations/
│  ├─ 0001_notifications.sql  D1 邮箱订阅与模型状态表
│  ├─ 0002_market_snapshots.sql  D1 日线快照缓存表
│  └─ 0003_market_refresh_locks.sql  每交易日一次刷新锁
├─ tests/                     本地指标、路由和 API 合同测试
├─ calibrate_parameters.py    相对信号的真实历史参数网格和滚动样本外校准
├─ calibrate_absolute_filter.py 绝对回撤过滤候选和分段回测
├─ compare_filter_models.py   回撤过滤与 MA50、MA200 的同口径对照
├─ data/                      本地缓存目录；运行时不作为行情来源提交
├─ wrangler.toml              Worker、Static Assets、D1 和 Cron 配置
├─ package.json               项目本地 Wrangler 与 Node 测试脚本
├─ requirements.txt           本地 Flask、pandas、requests 依赖
├─ .dev.vars.example          本地 Wrangler 环境变量模板
├─ README.md                  项目入口和快速说明
├─ CLOUDFLARE.md              Cloudflare 部署入口
├─ VALIDATION.md              视频和公开资料一致性核对
├─ CALIBRATION.md             参数校准报告和限制
├─ ADJUSTED_VS_RAW.md         Yahoo 复权价与 Nasdaq 普通收盘价实测对照
├─ pair_metric_spec.md        指标数学定义与复刻边界
├─ market_data_sources.md     免费真实行情接口和 GitHub 参考
└─ docs/GA4_EVENTS.md         GA4 事件、漏斗和关键事件配置清单
```

## 数据流

```text
Yahoo Chart / Nasdaq Historical JSON
                 ↓ 按标的逐个降级 + 收盘后每日快照缓存
QQQ、CGDV、VTV、SCHD 的真实日线复权/收盘价
                 ↓ 完整性、缺口、日期和过期检查
pair_i(t) = defensive_i(t) / QQQ(t)
                 ↓ 30/35 日变化 + 三资产共识 + 连续确认
                 ↓ QQQ 15 日高点回撤绝对过滤（8%，恢复 3 日确认）
总览、图表、状态时间线、风险控制回测、邮件摘要
```

## API 资源

| 路径 | 用途 |
|---|---|
| `GET /api/dashboard` | 页面使用的聚合接口，一次返回总览、配对、信号、回测和数据健康状态 |
| `GET /api/data-health` | 查看真实来源、最新交易日、缓存时间、有效性、缺口和供应商错误 |
| `GET /api/overview` | 当前状态、投票、共识、QQQ 价格和配对变化 |
| `GET /api/pairs` | 最近 180 个交易日的归一化配对曲线 |
| `GET /api/signals` | 状态切换历史 |
| `GET /api/backtest` | 三资产共同样本、纯相对信号、15 日高点回撤防守和 QQQ 基准的回测摘要与曲线点 |
| `GET /api/notifications/status` | 邮箱服务是否已配置 |
| `POST /api/notifications/bind/request` | 向待绑定邮箱发送一次性验证码 |
| `POST /api/notifications/bind/verify` | 验证绑定验证码并启用提醒 |
| `POST /api/notifications/unbind/request` | 向已绑定邮箱发送解绑验证码 |
| `POST /api/notifications/unbind/verify` | 验证解绑验证码并停用提醒 |

研究 API 的参数是 `lookback=30|35`、`threshold=0..0.5`、`confirm_days=1..30`。数据异常时研究 API 返回 `503`，参数错误返回 `400`。

## 本地验证资源

通用的 Python 检查命令在 Windows、macOS 和 Linux 上相同：

```text
python -W error::ResourceWarning -m unittest discover -s tests
python -m py_compile app.py market_data.py pair_metric.py calibrate_parameters.py calibrate_absolute_filter.py compare_filter_models.py
```

Windows PowerShell 使用：

```powershell
npx.cmd --no-install wrangler --version
npm.cmd run check
```

macOS/Linux 使用：

```bash
npx --no-install wrangler --version
npm run check
```

`tests/` 中的固定数据只用于测试指标和错误路径，不会被应用当作演示行情。运行应用时始终从真实供应商接口获取数据；完整约束见 [market_data_sources.md](../market_data_sources.md)。
