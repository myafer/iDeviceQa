# iDeviceQa

> 面向 iOS / Android 模拟器与真机的**项目级移动端自动化自测工作台 & MCP Server**。  
> 底层基于 [agent-device](https://agent-device.dev/)，零第三方 npm 依赖（仅使用 Node.js 内置模块，要求 Node ≥ 20）。

![iDeviceQa 实操演示](docs/screenshots/demo.gif)

> 🎬 [下载 / 查看高清 MP4 原版演示视频（1280×800 · 19s · 543 KB）](docs/screenshots/demo.mp4)

---

## 核心特性

- **项目维度全链路隔离**：通过顶栏项目切换弹窗管理多个 App 项目，每个项目独立隔离 **用例脚本目录、运行记录、统计看板、视觉对比、定时巡检/监听、环境预设、告警通知与项目经验记忆**。
- **三栏可拖拽工作台**：
  - **左栏（用例树）**：支持文件夹嵌套、拖拽移动、`⌘P` 快捷搜索、多选批量运行，以及一键唤起本机 Agent CLI（Claude Code / Codex / Qoder / Gemini）进行探索、生成与找茬；
  - **中栏（投屏 / 源码 / 分屏）**：内置实时投屏与控件拾取、`.ad` 脚本编辑器（支持 `#` 注释与 `⌘/`、`⌘S` 保存即校验、单步执行、防死坐标跨设备告警），平台/设备/环境预设与「⚡ 进阶」菜单（稳定性压测 ×3、多设备并行矩阵跑、固化 AI 缓存）；
  - **右栏（运行结果 / 运行记录）**：原生 H.264 录屏回放、关键步骤截图胶片与灯箱、实时彩色日志流、导出单文件离线 HTML 报告（含横向页面流转图 Screen Flow Map）、AI 复盘修脚本与一键应用补丁。
- **0-token 提速与自愈底盘**：
  - **0-token 弹窗白名单看门狗** & **条件弹窗快路径**：常见更新/广告/权限弹窗无需消耗大模型；
  - **AI 定位缓存 + 一键固化（Freeze）**：`ai "..."` 首次定位成功后自动落盘缓存，二次回放 0-token 命中，并可一键固化为确定性指令；
  - **动态数据漂移容错**（如 `数学(3/10)` → `数学(4/10)`）与 **iOS H5/WKWebView 极速返回**；
  - **多设备并行矩阵跑**：按设备维度自动分配独立 `--session`，多台模拟器/真机并行互不抢占。
- **双模式 MCP Server（Streamable HTTP & Stdio）**：直接挂载到 Claude Code / Cursor / Windsurf / Codex / Antigravity，让 AI 直接看屏、拾取控件树、执行单步、跑回归并维护 `.ad` 脚本。

---

## 界面预览

### 三栏可拖拽工作台
左侧项目用例树 + 中栏实时投屏 / `.ad` 源码 / 分屏对照 + 右栏关键步骤截图胶片与彩色日志流，三栏竖线均支持拖拽调宽。

![iDeviceQa 工作台](docs/screenshots/workbench.png)

### 项目列表弹窗 & 自我进化记忆
点击顶栏左侧项目按钮弹出项目列表，支持按项目隔离脚本与运行数据；右侧沉淀该 App 的弹窗白名单、操作坑点与 AI 自动学到的经验，支持一键去重提纯。

![项目列表与经验记忆](docs/screenshots/projects.png)

### 项目维度统计看板 & Flaky 检测
按当前项目聚合运行总数、整体通过率、平均耗时、近期趋势柱状图，并自动识别状态反复震荡的 Flaky 不稳定用例。

![统计看板与 Flaky 检测](docs/screenshots/stats.png)

### 设置中心 & MCP 一键接入
统一配置本机 AI Agent CLI 与默认模型、外部编辑器偏好、运行默认策略，并提供 Streamable HTTP / Stdio 双模式 MCP 配置一键复制与连通性测试。

![设置与 MCP 接入](docs/screenshots/settings.png)

---

## 快速开始

### 前置条件
- Node.js `>= 20`
- 本机已安装 [`agent-device`](https://agent-device.dev/)（`agent-device --version` 可正常输出）

### 启动服务

```bash
git clone https://github.com/myafer/iDeviceQa.git
cd iDeviceQa
cp config.example.json config.json
npm start
# 打开浏览器访问 http://127.0.0.1:4599
```

### 运行内置自测（无需真机，135 项断言）

```bash
npm run selftest
```

---

## 导航与核心视图

| 视图 | 说明 |
| --- | --- |
| **工作台** | 项目用例树 + 实时投屏 / `.ad` 源码 / 分屏 + 运行结果与历史记录（三栏竖线可拖拽调宽，双击恢复默认） |
| **自动运行** | 按项目管理的定时巡检（间隔 / 每日）、Watch 文件/构建包监听自动跑、环境/账号预设（敏感字段自动脱敏）与飞书/钉钉/企微/Slack/Webhook 告警通知 |
| **视觉对比** | 选取当前项目的任意两次带截图运行，支持 **滑块对比**、**像素差异高亮**（可忽略顶栏/底栏）与 **AI 语义 Diff** |
| **统计看板** | 当前项目的通过率 KPI、近期运行耗时与状态趋势、用例稳定性与 Flaky 检测 |
| **⚙ 设置（右上角）** | 本机 AI Agent CLI 与默认模型配置、外部编辑器设置、运行默认偏好、**MCP Server 接入（HTTP & Stdio）** |

---

## MCP Server 接入

在网页右上角 **⚙ 设置 → MCP Server 接入** 中可直接一键复制配置，支持两种方式：

### 方式一：Streamable HTTP（推荐，与网页看板实时同步）

```json
{
  "mcpServers": {
    "device-qa": {
      "url": "http://127.0.0.1:4599/mcp"
    }
  }
}
```

### 方式二：Stdio（无需常驻网页）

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

配套测试 SOP 见 [SKILL.md](SKILL.md)，已暴露 7 个工具：`qa_list_devices`、`qa_list_flows`、`qa_read_flow`、`qa_save_flow`、`qa_run_flow`、`qa_inspect`、`qa_act`。

---

## `.ad` 脚本编写规范

每行一条命令，支持 `#` 注释、`||` 备选选择器、`${VAR}` 环境变量、子流程 `include` 与自然语言步骤：

```bash
# 示例：登录与个人中心冒烟验证
open com.example.app --relaunch
wait 'label="稍后再说" || label="首页"' 15000
press 'label="我的"'
wait 'label="登录 / 注册"' 10000
press 'label="登录 / 注册"'
fill 'label="请输入手机号"' "${TEST_PHONE}" --delay-ms 80
press 'label="立即登录"'
ai-assert "已成功登录并进入个人中心，显示用户昵称与订单入口"
screenshot
close
```

常用技巧与避坑：
- **支持 `#` 注释**（编辑器内 `⌘/` 一键切换注释）。
- **不要写 `--settle`**：它是交互式 CLI 参数，脚本保存时会自动校验拦截。
- **优先语义选择器**：尽量用 `label="..."` / `id="..."` 与 `||` 备选选择器；硬编码像素坐标会在保存时触发跨设备告警。
- **自然语言步骤**：支持 `ai "<意图>"`（首次执行后自动缓存定位，支持工作台一键固化为确定性指令）和 `ai-assert "<视觉断言>"`。
- **等待消失**：`wait absent 'label="加载中..."' 15000` 可等待 loading 提示消失。
- **首屏冷启动**：`wait` 建议给 `15000`–`25000` ms。

---

## 配置说明

参考 [config.example.json](config.example.json) 复制为 `config.json`（已被 `.gitignore` 忽略，避免密钥入库），所有字段均可通过环境变量覆盖：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `port` / `host` | `4599` / `127.0.0.1` | 监听地址（`0.0.0.0` 可开放局域网访问） |
| `token` | `null` | 配置后 `/api/*` 需携带 `Authorization: Bearer <token>` |
| `agentDeviceBin` | `agent-device` | CLI 命令名或绝对路径 |
| `engine` | `auto` | `auto` / `steps` / `test`（受限环境自动降级为 `steps`） |
| `flowsDir` / `runsDir` | `flows` / `runs` | 用例目录与运行记录目录 |
| `maxRuns` / `maxRunsDiskMB` | `100` / `2048` | 历史运行数量与磁盘配额上限，自动按时间淘汰 |
| `platform` / `device` | `ios` / `null` | 默认目标平台与设备 |
| `ai.enabled` / `baseUrl` / `apiKey` / `model` | `false` / OpenAI 兼容 | 运行时 AI 自愈与 `ai` / `ai-assert` 视觉模型配置 |

常用环境变量：`DEVICE_QA_PORT`、`DEVICE_QA_HOST`、`DEVICE_QA_TOKEN`、`AGENT_DEVICE_BIN`、`DEVICE_QA_CONFIG`、`DEVICE_QA_AI_API_KEY`、`DEVICE_QA_AI_BASE_URL`、`DEVICE_QA_AI_MODEL`。

---

## 常用 HTTP API

| 分类 | 方法与路径 | 说明 |
| --- | --- | --- |
| **项目** | `GET/POST /api/projects`、`PUT/DELETE /api/projects/:id` | 项目管理（含每项目 `runStats`、进化记忆与 0-token 弹窗规则） |
| **用例** | `GET /api/flows`、`GET/PUT/DELETE /api/flows/:path` | 用例列表、读写（写时自动校验）与删除 |
| **运行** | `POST /api/runs`、`POST /api/runs/matrix` | 提交单设备运行 / 多设备并行矩阵跑（返回 `202`） |
| **记录** | `GET /api/runs?projectId=&status=`、`DELETE /api/runs?projectId=` | 按项目查询或清空运行记录 |
| **报告** | `GET /api/runs/:id/junit`、`GET /api/runs/:id/report.html`、`GET /api/runs/:id/log` | 导出 JUnit XML、单文件离线 HTML 报告与原始日志 |
| **统计** | `GET /api/stats?projectId=`、`GET /api/stats/lines?flow=` | 项目维度通过率趋势、Flaky 检测与行级稳定性画像 |
| **自动运行** | `GET/POST /api/schedules`、`GET/POST /api/watches` | 按项目维度管理定时巡检与监听规则 |
| **投屏与拾取** | `POST /api/inspector/capture`、`POST /api/inspector/action`、`GET /api/device/stream` | 截屏+控件树、单步执行与 MJPEG 实时投屏流 |
| **健康与事件** | `GET /healthz`、`GET /readyz`、`GET /api/events` | 存活/就绪探针与 SSE 实时事件流 |

### CI 集成示例

```bash
#!/usr/bin/env bash
set -euo pipefail

ID=$(curl -sS -X POST http://127.0.0.1:4599/api/runs \
  -H 'content-type: application/json' \
  -d '{"flows":["examples/demo.ad"],"platform":"ios","device":"iPhone 16 Pro"}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["run"]["id"])')

while :; do
  STATUS=$(curl -sS "http://127.0.0.1:4599/api/runs/$ID" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["run"]["status"])')
  case "$STATUS" in running|queued) sleep 5 ;; *) break ;; esac
done

curl -sS "http://127.0.0.1:4599/api/runs/$ID/junit" -o junit.xml
curl -sS "http://127.0.0.1:4599/api/runs/$ID/report.html" -o report.html
[ "$STATUS" = "passed" ] || { echo "运行失败：$STATUS"; exit 1; }
```
