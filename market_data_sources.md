# 免费行情接口调研记录（2026-09-14）

## 结论

Pair Atlas 采用两家免 Key 路由：Yahoo Chart（主路由）→ Nasdaq Historical JSON（备用路由）。指标层只接受统一的 pandas 日线价格，不感知供应商。Yahoo 的 query1/query2 是同一来源的域名级故障切换，不把它们包装成独立数据供应商。

## 供应商核对

| 供应商 | 接口 | 免费条件 | 关键限制 | 在项目中的用途 |
|---|---|---|---|---|
| Yahoo Finance | `/v8/finance/chart/{symbol}` | 无 key | 非正式公开接口，可能 429；需遵守使用条款 | 默认首选，读取 `adjclose` |
| Nasdaq Historical | `/api/quote/{symbol}/historical` | 无 key，JSON | 返回公开历史 close，历史覆盖和限流以站点当前行为为准；不提供复权 close | 免 Key 备用日线源 |

## GitHub 参考

- [ranaroussi/yfinance](https://github.com/ranaroussi/yfinance)：Yahoo Chart 历史解析、`adjclose` 与限流异常处理思路。
- [MatthiWare/YahooFinance.Core](https://github.com/MatthiWare/YahooFinance.Core)：Yahoo Finance 的 .NET API 客户端参考。
- [obendidi/pstock](https://github.com/obendidi/pstock)：异步 Yahoo Finance Python 客户端和数据使用边界参考。
- [DavidTanderup/Stock-ETF-Historical-Data](https://github.com/DavidTanderup/Stock-ETF-Historical-Data)：同时参考 Nasdaq、Wall Street Journal 和 Yahoo Finance 历史接口的 ETF/股票历史数据项目。

## 实施判断

- 请求按标的并行，但路由按整组切换：一次计算中的 QQQ、CGDV、VTV、SCHD 必须来自同一供应商，避免复权 close 和普通 close 混用。CGDV 可能因为上市时间较晚而缺失，不能用 QQQ 的历史填补。
- 15 分钟内使用内存缓存，降低公开接口的请求压力。
- Yahoo 使用复权 close（优先）；Nasdaq 备用使用普通 close，来源切换会在 `/api/data-health` 的 `source` 字段中显示。
- Nasdaq 历史接口当前通常返回约 10 年的历史记录；当 Yahoo 不可用时，回测起始日期可能比 Yahoo 路由更近，页面会以实际 `data_start` 和 `data_end` 为准。
- `/api/data-health` 记录实际来源、UTC 抓取时间、缺失值和失败原因。
- 所有供应商都失败、数据不完整或过期时返回 HTTP 503；项目不会使用合成数据兜底。
- 免费接口的授权、再分发和商业使用条款各不相同，生产部署前需重新审核。
