# agy-dsh-pilot

**零依赖、安装即用的总指挥桥接插件与 MCP Server**——让 **Antigravity、Claude Code、Codex** 直接把你本机的 **DeepSeek Harness (DSH) Desktop** 作为「一级可视子智能体」来指挥、调度与审计。

[English](./README.en.md)

---

## 为什么做 agy-dsh-pilot？

在复杂工程或量化策略研发中，把架构规划、需求拆解和最终审计留在主代理（Antigravity / Claude Code / Codex），把大量读文件、编码、跑回测、改报错的重活交给本机 DSH Desktop 中的多渠道模型，既能大幅节省主代理高阶额度，又能让你在 **DSH Desktop 原生对话框中全程实时围观、随时插话**。

`agy-dsh-pilot` 围绕「**总指挥 + 可视化执行**」从零独立设计，核心解决 4 个实战痛点：

1. **零外部依赖，跨平台开箱即用**：仅使用 Node.js 22+ 原生模块，Windows / macOS / Linux 行为完全一致，不依赖系统网络端口转发。
2. **先探活再派单 (`pilot_probe_models`)**：直接经 DSH 宿主 `ctx.llm.stream` 并发探活候选模型（拿到首字即断流省 Token，不产生任何垃圾会话），自动排除无额度、404、鉴权失效、限流渠道，并按首字延迟（TTFT）由快到慢排序。
3. **跨渠道 `high+` 思考等级智能对齐**：派单传入 `reasoning_effort: "high+"`，自动按目标模型支持的最高深度思考档位映射（`max` → `ultra` → `xhigh` → `extra_high` → `high` → `on`，无思考档位自动豁免），不再因为各渠道命名不同而报错。
4. **任务中途断额/限流原地自动换模型续跑 (`fallback_models`)**：主模型跑到一半撞上额度耗尽、429 限流或 503 故障时，插件会在**同一个 DSH Desktop 对话框**里原地切换到下一个备用模型（自动继承对齐 `high+` 思考档位）并无缝续跑，保留完整上下文与工作区进度，并把 `model_switches` 切换记录交回主代理审计。用户手动中止（`user_aborted`）绝不误触发续跑。

---

## 架构一览

```mermaid
flowchart LR
    U[你：在 DSH Desktop 原生窗口实时围观/插话] -.实时同步.-> DSH
    C[主代理：Antigravity / Claude Code / Codex] <-->|Stdio MCP 10 个 pilot_* 工具| M[agy-dsh-pilot MCP Server]
    M <-->|127.0.0.1 随机端口 + 256-bit Bearer Token| P[agy-dsh-pilot DSH 插件]
    P <-->|直接驱动宿主 ctx.* 服务| DSH[DeepSeek Harness Desktop]
```

---

## 环境要求

- **DeepSeek Harness Desktop** `>= 0.2.1`（已打开并配置好你的任意模型渠道）
- **Node.js** `>= 22.0.0`
- 任意支持的 MCP 客户端：**Antigravity** / **Claude Code** / **Codex**

---

## 极简安装（2 步即用）

### 方式 A：DSH 桌面端一键添加（推荐）

1. 打开 **DeepSeek Harness Desktop** $\rightarrow$ 进入 **插件（Plugins）** $\rightarrow$ 点击 **添加插件（Add plugin）**：
   - 输入本仓库地址（`github:dox0633/agy-dsh-pilot`，或粘贴你克隆到本地的仓库根目录路径）；
   - 点击 **安装（Install）** 并 **立即启用（Enable）**。
   - 启用后，插件会自动探测本机已安装的 Antigravity / Claude Code / Codex 并完成 MCP 注册（写前自动生成 `.bak-agy-dsh-pilot` 备份，不改动你原有其他 MCP 配置）。
2. **重启一次 Antigravity**（Claude Code / Codex 新开一个对话即可生效）。

### 方式 B：命令行克隆 + 手动注册

