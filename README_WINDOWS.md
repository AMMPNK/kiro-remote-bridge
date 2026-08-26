# Kiro Remote Bridge — Windows 实验性支持

> 状态：实验性。此适配在 Windows 11、Kiro `0.12.333`、内置 `kiroAgent 0.3.721`、Node.js `22.23.1` 上开发与验证。Kiro 内部接口未公开，升级后可能失效。

## 为什么需要单独适配

上游版本使用 macOS + ACP 会话架构：会话位于 `~/.kiro/sessions`，消息发送与审批通过 agent mux 完成。测试机器上的 Windows Kiro 使用 Legacy 架构：会话位于 `%APPDATA%\Kiro\User\globalStorage\kiro.kiroagent\workspace-sessions`，文件中的助手内容通常只有 `On it.` 占位，完整输出位于 execution history。

扩展在非 Windows 平台始终使用 ACP 存储。在 Windows 上会检查两种存储中的可解析会话；只有 Legacy 确实有数据时才可能选择它。若两者都有数据，激活时按最近活动时间选择一次，运行期间不会来回切换。

## 功能支持矩阵

| 能力 | ACP / macOS | Windows Legacy |
| --- | --- | --- |
| 会话列表与历史 | 支持 | 实验性支持 |
| 向指定会话发消息/附件 | 支持 | 实验性支持 |
| 停止当前执行 | 支持 | 实验性支持 |
| 手机端新建会话 | 支持 | **不支持** |
| 手机端审批工具调用 | 支持，单请求细粒度审批 | **不支持** |
| 实时流式更新 | mux + 文件 tail | 约 5 秒一次 execution 快照 |

Legacy 新建被禁用，是因为 `kiroAgent.newSession` 不返回可可靠关联的 session ID，也不能落实手机传入的工作区、模式、模型和自主度。Legacy 审批被禁用，是因为现有整批批准/拒绝命令只作用于桌面当前活动会话，无法证明它等于手机选中的会话。两者都采用明确失败，而不是冒险操作错误会话。

## Windows 适配内容

- 使用 PowerShell + .NET `ZipFile` 生成和校验 VSIX，不要求 Windows 安装 `zip/unzip` 或 `tar`。
- VSIX 路径通过子进程环境变量传入静态 PowerShell 脚本，避免合法路径中的 `$()`、反引号等被求值。
- 从 Legacy 文件读取会话摘要与用户消息；文件采用 `stat → read → stat` 稳定读取和短重试，半写或解析失败时继续使用 last-known-good，且不推进 tail 游标。
- 按 execution ID 合并回答、思考和工具记录，不用 execution 快照整体覆盖文件历史；API 只返回部分 execution 时按 ID 使用 last-known-good 补齐。
- execution 查询只传入当前观看会话关联的 ID；一轮轮询只取一次共享快照，并阻止慢调用重叠。
- 选中 Legacy 后，中继启动和打开会话都不会连接或订阅 ACP mux，mux 入站事件也会被忽略；发送与停止不会先尝试 ACP 路径。
- 发送明确携带 `chatSessionId` 且禁止追加到桌面当前执行；停止优先使用已知 execution ID，文件尚未落盘时按 `chatSessionId` 补查 active execution。
- `hello` 明确返回后端和 capabilities；手机端在 Legacy 模式隐藏新建入口，并且不展示可点击的远程审批框。
- 测试同时隔离 `HOME`、`USERPROFILE` 和 `APPDATA`，不会读取真实 Windows 会话或诊断目录。

## 构建与安装

```powershell
# 可选：安装二维码参考实现，确保 t4 不跳过
npm install qrcode@1.5.4 --prefix test\ref --no-save --no-audit --no-fund

node --check src\extension.js
node --check src\legacySessionStore.js
node test\run-all.mjs
node scripts\package.js

$version = node -p "require('./package.json').version"
& "$env:LOCALAPPDATA\Programs\Kiro\bin\kiro.cmd" --install-extension "dist\local.kiro-remote-bridge-$version.vsix" --force
```

如果 `kiro` 已在 `PATH`，最后一条也可写成 `kiro --install-extension ... --force`。安装后执行 `Developer: Reload Window`，再运行 `Kiro Bridge: 启动远程会话`。

如需自动启动，可在工作区设置中加入：

```json
{
  "kiroBridge.autoStart": true,
  "kiroBridge.bindLan": true
}
```

## 验证结果

本次 Windows 实机验证结果：

- 本次完整测试共 398 项断言通过、0 失败，其中包含 26 项真实 ACP 会话存储检查；没有 ACP 数据的隔离环境会跳过 `t1-store`，其余 372 项仍须全部通过。
- Windows VSIX 成功生成并通过 15 个包内条目的白名单/必需项校验。
- 官方 Kiro CLI 可覆盖安装扩展。
- Legacy 存储已在真实本机会话上完成列表与历史读取验证。
- `0.0.0.0:3939` 局域网监听、无 Token 返回 401、正确 Token 返回 200 均已验证。

GitHub Actions 当前仍只运行 Ubuntu；Windows PowerShell 打包分支依赖上述本地实机验证。

## 安全与已知限制

- Legacy 命令属于 Kiro 未公开接口，稳定性没有保证。
- Windows 的 `chmod 0600/0700` 不能等价表达 NTFS ACL；请确保 Windows 用户目录仅本人可访问。
- Windows 尚未实现 macOS `caffeinate` 的等价防休眠机制，电脑休眠后连接会中断。
- Relay 使用明文 HTTP。不要在公共 Wi-Fi 使用，也不要把端口直接暴露到公网。
- 访问 URL 中的 Token 等价于本机 Agent 控制权限。不要截图、转发或提交 Token；怀疑泄露时执行 `Kiro Bridge: 轮换访问 token`。

## 回滚

```powershell
& "$env:LOCALAPPDATA\Programs\Kiro\bin\kiro.cmd" --uninstall-extension local.kiro-remote-bridge
```
