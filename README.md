# 小程序成长计划 AI 额度 → OpenAI 兼容网关（实现指南）

> **⚠️ 敏感点：上下文限制（先看这一条再决定要不要用）**
>
> 模型本身是 1M token 上下文（`deepseek-v4.1-flash` = DeepSeek-V4.1-Flash-1214），但**本网关默认按估算 `MAX_INPUT_TOKENS = 512000` token 截断**（实测的「残血稳妥档」），并不是把 1M 全量送进去：
>
> - 估算规则：中文 ≈ 1 token/字，英文/代码 ≈ 0.3 token/字符；`tools` 定义的 token 先从预算里扣
> - 另有硬上限：`MAX_TOTAL_CHARS = 4500000` 字符、最多 1000 条消息；请求体实测约 6MB 可过、8MB 被 HTTP 406 拒；云函数超时 900s（SCF 上限）
> - 裁剪顺序：system 全部保留 + 首条 user 必留，其余从最新往回装；超预算时丢弃的是较早的中间消息（不是只取前 N 条）
> - 实例：600K token 的会话会被裁到约 510K，首条任务仍保留、回答正确；实测 85 万 token 一次约 15.5s、512K 连续两次 10.4s / 51.7s
> - 想用更长上下文：自行调大 `MAX_INPUT_TOKENS`（改一个常量即可），但越长越接近超时与请求体上限，自己权衡
>
> **长 agent 会话、整仓库读入、多轮工具循环动辄几十万 token，先评估截断会不会丢掉关键消息，再决定要不要上这套网关。**

> 写给要复刻这套方案的人 / Agent：先看第 1 节准备资源，再按第 4 节一步步做。
> 文中 `<envId>`、`<默认网关域名>`、`<你的域名>`、`<CLOUDBASE_APIKEY>`、`<PROXY_API_KEY>` 都是占位符，执行时替换成真实值。
>
> 执行顺序：1 准备（缺什么先补；没有 MCP 就先按 1.4 装 `tcb` 并登录）→ 4.2 建集合 → 4.3 部署 `getUserToken` → 4.4 部署 `aiProxyHttp` → 4.5 默认网关域名建路由（不用买域名）→ 4.6.1 开发者工具自动化拿凭证 → 6 逐条验证。

## 1. 需要准备什么

### 1.1 必须项

| # | 需要 | 说明 | 从哪拿 |
| --- | --- | --- | --- |
| 1 | 微信小程序（AppID） | 已报名「小程序成长计划」（微信公众平台 → 行业能力 → 小程序成长计划），并开通/绑定了云开发环境 | 微信公众平台 |
| 2 | 云开发环境 `<envId>` | 个人版即可；成长计划资源包（10 亿 Token / 10 万张生图）会发到这个环境 | 微信开发者工具 → 云开发 → 环境 ID（形如 `your-env-id`） |
| 3 | 微信开发者工具 | 已登录；能打开小程序项目并运行模拟器（部署云函数、跑一次小程序拿用户凭证都靠它） | 官网下载 |
| 4 | 云开发 API Key `<CLOUDBASE_APIKEY>` | 服务端 SDK 用的 API Key（读数据库、调 AI）。可让 agent 用 MCP `manageAppAuth(action:"createApiKey", keyType:"api_key")` 自动签发 | 云开发控制台 → 环境配置 → API Key → 新建（类型 api_key，永不过期） |
| 5 | 网关域名（不用自己买） | 云开发 HTTP 访问服务自带默认网关域名（形如 `<envId>-<随机>.<region>.app.tcloudbase.com`）：**不用买域名、不用备案、不用证书**；绑自有域名是可选（见 4.5） | 自动生成 |
| 6 | 对外服务 Key `<PROXY_API_KEY>` | 给客户端用的 API Key，自己定：`ls_` + 48 位随机 hex | 自己生成 |
| 7 | 运行环境 | 云函数运行时 Nodejs20.19；本地有 Node.js ≥ 18 和 Python 3 用于打包 | — |
| 8 | 部署工具链 | CloudBase MCP（宿主支持就用）或 tcb CLI（`npm i -g @cloudbase/cli` + `tcb login`），二选一；命令见 1.4 | 宿主 / npm |

### 1.2 可选

- 自有域名 + HTTPS 证书：只有想用自己域名才需要（云开发「HTTP 访问服务」绑域名，已备案 + 证书）；用默认网关域名就不用做（见 4.5）
- 外部客户端：任何 OpenAI 兼容的客户端 / Agent（dsh、magpie、OpenAI SDK 等）
- curl / node 用来验证

### 1.3 不需要

- 不需要服务器、公网 IP、数据库实例（云开发自带）
- 不需要买域名 / 备案 / SSL 证书：tcb 默认网关域名直接可用
- 不要开资源点套餐 / 按量计费：这套方案只吃成长计划额度，套餐不开就没有「回退计费」的风险

### 1.4 工具链：agent 怎么操作云开发（MCP / tcb CLI / 控制台）

先确认 `<envId>`（`tcb env list` 或 MCP `queryEnv`）。三条路按优先级：**CloudBase MCP → tcb CLI → 控制台**，走哪条结果都一样。

#### A. CloudBase MCP（宿主有工具就优先用）

项目根 `.mcp.json` 配置（没有就新建）：

```json
{
  "mcpServers": {
    "cloudbase-remote": { "type": "http", "url": "https://tcb-api.cloud.tencent.com/mcp/v1" },
    "cloudbase-local": {
      "command": "npx",
      "args": ["-y", "@cloudbase/npm-launcher@1.3.0", "@cloudbase/cloudbase-mcp@latest"]
    }
  }
}
```

- `cloudbase-remote`：国内站远程 MCP（国际站域名 `tcb-api.tencentcloud.com`），不装依赖；**远程服务读不到你本机目录**，代码要用两段式 zip 上传。
- `cloudbase-local`：本地 MCP（Node ≥ 18.15），能读本地目录，可直接传 `functionRootPath`。
- 首次未授权：工具会返回登录链接或提示，让用户在浏览器完成；或先在终端 `tcb login`。
- 工具名在不同宿主里带前缀（如 `mcp__cloudbase-remote__manageFunctions`）；不确定就 `tool_search` 搜 `cloudbase`。

