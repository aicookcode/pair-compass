# Pair Compass GA4 事件

页面通过 Google tag `G-5BB4S1LBWK` 发送以下不含邮箱地址和价格输入内容的事件：

| 事件 | 触发点 | 建议在 GA4 标记为关键事件 |
| --- | --- | --- |
| `view_results` | 仪表盘成功返回完整行情并渲染结果 | 是 |
| `analysis_submit` | 用户刷新、重试或修改参数后提交一次分析请求 | 是 |
| `registration_complete` | 邮箱验证码验证成功，提醒绑定完成 | 是 |
| `registration_start` | 邮箱绑定验证码请求成功 | 否 |
| `registration_input` | 用户开始填写邮箱提醒地址（只发送字段名，不发送邮箱内容） | 否 |
| `analysis_input` | 比较周期、投票门槛或确认天数发生变化 | 否 |
| `metric_switch` | 切换配对比值、周期内变化或各资产走势 | 否 |
| `research_export` | 下载研究 JSON | 否 |
| `research_recalculate` | 完成原始价格复算 | 否 |
| `research_sensitivity` | 查看参数对照 | 否 |
| `research_forward_view` | 查看每日实录 | 否 |

`view_results`、`analysis_submit` 和 `registration_complete` 是产品漏斗中的三项主要关键事件。GA4 的“关键事件”开关属于资源级配置，不能由网页脚本安全地替账号修改；部署后需在 GA4 管理后台将这三个事件标记为关键事件。