```bash
git clone https://github.com/dox0633/agy-dsh-pilot.git
cd agy-dsh-pilot

# 1) 自动注册 MCP 到本机已安装的 Antigravity / Claude Code / Codex
npm run setup

# 2) 打开 DSH Desktop → 插件 → 添加插件 → 粘贴刚才克隆的 agy-dsh-pilot 目录路径并启用
# 3) 验证连通状态
npm run doctor
```

> 卸载也很干净：在 DSH 插件页卸载 `agy-dsh-pilot`，并在终端执行 `npm run remove` 即可精准移除 MCP 条目，不留残留配置。

---

## 对话触发示例

安装完成后，在 **Antigravity / Claude Code / Codex** 对话框里直接用自然语言指挥即可：

- **探活选最强模型 + 派发带容灾的任务**：
  > “先用 `pilot_probe_models` 测一下我 DSH 里哪几个模型有额度且响应最快，选最快的配好 `fallback_models` 备用链并开启 `high+` 思考，在 DSH 创建工作区 `~/projects/demo-app` 开发一个带单元测试的 CLI 工具，你负责验收。”
- **运行中途实时插话**：
  > “给 DSH 正在跑的会话用 `steer` 插句话：把导出格式改成 JSON 并补充边界用例。”
- **零轮询省额度等待**：
  > `pilot_dispatch` 返回的 `wait_command` 可作为后台命令静默等待任务结束自动唤醒主代理，等待期间零轮询消耗。

---

## 内置 10 个原生 MCP 工具 (`pilot_*`)

| 工具名 | 作用 |
| :--- | :--- |
| `pilot_health` | 检查 DSH 桌面端插件连通状态、版本、运行 PID 与特性 |
| `pilot_list_workspaces` | 列出 DSH 桌面端侧边栏全部已注册工作区 |
| `pilot_ensure_workspace` | 自动创建（可选新建目录）并注册/命名 DSH 桌面端工作区 |
| `pilot_list_models` | 枚举客户机 DSH 中配置的所有渠道模型与思考档位 |
| `pilot_probe_models` | 并发无会话探活候选模型，识别故障类型并按首字延迟排序推荐 |
| `pilot_dispatch` | 向 DSH 桌面端派发任务/续聊/实时 `steer` 插话，支持 `high+` 对齐、`fallback_models` 自动换模型续跑与 `checks` 本地验收命令 |
| `pilot_wait` | 等待任务完成或人工审批，返回最终回复、`model_switches` 审计与改动文件/测试证据 |
| `pilot_status` | 非阻塞查看运行状态、当前模型、切换记录与近期事件 |
| `pilot_read_session` | 读取目标会话最近消息与工具调用记录 |
| `pilot_cancel` | 安全中止运行或会话，并清空备用队列防止误续跑 |

---

## 安全与隐私说明

- **完全本地运行**：插件 HTTP 服务严格绑定 `127.0.0.1` 随机空闲端口，不向局域网或公网暴露。
- **每次启动随机鉴权**：启动时生成 256-bit 随机 Bearer Token 写入 `~/.agy-dsh-pilot/runtime.json`（`0600` 权限），退出时自动清除；所有接口强制校验 Token。
- **不接触任何用户凭证**：不读取、不复制、不存储你的模型 API Key 或账号密码，所有推理完全复用客户机 DSH Desktop 自身已配置的模型通道与沙箱策略。

---

## 环境变量（可选）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `AGY_DSH_PILOT_HOME` | `~/.agy-dsh-pilot` | 运行时状态文件、任务快照与证据链存储目录 |
| `AGY_DSH_PILOT_PORT` | `0`（自动随机空闲端口） | 指定本机 `127.0.0.1` 监听端口 |
| `AGY_DSH_PILOT_AUTO_SETUP` | `1` | 设为 `0` 可关闭插件启动时的自动 MCP 注册 |

---

## 开发与测试

```bash
npm test
```

## License

[MIT](./LICENSE)