本方案用到的工具：

| 要做的事 | 工具（cloudbase-remote） | 关键 action / 参数 |
| --- | --- | --- |
| 查环境 | `queryEnv` | `action:"info"` / `action:"list"` |
| 建集合 | `writeNoSqlDatabaseStructure` | `action:"createCollection"`，集合名 `ai_gateway_token` |
| 读写文档 | `writeNoSqlDatabaseContent` | `ai_gateway_token/current`（验证/手工兜底用；正常由 `getUserToken` 写入） |
| 取代码包上传地址 | `queryFunctions` | `action:"getFunctionUploadUrl"`，`functionName` → 返回 `uploadUrl`、`uploadHeaders:[{Key,Value}]`、`tempCosObjectName`、`cosBucketRegion`（300 秒内有效） |
| 更新代码（两段式阶段 B） | `manageFunctions` | `action:"updateFunctionCode"`，`functionName`，`code:{ tempCosObjectName }`，`func:{ name, type, runtime, timeout, memorySize, installDependency:false }` |
| 更新配置 / 环境变量 | `manageFunctions` | `action:"updateFunctionConfig"`，`timeout`、`memorySize`、`envVariables:{...}`（合并，未传的变量保留） |
| 本地目录直接部署（仅本地 MCP） | `manageFunctions` | `action:"updateFunctionCode"`，`functionRootPath:"<绝对路径>/cloudfunctions"`（父目录，不是函数子目录） |
| 函数类型参数 | — | HTTP：`type:"HTTP"`、`runtime:"Nodejs20.19"`、`timeout:900`、`memorySize:512`；Event：`handler:"index.main"`、`timeout:10`、`memorySize:256` |
| 查函数 / 执行日志 | `queryFunctions` | `action:"listFunctions"` / `listFunctionLogs`（`startTime`/`endTime` 北京时间 `YYYY-MM-DD HH:mm:ss`，跨度 ≤ 1 天） |
| 网关路由 / 域名 | `manageGateway` / `queryGateway` | `createRoute`：`upstreamResourceType:"WEB_SCF"`、`targetName:"aiProxyHttp"`、`path:"/api"`、`auth:false`、`enablePathTransmission:true`、`enableSafeDomain:false`；**不传 `domain` = 默认网关域名（推荐，不用买域名）**，返回 `accessUrl`；`listRoutes` 核对；自有域名才用 `bindCustomDomain`（可选） |
| 云开发日志（含大模型访问日志） | `queryLogs` | `action:"searchLogs"`，`service:"tcb"`，`queryString:"module:llm AND logType:accesslog"` |
| 任意云 API | `callCloudApi` | 例：`DescribeEnvPostpayPackage`（成长计划余量）、`DescribeManagedAIModelList`（模型清单） |

两段式上传里 MCP 不会替你 PUT 文件，手动一步：

```powershell
curl.exe -s -o NUL -w "%{http_code}" -X PUT --upload-file <zip路径> `
  -H "<uploadHeaders[0].Key>: <uploadHeaders[0].Value>" "<uploadUrl>"
```

返回 200 后再调 `manageFunctions(action:"updateFunctionCode", ...)`。`uploadUrl` 和授权头是一次性凭据（默认 300 秒失效），不要写进日志或仓库。

#### B. tcb CLI（MCP 不可用时的兜底，CI/脚本也用它）

```bash
npm i -g @cloudbase/cli          # 本机实测 3.6.2；≥3.10 的路由/域名命令改叫 tcb gateway

# 登录（三选一）
tcb login                                                  # 浏览器/设备授权（交互）
tcb login --apiKeyId <SecretId> --apiKey <SecretKey>      # 腾讯云 API 密钥（非交互）
tcb login --cloudbase-api-key <CLOUDBASE_APIKEY> -e <envId>   # 环境 API Key
tcb config set isIntl false      # 国内站 false；国际站 true（选错站点 = invalid token / env not found）

# 环境
tcb env list
tcb env use <envId>

# 首次部署（--runtime 只对首次生效；函数已存在加 --force 覆盖）
tcb fn deploy getUserToken --dir cloudfunctions/getUserToken --runtime Nodejs20.19
tcb fn deploy aiProxyHttp --httpFn --dir cloudfunctions/aiProxyHttp --runtime Nodejs20.19

# 之后只更新代码
tcb fn code update getUserToken --dir cloudfunctions/getUserToken
tcb fn code update aiProxyHttp  --dir cloudfunctions/aiProxyHttp

# 只改配置：timeout / memorySize / envVariables 写进 cloudbaserc.json 的 functions[]，然后
tcb config update fn aiProxyHttp
tcb fn detail aiProxyHttp        # 确认生效

# 看日志（CLS 语法）
tcb logs search --query 'function_name:"aiProxyHttp"' --timeRange 30m

