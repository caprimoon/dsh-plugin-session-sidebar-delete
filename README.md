# dsh-plugin-sidebar-activity

在 DeepSeek Harness 的侧边栏直接看出哪个工作区还在跑、哪个有做完未读的会话。文件夹收起时也照样显示。

删除会话保留**一个入口**，即原工作区会话行的「…」菜单。会话标题栏不放删除按钮，也不向 AI 提供 `session_delete` 工具。

[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-blue)](https://github.com/topics/dsh-plugin)
[![DSH](https://img.shields.io/badge/DSH-0.3.x-blue)](https://github.com/deepseek-ai/deepseek-harness)

> **版本要求**：1.1.0 起只支持 DSH **0.3.0-rc.2 及以上的 0.3.x**（`engines.dsh` 为 `^0.3.0-rc.2`）。仍在使用 DSH 0.2.x 的请留在 [v1.0.3](https://github.com/caprimoon/dsh-plugin-sidebar-activity/releases/tag/v1.0.3)。

## 工作区状态

- 每个工作区文件夹行在标题右侧汇总其下会话状态，展开和收起都显示，可以同时出现转圈和圆点。加载环与会话行的运行圈一致，12px、一圈 1.5 秒。
- 转圈表示运行中，黄色暂停符号表示等待处理，绿点表示未读完成，红叉表示失败未读。已读状态由 DSH 同步，手动标为未读的会话也会出现。
- 已归档、空白和侧聊会话不参与汇总，运行中的子代理计入所属主会话。文件夹提示依赖 DSH 工作区树的 `data-row-key` 属性，宿主改结构后需要重新核对。

## 删除会话的入口

上游 [`@liuyu-f/dsh-plugin-session-cascade-delete`](https://github.com/liuyu-f/dsh-plugin-session-cascade-delete) 同时提供了三样东西：会话标题栏的删除按钮、侧边栏菜单项、以及 agent 工具 `session_delete`。功能完整，但入口偏多：界面上多一个破坏性按钮，模型也多一个能删会话的工具。

本插件保留删除引擎与侧边栏入口，去掉另外两个入口：

| | 上游 | 本插件 |
| --- | --- | --- |
| 会话标题栏删除按钮 | ✅ | ❌ |
| 侧边栏会话「…」→ 删除会话 | ✅ | ✅ |
| agent 工具 `session_delete` | ✅ | ❌ |
| 连带删除子代理会话 | ✅ | ✅ |
| 确认弹窗、运行中先停止、删完立刻从列表消失 | ✅ | ✅ |

## 安装

**UI（推荐）**：打开软件，点左上角「插件」→ 右上角「+ 添加插件」，输入：

```
github:caprimoon/dsh-plugin-sidebar-activity
```

**终端**（GitHub 安装）：

```sh
dsh plugin --profile desktop add github:caprimoon/dsh-plugin-sidebar-activity
# web 版把 desktop 换成 web

# 想锁定版本就带上 tag（升级可控）
dsh plugin --profile desktop add github:caprimoon/dsh-plugin-sidebar-activity#v1.1.0
```

**本地目录**（开发时）：

```sh
dsh plugin --profile desktop add /path/to/dsh-plugin-sidebar-activity
```

装好后刷新页面（客户端模块在页面加载时挂载）。换版本时先移除再装，已安装状态下直接再装会报 `ambiguous-install`：

```sh
dsh plugin --profile desktop remove @caprimoon/dsh-plugin-sidebar-activity
```

## 用法

在原工作区列表找到会话，点击「…」菜单中的「删除会话」。

- 菜单位置在「归档会话」之后（DSH 0.2.2+ 走原生 `ctx.contextMenus`；旧版走 legacy slot，排在 Archive 之前）。
- 点开是确认弹窗，显示会话标题与 id；会话正在运行时额外提示「删除会先停止任务」。
- 确认后该会话立刻从侧边栏和会话列表消失，不需要重启 DSH。
- 如果某一步清理没做完，弹窗不会直接关掉，而是把没做完的步骤列出来。

## 删掉了什么

一次删除会先停掉并释放运行中的 Agent 与会话，然后**先删它拥有的子代理会话（由深到浅）**，再清理该会话自己：会话日志目录 → 投影缓存（缓存行与磁盘文档）→ 工作区记账（所属工作区成员、归档、置顶）→ 通知界面移除对应行。

- **删除父会话时，它拥有的子代理会话会被一并删除**（最深者先删），否则这些子会话会留在磁盘上、父会话已不存在，既打不开也无法再成组删除。
- **分叉出来的会话（fork）是独立的**：删掉一个分叉不会碰到它来源的会话，也不会碰到兄弟分叉；但这个分叉自己拥有的子代理会话照常一并删除。
- 子代理归属看 DSH 自己记录它的那个会话：在 A 里创建子代理、再从 A 分叉出 B，删 B 对子代理没有影响，删 A 才会删它们。
- 子代理目录无法枚举时**不会**改按 header 猜测，而是放弃连带删除。没做完的清理不会假装完成：确认弹窗不会直接关掉，而是把没做完的步骤逐条列出来（日志已经删掉了，但工作区记账或子代理会话里可能还留着痕迹）。宁可让一条子会话残留下来（它会失去可用的父会话），也不误删不是子会话的会话。
- 父会话自己删失败、而子会话已经先删掉时，失败提示会写明「已有 N 个子代理会话被删除，无法恢复」，不会只说一句「删除失败」。

## 配置（可选）

本插件不导出 `Config` schema（设置页没有表单），需要时写在 profile 的 `cordis.patch.yml` 里：

```yaml
- id: sidebar-activity
  name: "@caprimoon/dsh-plugin-sidebar-activity"
  config:
    deleteSubagents: false # 默认 true：删父会话时连子代理会话一起删
    sessionsRoot: "" # 可选：覆盖会话日志根目录，默认 $DSH_HOME/sessions
```

设成 `deleteSubagents: false` 后，子代理会话会留在磁盘上（变成没有可用父会话的残留）。确认弹窗的文案仍会写「其子代理会话也会一并删除」——客户端读不到 Host 的这项配置，文案不会跟着变。

## 版本

| 版本 | 变更 |
| --- | --- |
| 1.2.0 | 工作区文件夹行显示运行、等待和未读状态，加载环与会话行的运行圈一致；仓库与包更名为 `sidebar-activity` |
| 1.1.0 | 适配 DSH 0.3.0-rc.2：`connection.requestRejection` 已被移除（它会让删除接口对每个请求都回 401），改为 `webServer.register` 的 `auth: 'required'` 准入 + 只接受 profile owner 的 peer；定位会话目录改用公开的 `sessionPersistence.stat()` → `snapshot.location`，私有 `locate()` 仅作回退 |
| 1.0.3 | 修 `package.json` 开头的 UTF-8 BOM：它会让从 GitHub 安装时 DSH 校验失败并报 `Cannot validate installed package … is not valid JSON` |
| 1.0.2 | 三处一致性修复：父会话删失败时，已删掉的子会话会立刻从界面移除，提示写明「已有 N 个被删除」；删的是当前打开的会话（或被级联的子会话）时清空主视图；弹窗文案统一（`Session ID`、运行中只提示一次、按钮写动作名、右上角 X 的 aria-label 用「关闭」） |
| 1.0.1 | 清理没做完时不再静默关窗：确认弹窗把没完成的步骤逐条列出（日志已删、记账可能残留）；运行中的提示补上「子代理会话也会一并删除」 |
| 1.0.0 | 首个版本：从 `@liuyu-f/dsh-plugin-session-cascade-delete` 1.0.9 精简而来，只保留侧边栏菜单入口 |

## 关于这个插件

上游链路：`@huanlin/dsh-plugin-session-delete`（[lsz-asd](https://github.com/lsz-asd/dsh-plugin-session-delete)）→ [`@liuyu-f/dsh-plugin-session-cascade-delete`](https://github.com/liuyu-f/dsh-plugin-session-cascade-delete)（子代理级联、分叉保护、活会话删除、id 两种拼写处理）→ 本插件（只留侧边栏入口）。

删除引擎的注释与不变量沿用上游，改动集中在入口与工具部分。

## License

MIT。上游版权见 [LICENSE](LICENSE)。
