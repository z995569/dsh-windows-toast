# DSH Windows Toast 🔔

**让 DeepSeek Harness 在任务真正结束时，弹一条 Windows 原生通知。**

不用再盯着窗口等回答：任务完成、失败、被取消，或者卡在审批等你点确认时，右下角会弹出 Toast，告诉你哪个项目、哪段对话、结果是什么。

> Native Windows toast notifications for DeepSeek Harness (DSH) on Windows — one notice per task, silence while a goal auto-continues.

<!-- 发布前把一张真实弹窗截图放到 docs/screenshot.png，并取消下一行注释 -->
<!-- ![DSH 任务完成 Toast 截图](docs/screenshot.png) -->

## 为什么需要它

DSH 跑长任务时，你多半切去干别的了。这个插件解决三件事：

- **结束才弹**：流式输出、工具调用中间步都不打扰，只在最终回答后通知一次。
- **目标任务不刷屏**：DSH 的 goal 自动续行会产生很多中间轮次，插件会保持安静，直到整个目标完成 / 阻塞 / 暂停才弹一条。一次目标尝试最多一条结束通知。
- **审批不干等**：工具审批请求超过 2 秒还没处理，弹「DSH 等待你审批」；你及时点了就不会弹。

## 通知长什么样

```text
DSH 任务完成
项目工作区：my-project
对话：修复登录页样式
结果：已完成，改动了 3 个文件。
```

标题分五种：`DSH 任务完成` / `DSH 任务失败` / `DSH 任务已取消` / `DSH 任务未完成` / `DSH 等待你审批`。

- 工作区只显示目录名，不显示完整路径。
- 结果只取最终回答的第一行有意义文字做摘要，截断到 100 字以内；不展示完整回答、工具参数或日志。
- 子代理（subagent）会话不弹，避免多代理并行时通知轰炸。
- 插件热重载时会静默恢复目标状态，不会把历史通知重放一遍。

## 隐私与安全

这个插件是**纯本地观察者**，设计上就不碰你的数据：

- 🔒 **零网络**：不发任何网络请求，不装第三方模块，只用 Node 内置模块和 Windows 自带的 PowerShell 5.1 + WinRT `ToastNotificationManager`。
- 🔒 **零写入**：不写文件、不改注册表、不需要管理员权限、不注册开机启动。
- 🔒 **不外传内容**：会话标题和回答摘要只出现在你自己屏幕的通知里，不上传、不落盘；日志只记录错误码，不记录标题或回答内容。
- 🔒 **注入防护**：通知文本通过 stdin 以 JSON 数据传入 PowerShell 脚本，并经 XML 转义后写入通知，从不拼进命令或脚本代码；控制字符和双向覆盖字符会被清除。

提醒：通知会进入 Windows 通知中心，锁屏时也可能可见。如果你的对话标题或回答首行本身敏感，请在 Windows 设置里调整通知的锁屏显示。

## 安装

前置条件：Windows 上的 DSH 桌面版（desktop profile）。

1. 下载本仓库（Code → Download ZIP，或 `git clone`），解压到一个你打算长期保留的目录（插件以本地包链接方式安装，源目录删了插件就失效）。
2. 在 DSH 里通过插件管理器把该目录作为本地 bundle 安装（`plugin_manager.install_bundle`），它会以 `@local/dsh-windows-toast` 链接进 desktop profile 并登记到 `dsh.profile.bundles`。
3. 如果插件管理器提示需要重启，在方便的时候重启 DSH 后生效（插件不会自动重启 DSH）。
4. 随便发一个任务试试：回答结束后右下角应弹出「DSH 任务完成」。

没弹出来先检查：Windows 设置 → 系统 → 通知，确认通知已开启；「请勿打扰」/专注助手开启时 Toast 可能被收进通知中心而不弹出。

## 卸载

1. 在 DSH 插件管理器中先停用再移除 bundle：`plugin_manager.set_bundle`（target `@local/dsh-windows-toast`，enabled `false`），然后 `plugin_manager.remove_bundle`（同 target）。按提示操作，需要重启时在方便时重启。
2. 确认 profile 的 `package.json` 里不再有 `@local/dsh-windows-toast` 后，再删除源目录。
3. 注意：只删文件夹不是完整卸载，必须先让插件管理器移除登记。

## 兼容性与限制

- 仅 Windows 有效；在非 Windows 主机上插件会静默停用，不报错。
- 在 DSH Windows 桌面版上开发并实测。DSH 还在快速迭代，内部事件接口变化可能影响兼容性；提 issue 时请带上你的 DSH 版本号。
- 这是非官方社区插件，与 DeepSeek 官方无关。
- 普通轮次如果以空文本结束（例如只调用了工具），不会冒充完成来通知；目标本身被判定完成时仍会通知。
- 等待审批提醒是「请求发出 2 秒后仍未见决定」，不代表你不在屏幕前。

## 工作原理

插件监听 DSH 的 `session/event` 事件流，在内存里维护每个会话的轮次与目标状态：普通任务在 `turn/end` 且有最终回答时通知；goal 自动续行期间抑制中间轮次，改在目标终态时通知一次；审批请求用 2 秒计时器去抖。发送时拉起一个隐藏的 PowerShell 辅助进程，通过 stdin 接收 JSON 载荷，调用系统原生 Toast API 显示通知，15 秒超时自动回收。所有异常都被隔离在观察者内部，不会进入会话事件流影响任务本身。

## License

[MIT](LICENSE)