# HTTP 访问服务：默认网关域名（推荐，不用买域名）
# 方式 1：首次部署时加 --path /api，自动建默认域名路由
tcb fn deploy aiProxyHttp --httpFn --dir cloudfunctions/aiProxyHttp --runtime Nodejs20.19 --path /api
# 方式 2（3.6.x）：routes add；domain 填默认网关域名（从 createRoute 返回的 accessUrl 取；MCP 更省事）
tcb routes add -e <envId> --data '{"domain":"<默认网关域名>","routes":[{"path":"/api","upstreamResourceType":"WEB_SCF","upstreamResourceName":"aiProxyHttp","enableAuth":false,"enableSafeDomain":false,"enablePathTransmission":true}]}'
tcb routes list -e <envId> --filter "Domain=<默认网关域名>"
# 只有绑自有域名才需要（可选）：
tcb domains add <你的域名> --certid <腾讯云SSL证书ID> -e <envId>
tcb domains ls -e <envId>
tcb <cmd> --help                 # 参数拿不准先看 help
```

- 没登录时 `tcb env list` 会报 `No valid identity information, please use cloudbase login to login` → 先 `tcb login`。
- `tcb fn invoke getUserToken` 没有小程序身份 → 返回 `{ok:false, message:"仅小程序来源可获取用户凭证"}`，是预期行为，不是 bug。拿凭证必须打开小程序（见 4.6 / 4.6.1）。
- ≥ 3.10 的 CLI：`tcb routes` / `tcb domains` 旧命令仍能用但会告警，改名 `tcb gateway route` / `tcb gateway domain`（4.0 移除）。
- `cloudbaserc.json` 最小示例（`tcb fn deploy` 会自动应用 `envId` 与 `functions[].timeout/memorySize/description/envVariables`）：

```json
{
  "envId": "<envId>",
  "functionRoot": "./cloudfunctions",
  "functions": [
    { "name": "getUserToken", "runtime": "Nodejs20.19", "handler": "index.main", "timeout": 10, "memorySize": 256 },
    { "name": "aiProxyHttp", "runtime": "Nodejs20.19", "timeout": 300, "memorySize": 512,
      "envVariables": { "TCB_ENV": "<envId>", "CLOUDBASE_APIKEY": "<云开发 API Key>", "PROXY_API_KEY": "<对外服务 Key>" } }
  ]
}
```

（`cloudbaserc.json` 若写入密钥就不要提交 git，用 `.gitignore` 排除；或者只写非敏感字段，密钥用 MCP / 控制台补。）

#### C. 控制台

`https://tcb.cloud.tencent.com/dev?envId=<envId>` → 云函数 / 数据库 / HTTP 访问服务，按第 4 节手工点。不想装 CLI / MCP 时走这条。

#### D. CloudBase 规则 / skill

- 项目里带 `rules/`（CloudBase AI ToolKit 的规则投影）时先读对应规则：
  - `rules/cloudbase-cli/rule.md`（CLI 总入口；细节在 `rules/cloudbase-cli/references/{core,functions,access,nosql,logs}.md`）
  - `rules/cloudbase-mcp/rule.md`（MCP 连接与排错）
  - `rules/cloud-functions/rule.md`（Event / HTTP 函数写法与部署）
  - `rules/cloudbase-platform/rule.md`（总则：变更安全、部署闸门）
  - `rules/miniprogram-development/rule.md`、`rules/no-sql-wx-mp-sdk/rule.md`（小程序端）
  - `rules/ai-model-cloudbase/rule.md`、`rules/ai-model-nodejs/rule.md`（模型 SDK）
  - `AGENTS.md` 开头的路由表（MCP + CLI 约定）
- 宿主支持 skill 的话，skill 名就是目录名：`cloudbase-cli`、`cloudbase-mcp`、`cloud-functions`、`cloudbase-platform`、`miniprogram-development` 等（有的宿主认 `.codebuddy/skills/` 或 `.claude/skills/`）。
- 项目里没有 rules、宿主也没装这些 skill：照 1.4 的命令做即可；完整规则集在 GitHub `TencentCloudBase/CloudBase-AI-ToolKit`。

### 1.5 全流程：用户做什么 vs agent 做什么

**用户只需要 4 步**（都在同一台装了微信开发者工具的电脑上）：

1. 注册微信小程序（拿 AppID），在微信公众平台报名「小程序成长计划」；
2. 在微信开发者工具里登录、开通云开发（试用 / 个人版环境都行），把 `<envId>` 给 agent；
3. 同意 tcb 登录：agent 跑 `tcb login` 后把链接/二维码给你，你在浏览器确认一次；
4. 在微信开发者工具「设置 → 安全设置 → 服务端口」确认为开启（首次用 IDE 可能要扫码登录）。

**agent 做剩下全部**：

1. `tcb login`（用户确认）→ `tcb env list` / `tcb env use <envId>`（或 MCP `queryEnv`）
2. 用 MCP `manageAppAuth(action:"createApiKey", keyType:"api_key")` 签发 `<CLOUDBASE_APIKEY>`（或让用户控制台手工建）
3. 建集合 `ai_gateway_token`（4.2）
4. 部署 `getUserToken`、`aiProxyHttp`（4.3–4.4、5）
5. 默认网关域名建 `/api` 路由 → 得到 `https://<默认网关域名>/api`（4.5；不买域名、不备案、不配证书）
6. 用 `cli.bat auto --project <项目> --auto-port 9420` 打开开发者工具自动化 → `mp.evaluate` 调 `getUserToken({save:true})`，token 落库（4.6.1）
7. 生成 `<PROXY_API_KEY>`（`ls_` + 48 位 hex）写进 `aiProxyHttp` 环境变量 → 自测（第 6 节）→ 把 **Base URL `https://<默认网关域名>/api/v1` + API Key** 交给用户

---

## 2. 最终效果

| 项 | 值 |
| --- | --- |
| Base URL | `https://<默认网关域名>/api/v1`（例：`https://<envId>-<随机>.ap-shanghai.app.tcloudbase.com/api/v1`；默认网关域名 = 4.5 建路由返回的 `accessUrl` 的 host） |
| API Key | `<PROXY_API_KEY>`（或小程序用户 JWT） |
| 模型 | `deepseek-v4.1-flash`（默认）、`hy4-flash`、`hy4`、`hy4-preview`；生图 `hy-image-v3.5-preview` |
| 上下文 | 模型上限 1M token；本网关默认按估算 `MAX_INPUT_TOKENS = 512000` token 截断（残血稳妥档，详见开头提示与 4.4） |

