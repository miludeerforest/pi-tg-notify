# pi-telegram-notify

自有 Pi 本地扩展，非官方组件。通过 Telegram Bot API 单向发送中文进度和等待提醒。无第三方通知服务，不接收 Telegram 指令，不调用模型。运行环境：Node 24，支持 `agent_settled`、`ui_prompt_start/end` 的 Pi。

## 使用

1. 把 `notify.env.example` 复制到 `~/.config/pi-telegram-notify.env`，权限设为 `0600`，仅在该文件填写自己的 Bot Token、目标聊天 ID 和短标签。也可用 `PI_TG_ENV_FILE` 指定文件。兼容旧字段 `PI_TG_HOST_LABEL`。
2. 将仓库作为本地 Pi 包加载：`pi install /absolute/path/to/pi-telegram-notify`。已有相同配置时不要重复安装。在 Pi 里 `/reload` 或下次启动生效。配置更改也需要重载。要关闭可设 `PI_TG_DISABLED=1`。
3. 本地离线测试：`node --test tests/*.test.ts`。无须配置 Bot。投递记录默认在 Pi agent 目录的 `logs/pi-telegram-notify.log`，可用 `PI_TG_LOG_FILE` 覆盖，只记录事件类型、操作、主机标签、结果和重试次数等元数据。

## 提醒策略

- 常规进度静默，按会话和本轮执行更新同一条消息，合并短时间变化。只统计本轮新建和明确接续的 Todo，清单完成不等于本轮结束。五分钟心跳不推断卡死。时间为北京时间，耗时包含等待。
- 确认框和 Plan 问卷持续约 1.2 秒再提醒，关闭后更新消息。普通对话结束时只把明显追问标为“可能需要回复”。`/goal` 的 blocked 和 waiting 不同，前者需处理后 `/goal resume`。旧版本没有的事件不会凭空推断。`until_done_block` 和完成以实际工具成功结果为准。
- 结束、错误或需要操作时另发提醒，是否响铃取决于客户端。中断静默。状态只在当前 Pi 进程内保留；重载、退出、切换会话停止跟踪，强制终止或断网可能造成未更新。网络队列限长，不保证投递，不重发状态不明的新消息。
- 默认不跟踪子代理或无持久会话的执行（可用 `PI_TG_EPHEMERAL=1` 开启后者）。不转发用户输入、推理、完整工具输出或原始报错。默认可能包含简短任务名、问题、选项、目标原因和部分结果摘要，脱敏规则不能覆盖所有敏感内容。共享聊天建议开启 `PI_TG_PRIVATE=1` 隐藏这些文本，仍显示状态、清单计数、时间、主机标签、会话短号和模型标识。
- 仅提交源码、测试与空白配置样例；不要提交真实配置、部署文件和日志。
