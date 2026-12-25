---
description: 查看本机 WorkBuddy 账号的剩余积分与每日签到状态（只读）
argument-hint: [cn|global]
---

用户想查看 WorkBuddy 积分情况。参数（如有）：$ARGUMENTS

请执行：

1. 调用 `workbuddy_credits`（如参数给出了区域 cn / global 则带上 `region`），把每个账号的：
   - 所属区域、账号名称
   - 剩余积分总计（total）
   - 3 天内即将到期的积分（expiringSoon）
   - 套餐数量与主要套餐明细（packages 中 remain > 0 的项，列出名称与剩余）
   整理成简洁的列表或表格回复用户。没有积分字段时如实说明无法读取。
2. 再调用 `workbuddy_checkin`（同样带区域，**不要**带 claim），补充每个账号今日是否已签到、
   连续签到天数、每日可得积分；企业账号会提示没有个人签到，如实说明即可。
3. 只读操作不会消耗积分；不要调用 `claim=true`，除非用户明确要求领取。
4. 如果返回错误或没有任何账号，请告诉用户打开 WorkBuddy 设置面板「账号」点击「+ 登录多账号」，或运行
   `qoder-connect-workbuddy login --region cn`（国际版用 `global`）登录后重试。