端点：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/v1/models` | 模型列表（OpenAI 格式） |
| POST | `/v1/chat/completions` | 文本；`stream: true` 返回 SSE |
| POST | `/v1/images/generations` | 生图 |

特性：

- OpenAI 格式请求/响应，真实 HTTP 状态码（400/401/404/405/500/502/503）
- SSE：`data: {...chat.completion.chunk...}` → 最后一块带 `finish_reason` + `usage` → `data: [DONE]`
- tool calling：`tools` / `tool_choice` 透传；返回 `tool_calls`（流式为 `delta.tool_calls` 分片）；支持回填 `role:"tool"` 消息
- 错误体：`{"error":{"message","type","param","code"}}`

---

## 3. 原理与硬约束（先读，不然会白折腾）

1. **成长计划只认三类来源**（截至 2026-12 的平台规则）：小程序基础库、小程序调用云函数 / 云托管、云开发控制台。
   其它来源（服务端 API Key、Web 登录用户、云函数角色身份）一律拒绝：
   `AI_CHANNEL_NOT_ALLOWED`（「小程序成长计划仅支持小程序 SDK 和云开发 SDK 调用」）。
2. **必须带「小程序用户身份」的 access token**：在云函数里 `tcb.init({ env, user: { event: { tcbContext: { accessToken } } } })`（或 wx-server-sdk 的 `cloud.createNewInstance({ user: { event, context } })`）。
   SDK 版本：`@cloudbase/node-sdk` ≥ 3.19.0（用 3.20.0），`wx-server-sdk` ≥ 4.0.3。
3. **token 只能从小程序调用上下文拿**：小程序 `wx.cloud.callFunction` 时平台注入 `context.extendedContext.accessToken`。所以必须让小程序真的跑一次。
4. **分组用 `cloudbase`**：成长计划生文模型 `hy4-flash` / `hy4` / `deepseek-v4.1-flash` / `hy4-preview`、生图 `hy-image-v3.5-preview` 都在这个分组；允许来源**无需在控制台启用模型**。旧分组 `hunyuan-exp` 会路由到已下线的 hy3，只做兜底；**不要回退套餐分组**。
5. **凭证 24 小时过期**（JWT 的 `exp`）；过期后让小程序再跑一次即可（打开小程序 / 开发者工具模拟器）。

链路：

```
小程序打开（开发者工具模拟器 / 手机）
   └─ wx.cloud.callFunction('getUserToken')
        平台注入用户 access token → 写入数据库 ai_gateway_token/current
客户端 ── X-Api-Key: <PROXY_API_KEY> ──> 网关 https://<默认网关域名>/api/v1/...
   └─ aiProxyHttp 读数据库最新 token
        tcb.init({ env, user: { event: { tcbContext: { accessToken } } } })
        app.ai().createModel('cloudbase').generateText / streamText
   └─ 平台按「小程序调用云函数」来源结算成长计划额度
```

---

## 4. 实现步骤

### 4.0 目录（本仓库已带可直接用的代码）

本仓库附带以下已脱敏文件，直接拷走即可：

```
cloudfunctions/
  getUserToken/          # Event 云函数：发放 + 存用户凭证
    index.js  package.json
  aiProxyHttp/           # HTTP 云函数：OpenAI 网关（SSE + tool calling）
    index.js  package.json  scf_bootstrap
miniprogram/
  utils/user-token.js    # 小程序端：取/缓存用户凭证（app.js 片段见 4.6）
```

部署前给两个云函数各补 `node_modules/`（见第 5 节、第 7 节坑 1），并按 4.6 把 `app.js` 的几行加上。数据库集合：`ai_gateway_token`（文档 `current`）。

### 4.1 云开发初始化（小程序端）

`miniprogram/app.js`：

```js
wx.cloud.init({ env: '<envId>', traceUser: true });
```

### 4.2 数据库

云开发控制台 → 数据库 → 新建集合 `ai_gateway_token`（权限默认即可，读写都由云函数管理员身份做）。
文档 `_id: 'current'`：

```json
{ "token": "<小程序用户 access token>", "expiresAt": 1798435531000, "updatedAt": 1798350000000 }
```

### 4.3 云函数 getUserToken（Event）

- 类型：Event 云函数；Nodejs20.19；超时 10s；内存 256MB
- package.json：`{ "name": "get-user-token", "main": "index.js", "dependencies": { "wx-server-sdk": "^4.0.3" } }`
- 打包：**自带 node_modules**（见第 7 节坑 1）
- 行为：
  1. 限流：单实例 10 次/分钟
  2. 取平台注入的 token（按顺序，不从请求体取）：
     `context.extendedContext.accessToken` → `event.headers['x-cloudbase-context']`（JSON.parse 后的 accessToken）→ `event.tcbContext.accessToken`
  3. 没有 token → `{ ok: false, message: '仅小程序来源可获取用户凭证' }`
  4. 有 → 解 JWT 的 `exp` 得 `expiresAt`（base64url 解码 payload，不验签），写数据库：
     `cloud.database().collection('ai_gateway_token').doc('current').set({ data: { token, expiresAt, updatedAt: Date.now() } })`
  5. 返回 `{ ok: true, accessToken, expiresAt, saved }`
  6. 日志只打「是否发放 / 是否保存」，不打 token

核心代码：

```js
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

function readPlatformToken(event, context) {
  if (context && context.extendedContext && context.extendedContext.accessToken) return String(context.extendedContext.accessToken);
  var raw = event && event.headers && (event.headers['x-cloudbase-context'] || event.headers['X-Cloudbase-Context']);
  if (raw) { try { var p = JSON.parse(raw); if (p && p.accessToken) return String(p.accessToken); } catch (e) {} }
  if (event && event.tcbContext && event.tcbContext.accessToken) return String(event.tcbContext.accessToken);
  return '';
}
function readExpiry(token) { /* 解 JWT payload.exp → 毫秒；失败返回 0 */ }

