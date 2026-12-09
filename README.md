# iDeviceQa

移动端自动化测试控制台：**在网页上写测试用例、跑测试、看结果。** 底层用 [agent-device](https://agent-device.dev/) 驱动 iOS / Android 模拟器与真机。

零依赖（只用 Node 内置模块），要求 Node ≥ 20。

## 快速开始

```bash
git clone https://github.com/myafer/iDeviceQa.git
cd iDeviceQa
cp config.example.json config.json
npm start
# 打开 http://127.0.0.1:4599
```

前提：本机装好 `agent-device`（`agent-device --version` 能跑）。

自测（用伪 CLI 桩，不需要真机）：

```bash
npm run selftest
```

## 界面（四视图工作台）

- **工作台**：
  - **左**：目录树用例库 + 搜索 + 多选批量跑 + 最近通过率状态点 + `🤖 生成`（一句话结合当前画面生成 `.ad` 脚本）
  - **中**：代码编辑器（行号旁 **▶ 单步执行**、`⌘/` 切换 `#` 注释、`⌘S` 保存即校验、快捷命令芯片、截图策略 / 录屏 / AI 自愈 / 环境预设 / **⚡ 矩阵并行跑**）
  - **右**：三标签页 —— **运行结果**（内嵌视频播放 + 点击步骤跳转视频时间点 + 关键步骤截图胶片与灯箱 + 实时日志流 + 导出离线 HTML 报告 + AI 修复建议一键应用）、**实时画面 & 录制**（完整控件树叠加框 + 拾取/录制双模式 + 无标签区域坐标点击）、**运行记录**（按天分组 + 单个/批量/清空删除）
- **自动运行**：定时巡检（间隔 / 每日）、Watch 监听（`flows/` 保存自动跑或本地 `.app`/`.apk` 构建包变更自动重装并跑）、AI 自愈模型配置、环境/账号预设（Profiles）、告警通知（飞书 / 钉钉 / 企业微信 / Slack / Webhook）
- **视觉对比**：任意两次运行的截图 **滑块对比** 与 **Canvas 像素差异高亮**
- **统计看板**：通过率 KPI、近期运行趋势图、用例稳定性与 Flaky 检测

## AI 自愈 + MCP Server

1. **运行时 AI 自愈**（`src/ai.mjs`）：在「自动运行 → AI 自愈配置」填入兼容 OpenAI 的 `baseUrl` / `model` / `apiKey`（或设置环境变量 `DEVICE_QA_AI_API_KEY`），步骤失败遇到更新弹窗/活动浮层时自动抓屏清理并重试；支持在 `.ad` 里直接写 `ai "..."` 与 `ai-assert "..."`。
2. **MCP Server + SKILL.md**（`src/mcp.mjs` + `SKILL.md`）：零依赖 stdio MCP，可挂载到 Claude Code / Cursor / Codex 等 Coding Agent：

```json
{
  "mcpServers": {
    "device-qa": {
      "command": "node",
      "args": ["/path/to/iDeviceQa/src/mcp.mjs"]
    }
  }
}
```

## 写与跑

1. 左侧「＋ 新建」输入路径，例如 `smoke/login.ad`
2. 中间写脚本，保存时会自动校验：挡 `--settle`、未知命令、缺 `close`；`--settle` 这类会让脚本解析失败的东西直接报红
3. 选中设备（默认「自动」，优先已启动的那台），点「运行当前用例」
4. 右侧看结果：每个用例的通过/失败、失败原因、截图链接、完整日志

## 配置

`config.json`，环境变量可覆盖：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `port` / `host` | `4599` / `127.0.0.1` | 监听地址，默认只本机可访问 |
| `token` | `null` | 设置后 `/api/*` 需要 `Authorization: Bearer <token>` |
| `agentDeviceBin` | `agent-device` | CLI 名或绝对路径（`AGENT_DEVICE_BIN` 可覆盖） |
| `engine` | `auto` | `auto` 启动时探测环境自动选 `test`/`steps` |
| `flowsDir` / `runsDir` | `flows` / `runs` | 用例目录、运行记录目录 |
| `maxRuns` | `100` | 保留多少次运行，超出按时间淘汰 |
| `defaultTimeoutMs` | `900000` | 单次运行看门狗 |
| `flowTimeoutMs` | `120000` | 单条流程时间预算 |
| `retries` / `platform` / `device` | `0` / `ios` / `null` | 默认运行参数 |

环境变量：`DEVICE_QA_PORT`、`DEVICE_QA_HOST`、`DEVICE_QA_TOKEN`、`AGENT_DEVICE_BIN`、`DEVICE_QA_CONFIG`、`DEVICE_QA_FORCE_PS_PROBE=ok|fail`（钉住引擎探测结果，排查用）。

## HTTP API

**用例**

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/flows` | 用例清单 |
| `GET /api/flows/:path` | 读用例内容 |
| `PUT /api/flows/:path` | 写用例（只允许 `.ad/.yaml/.yml`），返回校验结果 |
| `DELETE /api/flows/:path` | 删除用例 |
| `POST /api/flows/validate` | 只校验不落盘 |

**运行**

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/runs` | 提交运行（串行队列，返回 202） |
| `GET /api/runs?limit=&status=` | 运行列表 |
| `GET /api/runs/:id` | 详情（用例、产物、错误） |
| `GET /api/runs/:id/log?tail=` | CLI 原始输出（`?stream=stderr` 取错误流） |
| `GET /api/runs/:id/junit` | JUnit 报告 |
| `GET /api/runs/:id/artifacts/<path>` | 截图 / 视频 / trace |
| `POST /api/runs/:id/cancel` | 取消排队中或运行中 |

**其它**：`GET /healthz`、`GET /api/meta`、`GET /api/devices`、`GET /api/events`（SSE：`run:queued/started/passed/failed/error/canceled`）

提交运行的 body：

```json
{
  "flows": ["smoke/home.ad", "smoke"],
  "platform": "ios",
  "engine": "auto",
  "device": "iPhone 16 Pro",
  "retries": 0,
  "recordVideo": false,
  "flowTimeoutMs": 120000,
  "env": { "ACCOUNT": "qa01" },
  "callbackUrl": "https://ci.example.com/hooks/device-qa"
}
```

- `flows` 支持文件、目录（递归收集 `.ad/.yaml/.yml`）、目录内通配（`smoke/*`）；路径**相对 `flowsDir`**，不带 `flows/` 前缀。
- `env` 以 `-e KEY=VALUE` 传给 CLI，脚本里用 `${KEY}` 引用。
- `callbackUrl` 在结束（含失败/取消）时 POST 回推完整运行对象，超时 5s，失败静默。

## CI 集成

```bash
#!/usr/bin/env bash
set -euo pipefail

ID=$(curl -sS -X POST http://127.0.0.1:4599/api/runs \
  -H 'content-type: application/json' \
  -d '{"flows":["smoke"],"platform":"ios","device":"iPhone 16 Pro"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["run"]["id"])')

while :; do
  STATUS=$(curl -sS "http://127.0.0.1:4599/api/runs/$ID" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["run"]["status"])')
  case "$STATUS" in running|queued) sleep 5 ;; *) break ;; esac
done

curl -sS "http://127.0.0.1:4599/api/runs/$ID/junit" -o junit.xml
[ "$STATUS" = "passed" ] || { echo "运行失败：$STATUS"; exit 1; }
```

## 执行引擎

| 引擎 | 机制 | 适用 |
| --- | --- | --- |
| `test` | `agent-device test <flows> --json --reporter junit:…` | 官方套件：重试、录屏、分片、完整诊断报告 |
| `steps` | 解析 `.ad`，逐条命令调 CLI（复用共享 daemon） | `test` 起不来私有 daemon 的受限沙箱/容器 |

默认 `auto`：启动时探测 `ps`，能用就走 `test`，不能用自动降级 `steps`，并在 `/api/meta` 和页面上说明原因。**提交时还有一层兜底**：即使显式要 `test`，探测失败也会改用 `steps` 并记录原因（`request.engineRequested` / `engineNote`），不会白等 60 秒。

两个引擎都产出 JUnit，判定逻辑一致。`steps` 额外行为：执行到 `close` 前自动截图（`final-*.png`），失败截 `failure-*.png`，脚本没走到 `close` 会补一次收尾，避免会话占着设备。

## 写流程脚本

`.ad` 脚本，一行一个命令，选择器写在引号里：

```
open com.example.app
wait 'label="稍后再说" || label="学习"' 25000
press 'label="稍后再说" || label="学习"'
wait 'label="学习"' 15000
wait 'label="我的"' 5000
press 'label="我的"'
wait 'label="功能设置"' 8000
close
```

坑：

- **不要写 `--settle`**：它是 CLI 交互专用参数，脚本里会解析失败（保存时直接报红拦下）。
- **不能写 `#` 注释**，会被当成命令参数。
- **用 `||` 写备选选择器**处理不确定性（更新弹窗、活动浮层、多语言）。
- 断言用 `wait '<selector>' <ms>`，别用固定 scroll 距离。
- 首屏冷启动给 15–25s。
- 敏感输入用 `--text-stdin` + `--record-as`，别把明文写进脚本。

调试脚本最省事的方式是直接在工程里用 CLI 录：

```bash
agent-device open com.example.app --save-script=flows/smoke/home.ad
# 手动点一遍目标路径，然后
agent-device session save-script
```

## 已知限制

- **设备独占**：单 worker 串行。要并行就起多个实例、绑不同端口和目录。
- **`test` 引擎需要能调 `ps`**：受限沙箱/容器里私有 daemon 起不来，用 `steps`。
- **失败会占住设备**：`steps` 引擎已自动补 `close`；`test` 引擎下手动 `agent-device close`（在服务工作目录执行）。
- 鉴权只有 Bearer token，够内网用；要暴露到公网请自己加 TLS 和更强的鉴权。
- 真机需要签名与信任配置，服务侧不做处理，`open` 失败会原样回报。