exports.main = async function (event, context) {
  var token = readPlatformToken(event, context);
  if (!token) return { ok: false, message: '仅小程序来源可获取用户凭证' };
  var saved = false;
  try {
    await cloud.database().collection('ai_gateway_token').doc('current').set({
      data: { token: token, expiresAt: readExpiry(token), updatedAt: Date.now() }
    });
    saved = true;
  } catch (e) {}
  return { ok: true, accessToken: token, expiresAt: readExpiry(token), saved: saved };
};
```

（完整实现含限流/日志见 `cloudfunctions/getUserToken/index.js`）

### 4.4 云函数 aiProxyHttp（HTTP，网关核心）

**配置**

- 类型：HTTP 云函数；Nodejs20.19；超时 900s（SCF 实测上限，再大报 `LimitExceeded.Timeout`）；内存 512MB
- 文件：`scf_bootstrap`（`#!/bin/bash` 换行 `/var/lang/node20/bin/node index.js`，权限 0755）、`index.js`、`package.json`
- 依赖：`@cloudbase/node-sdk` ^3.16.0（实际 3.20.0），自带 node_modules
- 环境变量：
  - `TCB_ENV=<envId>`
  - `CLOUDBASE_APIKEY=<云开发 API Key>`
  - `PROXY_API_KEY=<对外服务 Key>`
- 监听 `127.0.0.1:9000`（HTTP 云函数固定端口 9000）；不设 CORS（网关负责）

**鉴权**（`X-Api-Key` 或 `Authorization: Bearer <key>`）

- key == `PROXY_API_KEY` → 网关 Key：读数据库 `ai_gateway_token/current` 的最新 token（内存缓存 30s）→ 以用户身份调用；没有 token → 503 `no_user_token`；JWT 已过期 → 401 `user_token_expired`
- key 以 `ey` 开头（JWT）→ 直接当用户凭证
- 其它/缺失 → 401 `invalid_api_key`

**模型**：`deepseek-v4.1-flash`（默认）/ `hy4-flash` / `hy4` / `hy4-preview`；未知模型回退默认。生图固定 `hy-image-v3.5-preview`。

**消息规范化（含 tool）**

- 保留 `system` / `user` / `assistant`；`role:'developer'` 映射为 `system`（OpenAI 新客户端）
- `assistant.tool_calls` 保留：`[{ id, type:'function', function:{ name, arguments } }]`
- `role:'tool'` 保留：`{ role:'tool', tool_call_id, content }`（受总预算约束，单条不另截断）
- content 可为字符串或 `[{type:'text',text}]` 数组（拼接）；不再按单条字符截断
- **上下文取舍**：system 全部保留 + 首条 user 保留 + 其余消息从最新往回装，按估算 token 预算 `MAX_INPUT_TOKENS = 512000`（残血稳妥档；先扣掉 tools 定义的 token）、字符硬上限 `MAX_TOTAL_CHARS = 4500000`、最多 1000 条；开头孤立的 tool 消息丢掉（预算截断落在工具循环中间时）
- token 估算是粗略值：CJK 1 token/字、其它 0.3 token/字符（实测中文 1.0、英文 0.2、代码 0.27；模型 1M token 上下文 = DeepSeek-V4.1-Flash-1214，留 10% 给输出）；网关请求体上限实测 6MB 可过、8MB 被 406 拒
- 其它角色丢弃
- **不要只取前 N 条**：长 agent 会话（262 条消息很常见）这样会把最新的问题和系统提示截掉，表现就是模型「不分上下文」

**调用 SDK（关键）**

```js
const tcb = require('@cloudbase/node-sdk');
function makeApp(userToken) {
  var opts = { env: ENV_ID, accessKey: ACCESS_KEY };
  if (userToken) opts.user = { event: { tcbContext: { accessToken: userToken } } };
  return tcb.init(opts);
}
var ai = makeApp(userToken).ai();
var input = { model: model, messages: messages };
if (Array.isArray(body.tools) && body.tools.length) {
  input.tools = body.tools;           // OpenAI 格式原样透传
  input.tool_choice = body.tool_choice;
  input.maxSteps = 1;                 // 关键：只产出 tool_calls，不让 SDK 自动执行工具
}
```

**分组尝试**：用户身份 `['cloudbase', 'hunyuan-exp']`（先 cloudbase）；无用户身份 `['hunyuan-exp']`（会失败并返回中文提示）。

**非流式**

```js
var result = await ai.createModel(group).generateText(input);
// result = { text, messages, usage, rawResponses }
var choice = result.rawResponses[0].choices[0];
var toolCalls = choice.message.tool_calls || null;
var finishReason = choice.finish_reason || (toolCalls ? 'tool_calls' : 'stop');
// 响应：choices[0].message = { role:'assistant', content: result.text || '', tool_calls? }, finish_reason
```

**流式（SSE）**：用 `stream.dataStream`（不是 `textStream`）

```js
var stream = await ai.createModel(group).streamText(input);
res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
write(chunk({ role: 'assistant' }));
var lastFinish = null;
for await (var chunk of stream.dataStream) {
  var c = chunk.choices && chunk.choices[0]; if (!c) continue;
  var d = c.delta || {}; var out = {}; var has = false;
  if (typeof d.content === 'string' && d.content) { out.content = d.content; has = true; }
  if (Array.isArray(d.tool_calls) && d.tool_calls.length) { out.tool_calls = d.tool_calls; has = true; }
  if (has) write(chunk(out));
  if (c.finish_reason) lastFinish = c.finish_reason;
}
var usage = null; try { usage = await stream.usage; } catch (e) {}
write(chunk({}, lastFinish || 'stop', usage));
res.write('data: [DONE]\n\n'); res.end();
```

- 帧格式：

  ```
  data: {"id":"chatcmpl-…","object":"chat.completion.chunk","created":…,"model":"…","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}
  data: {"…","choices":[{"index":0,"delta":{"content":"…"},"finish_reason":null}]}
  data: {"…","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_…","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}
  data: {"…","choices":[{"index":0,"delta":{},"finish_reason":"stop","usage":{"prompt_tokens":…,"completion_tokens":…,"total_tokens":…}}]}
  data: [DONE]
  ```

- 建立流前失败 → JSON 错误 + 真实状态码；流中途失败 → `data: {"error":{…}}` 再 `[DONE]`

**错误提示**（把平台错误翻译成可执行的）：

- `AI_CHANNEL_NOT_ALLOWED` / 仅支持小程序 SDK → 「成长计划额度只允许小程序来源调用：确认网关已拿到小程序用户凭证（打开一次小程序即可）…」
- `expired` / `401` → 「小程序用户凭证已失效：打开一次小程序刷新…」

**日志**：只打 `{ group, model, total_tokens, finish, tool_calls }`，不打 prompt / 内容 / token。

（完整实现见 `cloudfunctions/aiProxyHttp/index.js`）

### 4.5 网关：默认网关域名 + 一条路由（不需要自己的域名）

**不用买域名、不用备案、不用证书**。云开发 HTTP 访问服务自带默认网关域名（形如 `<envId>-<随机>.<region>.app.tcloudbase.com`），建路由时不传域名就挂到它上面。

1. 确认 HTTP 访问服务已开通：MCP `queryGateway(action:"getPrivilege")` → `enableService:true`；没开就 `manageGateway(action:"enableService", enable:true)`（或控制台 → HTTP 访问服务 → 开通）。
2. 建一条路由（MCP，不传 `domain`）：

```js
manageGateway({
  action: "createRoute",
  upstreamResourceType: "WEB_SCF",   // HTTP 云函数
  targetName: "aiProxyHttp",
  path: "/api",
  auth: false,                       // 鉴权在函数里做（X-Api-Key）
  enablePathTransmission: true,      // /api/v1/... 原样透传给函数
  enableSafeDomain: false
})
// 返回 accessUrl: "https://<envId>-<随机>.<region>.app.tcloudbase.com/api"
```

   只需这一条 `/api` 路由即可：`enablePathTransmission:true` 会把 `/api/v1/...` 原样交给函数，函数内部再分发 `/v1/chat/completions` 等路径。返回 `accessUrl` 的 host 就是 `<默认网关域名>`。

   - 控制台等价操作：HTTP 访问服务 → 默认域名 → 添加路由：路径 `/api`、上游类型「HTTP 云函数 / WEB_SCF」、上游 `aiProxyHttp`、关闭身份认证、开启「路径透传」、关闭「安全域名校验」。
   - CLI 等价操作：`tcb fn deploy aiProxyHttp --httpFn --dir cloudfunctions/aiProxyHttp --runtime Nodejs20.19 --path /api`（首次部署顺带建路由），或 `tcb routes add`（`domain` 填默认网关域名）。
3. 验证：`curl -s https://<默认网关域名>/api/v1/models -H "X-Api-Key: <PROXY_API_KEY>"` → 200。
4. 可选（不推荐折腾）：绑自有域名才需要 `manageGateway(action:"bindCustomDomain", domain:"<你的域名>", ...)`（已备案域名 + SSL 证书），再 `createRoute` 带 `domain` + `path`。默认域名已够用，**这步可以不做**。
5. 默认域名不支持网关安全防护（安全规则）；鉴权本来就在函数里做（`X-Api-Key` / Bearer），不受影响。

### 4.6 小程序端：打开即刷新凭证

`miniprogram/utils/user-token.js`：

```js
var cached = { token: '', time: 0 };
var TTL = 30 * 60 * 1000;
function getToken(force) {
  if (!wx.cloud) return Promise.resolve(null);
  if (!force && cached.token && Date.now() - cached.time < TTL) return Promise.resolve(cached.token);
  return wx.cloud.callFunction({ name: 'getUserToken', data: { save: true } }).then(function (res) {
    var r = res && res.result;
    if (!r || !r.ok || !r.accessToken) return null;
    cached = { token: r.accessToken, time: Date.now() };
    return cached.token;
  }).catch(function () { return null; });
}
module.exports = { getToken: getToken };
```

`miniprogram/app.js`：

```js
var userToken = require('./utils/user-token');
App({
  onLaunch: function () {
    wx.cloud.init({ env: '<envId>', traceUser: true });
    userToken.getToken(false);   // 静默：打开小程序就把最新凭证写进数据库
  },
  onShow: function () {
    try { if (wx.cloud) userToken.getToken(false); } catch (e) {}
  }
});
```

- 30 分钟内不重复请求；`force=true` 用于「复制凭证」按钮。
- 开发者工具里打开项目、模拟器跑一次 → 就会触发 `getUserToken`（这一步就是「小程序得打开」）。

#### 4.6.1 agent 自动化：开微信开发者工具 → 拿小程序凭证

前提：微信开发者工具已安装；已用小程序管理员微信登录过一次；项目已在工具里打开过（已信任、已开通云开发）。

1. 打开「服务端口」（IDE：设置 → 安全设置 → 服务端口 → 开启）。点不到就改配置文件：
   - `%LOCALAPPDATA%\微信开发者工具\User Data\<hash>\WeappLocalData\` 下有 `ls_<hash>.json` 与 `localstorage_<hash>.json`，**两个文件**里都把 `security.enableServicePort` 改成 `true`（只改一个会被 IDE 启动时写回 `false`）；
   - 在 `%LOCALAPPDATA%\微信开发者工具\User Data\<hash>\Default\` 写文件 `.ide-status`，内容 `On`；
   - 结束 `wechatdevtools` 进程后重新打开 IDE。
2. 起自动化端口：

```powershell
& "<开发者工具安装目录>\cli.bat" auto --project "<项目绝对路径>" --auto-port 9420
```

   等到 `ws://127.0.0.1:9420` 可以连接。
3. 连上自动化，在模拟器上下文里调 `getUserToken`（`save:true` 会写数据库 `ai_gateway_token/current`）：

```js
// 在临时目录 npm i miniprogram-automator 后执行
const automator = require('miniprogram-automator');
const mp = await automator.connect({ wsEndpoint: 'ws://127.0.0.1:9420' });
const res = await mp.evaluate(() =>
  wx.cloud.callFunction({ name: 'getUserToken', data: { save: true } })
    .then(r => ({ ok: r.result.ok, saved: r.result.saved, expiresAt: r.result.expiresAt }))
);
console.log(res);          // { ok: true, saved: true, expiresAt: 1798... }
await mp.disconnect();
```

   - 返回值里只回传 `ok/saved/expiresAt`；token 已由函数写库，**不要把 accessToken 打到日志/聊天/仓库**。
   - 也可以不连自动化：项目 `app.js` 的 `onLaunch` 会自动调 `getUserToken`（见上），模拟器一跑就落库。
4. 连不上排查：
   - 9420 没监听：IDE 没启动、服务端口没开、或端口被占（换 `--auto-port`）；
   - 工具提示未登录：先在 IDE 里扫码登录；
   - 工具里打不开项目：确认 `project.config.json` 的 `appid` 是已开通云开发的那个小程序；
   - 函数报 `仅小程序来源可获取用户凭证`：说明不是从模拟器调的（`tcb fn invoke` 不行）。

### 4.7 可选：小程序内直连（Event 版 aiProxy）

- 小程序 AI 页面：`wx.cloud.callFunction({ name:'aiProxy', data:{ action:'chat', prompt, model } })`，内网、非流式。
- 云函数内：`cloud.createNewInstance({ env, user: { event, context } }).ai().createModel('cloudbase').generateText(...)`。
- 这样小程序自己用不产生公网流量。

---

## 5. 打包与部署

1. **zip 根级**：`index.js`、`package.json`、`node_modules/`（`scf_bootstrap` 仅 HTTP 函数）。不要 `./` 前缀、不要多套一层目录。
2. **HTTP 函数的 `scf_bootstrap` 要 0755**：Windows 的 `tar` 会写成 0644 → 用 Python：

```python
import zipfile, os
z = zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED)
for root, dirs, files in os.walk(src):
    for f in files:
        full = os.path.join(root, f); rel = os.path.relpath(full, src).replace(os.sep, '/')
        zi = zipfile.ZipInfo(rel)
        zi.external_attr = ((0o755 if rel == 'scf_bootstrap' else 0o644) << 16) | 0o600
        zi.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(zi, open(full, 'rb').read())
z.close()
```

3. 上传并更新函数代码（三选一，命令与参数见 1.4）：
   - **MCP（远程两段式）**：`queryFunctions(action:"getFunctionUploadUrl", functionName)` → 用返回的 `uploadUrl` + `uploadHeaders` 做 PUT（`curl.exe --upload-file <zip>`；PowerShell 的 `Invoke-WebRequest` 会报 header 非法）→ `manageFunctions(action:"updateFunctionCode", functionName, code:{tempCosObjectName, cosBucketRegion}, func:{...})`。
   - **tcb CLI**：`tcb fn deploy <name> --dir cloudfunctions/<name> [--httpFn] --runtime Nodejs20.19`（首次；`--path /api` 可顺带建默认域名路由）或 `tcb fn code update <name> --dir cloudfunctions/<name>`（更新代码）。
   - **控制台**：云函数 → 上传并部署（zip）。
   HTTP 函数 `type: HTTP`，Event 函数 `handler: index.main`。
4. 配置环境变量（合并，不要覆盖其它变量）。

---

## 6. 验证清单

1. 打开模拟器 → 调用 `getUserToken`（4.6.1 自动化或 `app.js` 自动触发）：`{ ok: true, saved: true, expiresAt: 1798... }`
2. 数据库 `ai_gateway_token/current` 有文档（`token` / `expiresAt` / `updatedAt`）
3. `curl -s https://<默认网关域名>/api/v1/models -H "X-Api-Key: <PROXY_API_KEY>"` → 200，含 4 个文本模型 + 生图模型
4. 非流式：`POST /api/v1/chat/completions` `{ "model":"deepseek-v4.1-flash", "messages":[{"role":"user","content":"你好"}] }` → `finish_reason:"stop"`
5. 流式：加 `"stream": true` → `Content-Type: text/event-stream`，帧里有 `finish_reason:"stop"` 和 `data: [DONE]`
6. tool calling：带 `tools` → 非流式返回 `choices[0].message.tool_calls` / 流式返回 `delta.tool_calls` 分片 + `finish_reason:"tool_calls"`；把 `assistant.tool_calls` + `role:"tool"` 结果回填第二轮 → `finish_reason:"stop"` 最终回答
7. 不带 Key / 错 Key → 401；无凭证（数据库空）→ 503 `no_user_token`
8. 云开发日志（大模型访问日志）：路径 `/v1/ai/cloudbase/chat/completions`，`model` 是请求的模型
9. 控制台看资源包余量（统计有延迟，以能调通为准）

---

## 7. 坑（必读）

1. **云函数要自带 node_modules**：平台 `installDependency` 可能不生效（实际 InstallDependency=FALSE）→ `require` 直接失败（`0 code exit unexpected`）。
2. **HTTP 函数 `scf_bootstrap` 权限**：必须 0755；Windows `tar` 会丢 → 用 Python zipfile 写 `external_attr`。
3. **zip 结构**：根级条目；带 `./` 前缀会报 `entryFile did not find`。
4. **SDK 版本**：`@cloudbase/node-sdk` ≥ 3.19.0（user 身份才生效）；`wx-server-sdk` ≥ 4.0.3。低版本 user 不生效 → 管理员身份 → 被拒。
5. **必须带 user 身份**：不带就是管理员 → `AI_CHANNEL_NOT_ALLOWED`。
6. **分组用 `cloudbase`**：`hunyuan-exp` 会路由到已下线的 hy3（日志里 model=hy3）。
7. **流式用 `stream.dataStream`**，别用 `stream.textStream`（只有文本，没有 tool_calls）。
8. **tool calling 必须 `maxSteps: 1`**：否则 SDK 会 `toolMap.get(name)(...)` 自动执行，没注册就抛错（返回空 text + error）。
9. **不要自己设 CORS / 不要监听别的端口**（HTTP 云函数固定 9000）。
10. **凭证 24h 过期**；过期后打开一次小程序（开发者工具模拟器也行）→ 自动刷新。
11. **`getUserToken` 只能从小程序来源调用**：控制台 / API / curl 调用会被拒（`仅小程序来源可获取用户凭证`）——这是设计如此。
12. **不要把 `CLOUDBASE_APIKEY` / `PROXY_API_KEY` 写进小程序前端或仓库**。
13. **默认网关域名直接用，别花时间买域名**：`createRoute` 不传 `domain` 就挂默认网关域名（`*.{region}.app.tcloudbase.com`）；默认域名不支持网关安全防护（安全规则），鉴权放函数里（本来就在函数里）。
14. **开发者工具自动化要开服务端口**：`security.enableServicePort` 在 `ls_*.json` 和 `localstorage_*.json` 两个文件里都要改，否则 IDE 启动会写回 `false`；`cli.bat auto --auto-port 9420` 之前 IDE 必须已登录。
15. **`tcb routes add` 必须给 `domain`**：用默认域名时填默认网关域名串（4.5 返回的 `accessUrl` 的 host），或直接 `tcb fn deploy --httpFn --path /api` 自动建，或走 MCP `createRoute` 不传 domain。
16. **凭证刷新做成「客户端无感」**：24h 过期不该丢给客户端处理。网关每次调用前先做 JWT 过期预检（本文代码的 `readJwtExpiry`），过期或上游报凭证错误时自动重试一次；客户端只填固定的服务 Key，不感知换凭证。
17. **SSE 一定要关中间层缓冲**：响应头带 `X-Accel-Buffering: no`（本文代码已带）、`Cache-Control: no-cache`；前面若有 Nginx，再加 `proxy_buffering off; proxy_cache off; gzip off; proxy_http_version 1.1`。否则 tool calling 的 `delta.tool_calls.arguments` 增量会被攒成一坨、一次性吐出来，流式就白做了。
18. **`usage` 要透传**：非流式响应带 `usage`；SSE 要在最后一个 chunk 里带 `usage`（本文代码在 `finish_reason` 那一帧带上，再发 `[DONE]`）。客户端统计全是 0 时，先查网关/中转有没有把 `usage` 字段原样透传（部分客户端还要 `stream_options: {"include_usage": true}` 才显示）。
19. **生图（`hy-image-v3.5-preview`）三件事**：① SDK 默认请求超时 15s，而生图要 15–20s → `tcb.init` 要设 `timeout`（本文代码 `REQUEST_TIMEOUT_MS = 180000`），否则大量 `request timeout`；② 返回图片 URL 在 `choices[0].delta.image.url`（有效期 12 小时），不是 `data[0].url`（`data[0].url` 是旧结构，代码里两种都兼容）；③ 这个模型有 RPM 限流，短时间连续请求会秒回 429（`429001: The request exceeds the rate limit on dimension: rpm`）；连续触发后冷却不止 1 分钟（实测等 2–3 分钟才恢复），客户端适合串行 + 退避重试（网关已把 429 翻成中文提示）。修复后实测成功约 10 秒，返回 COS 直链（有效期 12 小时）。
20. **长会话别把最新消息截掉**：`messages` 可能到 200+ 条（agent 的 tool 循环：118 条 assistant + 141 条 tool）。只保留前 60 条 + 单条 4000 字符，会让模型只看到开场、看不到最新的提问和工具结果，现象就是「不分上下文」。正确做法：system + 首条 user 必留，其余从最新往回按字符预算装（本文代码按 token 预算 51.2 万 / 字符硬上限 450 万 / 1000 条，单条不另截断），`developer` 角色当 `system` 处理。
21. **上下文预算怎么定（单人自用实测）**：按 token 估（中文 ≈1 token/字，英文/代码 ≈0.2–0.3 token/字符），代码里预算 `MAX_INPUT_TOKENS = 512000`（残血稳妥档，留近一半给输出）、字符硬上限 450 万、1000 条，tools 的 token 先从预算里扣；函数超时 900s 是 SCF 上限（1800 会被 `LimitExceeded.Timeout` 拒）；请求体实测 6MB 能过、8MB 被 HTTP 406 拒。实测：85 万 token 一次 15.5s；512K token 连续两次 10.4s / 51.7s（`prompt_tokens: 512034`）；600K token 输入被裁到 510674 且首条任务保留、回答正确。

---

## 8. 速查

**环境变量（aiProxyHttp）**

| 名称 | 值 | 用途 |
| --- | --- | --- |
| `TCB_ENV` | `<envId>` | 云开发环境 |
| `CLOUDBASE_APIKEY` | 控制台 API Key | 读数据库、兜底管理员调用 |
| `PROXY_API_KEY` | `ls_...` | 对外服务 Key |

**模型**

| 模型 | 类型 | 说明 |
| --- | --- | --- |
| `deepseek-v4.1-flash` | 文本 | 默认；1M token 上下文（DeepSeek-V4.1-Flash-1214） |
| `hy4-flash` / `hy4` / `hy4-preview` | 文本 | 混元 |
| `hy-image-v3.5-preview` | 生图 | 走 `/v1/images/generations` |

**错误码**

| HTTP | code | 含义 |
| --- | --- | --- |
| 401 | `invalid_api_key` | Key 不对/缺失 |
| 401 | `user_token_expired` | 小程序用户凭证过期，打开一次小程序 |
| 503 | `no_user_token` | 数据库里还没有凭证 |
| 400 | `missing_prompt` / `invalid_body` | 请求体问题 |
| 404 | `not_found` | 路径不对 |
| 405 | `method_not_allowed` | 方法不对 |
| 502 | `upstream_error` | 上游模型错误（message 有中文提示） |

## 9. 合规

- 平台《AI 资源包来源治理公告》：只允许小程序基础库 / 小程序调用云函数·云托管 / 云开发控制台三类来源，不得转售额度，违规会被处置。
- 这套方案只用于你自己的小程序与自用客户端；不要用来批量刷量或对外售卖。
