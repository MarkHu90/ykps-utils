# 企业微信审批回调 → PowerSchool 待处理成绩设计

日期：2026-12-14

## 背景

老师在**企业微信**发起成绩更正类审批。审批通过后，需要把审批单信息落到 PowerSchool 的
**审批日志表**和 **pending list 表**，由 PowerSchool 侧的其他机制消费 pending list 并更新
`storedgrades`。本服务不直接写 `storedgrades`。

现有的 `src/powerschool/service.ts` 只提供 OAuth token 获取。本次新增企业微信审批回调入口、
企业微信审批 API 客户端，以及 PowerSchool schema table 写入客户端，并按现有 Fastify + MCP
双入口模式接入。

## 目标

- 接收企业微信审批状态变化回调（`sys_approval_change`），完成 URL 验证与 AES 解密。
- 拉取审批详情，按单一审批模板的配置映射表单控件。
- 写入 PowerSchool 审批日志表；审批通过时再写 pending list 表。
- 回调重复/并发时保证幂等。
- 提供受 Bearer 保护的手动同步接口和对应的 MCP 工具，用于补偿。

## 非目标

- 不直接更新或插入 `storedgrades`；由 PowerSchool 侧机制消费 pending list。
- 不支持多个审批模板（配置只有一个 `templateId`）。
- 不做定时轮询、消息队列、跨进程持久化队列。
- 不改变现有 `/v1/powerschool/access-token` 的请求自带凭据行为。

## 总体架构

```
企业微信审批
   │  (1) GET  URL 验证：msg_signature + AES 解密 echostr，返回明文
   │  (2) POST 事件：加密 XML，Event=sys_approval_change
   ▼
Fastify（回调路由不走 Bearer 鉴权，靠签名校验）
   GET/POST /v1/wecom/approval/callback
   │
   ▼
src/wecom/
   ├─ callback-crypto.ts   SHA1 验签 + AES-256-CBC 解密（node:crypto）
   ├─ client.ts            企业微信 API 客户端：access_token 缓存、getapprovaldetail
   ├─ mapping.ts           拍平 ApplyData.Contents，按配置映射目标列
   ├─ service.ts           编排：解密事件 → 拉详情 → 写 PS 两表 → 幂等
   └─ contracts.ts         同步接口与映射配置的 Zod schema
   │
   ▼
src/powerschool/schema-client.ts
   ├─ GET  /ws/schema/table/{table}?q=...   查重/查日志
   └─ POST /ws/schema/table/{table}         写日志表、pending 表
```

### 回调处理流程（同步）

1. 校验 `msg_signature`，解密请求体 XML；只处理 `MsgType=event`、`Event=sys_approval_change`。
2. 取 `ApprovalInfo.SpNoStr`（优先）或 `SpNo`，用 `TemplateId` 过滤；非目标模板返回 200 忽略。
3. 调用 `oa/getapprovaldetail` 拉完整审批详情。access_token 在进程内缓存，过期前 5 分钟刷新。
4. 写**审批日志表**：按 `sp_no` 查询；不存在则 POST 插入，存在则 PUT 更新为最新状态与原始详情。
   所有状态变化（审批中/通过/驳回/撤销）都记录。
5. 仅当 `SpStatus=2`（已通过）时，按 `sp_no` 查 **pending list 表**；不存在才插入，`status='pending'`。
6. 全部成功返回 200 空串；任一步失败返回 5xx，让企业微信重试。重复回调由 `sp_no` 查重吸收。
7. 补偿入口：`POST /v1/wecom/approvals/sync`（Bearer 鉴权，body `{ "spNo": "..." }`），
   MCP 工具 `sync_wecom_approval` 复用同一服务。

## 组件与职责

### `src/wecom/callback-crypto.ts`

- `verifySignature(token, timestamp, nonce, encrypted, signature): boolean`
  - 将 `token`、`timestamp`、`nonce`、`encrypted` 四个值按字典序排序后拼接，SHA1 后与 `msg_signature` 比较（十六进制小写）。
- `decrypt(encodingAesKey, encrypted, expectedCorpId): string`
  - `key = Buffer.from(encodingAesKey + "=", "base64")`，`iv = key.subarray(0, 16)`。
  - AES-256-CBC 解密，PKCS#7 去填充。
  - 明文结构：16 字节随机串 + 4 字节大端长度 + 消息体 + receiveid；校验 receiveid 等于 corpId。
- 常量时间比较签名，避免时序侧信道。

### `src/wecom/client.ts`

- `getAccessToken()`：`GET {base}/cgi-bin/gettoken?corpid=&corpsecret=`，缓存 `{ token, expiresAt }`，
  提前 5 分钟刷新；并发请求共享同一个 in-flight Promise。
- `getApprovalDetail(spNo)`：`POST {base}/cgi-bin/oa/getapprovaldetail?access_token=`，body `{ sp_no }`。
- 非 200 或 `errcode !== 0` 抛 `WeComError("PROVIDER_ERROR")`；网络错误与超时同样归类。
- 每次请求 3 秒超时（`AbortSignal.timeout`）。

### `src/wecom/mapping.ts`

- `flattenApprovalControls(detail): Map<string, unknown>`：以 `ApplyData.Contents[].Id` 为键。
- 按控件类型取标量：
  - `Text → text`
  - `Number → new_number`
  - `Money → new_money`
  - `Date → new_date`
  - `Selector → selected_number`，缺失时回退 `selected_name`
  - 其他结构整体 `JSON.stringify`，避免丢数据。
- `buildRow(fields, context)`：按配置逐列求值，支持三种来源：
  - `{ "control": "<控件ID>" }` → 控件值
  - `{ "meta": "<路径>" }` → 审批元数据，`$raw` 表示完整详情 JSON 字符串
  - `{ "value": <任意 JSON 标量> }` → 固定值
- 缺失的控件列不写入该列（不写空字符串）；目标列名即配置键。

### `src/powerschool/schema-client.ts`

- 构造时接收 `fetch` 与 token provider（默认复用 `PowerSchoolService.getAccessToken` + 环境凭据）。
- token 缓存，提前 5 分钟刷新；并发共享 in-flight Promise。
- `queryRows(table, filter)`：`GET /ws/schema/table/{table}?q=<encoded>`；
  兼容响应为 `{ record: [...] }` 以及条目嵌套在 `tables.<table>` 的两种形态，统一拍平。
- `createRow(table, row)`：`POST /ws/schema/table/{table}`，JSON body 为 `{ 列: 值 }`。
- `updateRow(table, id, row)`：`PUT /ws/schema/table/{table}/{id}`。
- 非 2xx 抛 `PowerSchoolError("PROVIDER_ERROR")`。
- 每次请求 3 秒超时。

### `src/wecom/service.ts`

- `handleEncryptedCallback({ query, body })`：验签 → 解密 → 解析 → 编排。
- `syncApproval(spNo)`：跳过回调验签，直接拉详情并执行同一套写入逻辑，供补偿接口使用。
- 进程内以 `sp_no` 为键的 in-flight 集合：同一单号并发处理时，后到者等待/跳过。
- 写入顺序：日志表 → pending 表。日志表成功、pending 表失败时返回 5xx；重试时日志表走更新，
  pending 表补插，整体幂等。

### `src/http/app.ts`

- `GET /v1/wecom/approval/callback`：URL 验证，返回解密后的 echostr，`text/plain`。
- `POST /v1/wecom/approval/callback`：处理事件，返回 200 空串。
- 两个回调路由都**不注册** `authenticate` preHandler。
- `POST /v1/wecom/approvals/sync`：注册 `authenticate`，Zod 校验 body。
- 根路由端点列表、OpenAPI 文档同步更新。
- 企业微信未配置时：回调返回 503，sync 返回 503 `PROVIDER_NOT_CONFIGURED`。

### `src/mcp/server.ts`

- 新增 `sync_wecom_approval` 工具，input `{ spNo }`，output 记录写入结果；
  `readOnlyHint: false`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: true`。

## 配置

### 环境变量

```dotenv
WECOM_CORP_ID=
WECOM_CORP_SECRET=                # 审批应用 secret，需在“审批-可调用接口的应用”中启用
WECOM_CALLBACK_TOKEN=
WECOM_CALLBACK_ENCODING_AES_KEY=  # 43 位
WECOM_API_BASE_URL=https://qyapi.weixin.qq.com
POWERSCHOOL_BASE_URL=
POWERSCHOOL_CLIENT_ID=
POWERSCHOOL_CLIENT_SECRET=
WECOM_APPROVAL_CONFIG_FILE=./config/wecom-approval.json
```

- 企业微信相关变量要么全部提供，要么全部不提供；部分提供时启动失败。
- PowerSchool 凭据用于新的 schema client；现有 access-token 接口不受影响。
- `WECOM_API_BASE_URL` 必须是 HTTPS。

### 映射配置文件

```json
{
  "templateId": "审批模板ID",
  "approvedStatus": 2,
  "tables": {
    "log": "u_ykps_approval_log",
    "pending": "u_ykps_grade_pending"
  },
  "logFields": {
    "sp_no": { "meta": "spNo" },
    "template_id": { "meta": "templateId" },
    "sp_name": { "meta": "spName" },
    "status": { "meta": "spStatus" },
    "applicant_userid": { "meta": "applyer.userid" },
    "apply_time": { "meta": "applyTime" },
    "finish_time": { "meta": "finishTime" },
    "raw_payload": { "meta": "$raw" }
  },
  "pendingFields": {
    "sp_no": { "meta": "spNo" },
    "studentid": { "control": "学生ID控件ID" },
    "sectionid": { "control": "班级ID控件ID" },
    "termid": { "control": "学期ID控件ID" },
    "storecode": { "control": "成绩类型控件ID" },
    "new_grade": { "control": "新成绩控件ID" },
    "new_percent": { "control": "新百分比控件ID" },
    "reason": { "control": "变更原因控件ID" },
    "status": { "value": "pending" }
  }
}
```

- 启动时用 Zod 严格校验；必需项：`templateId`、`tables.log`、`tables.pending`、两类字段映射。
- 表名与列名由部署方提供，代码不硬编码。
- `meta` 路径支持点号取值，如 `applyer.userid`；`$raw` 输出完整详情 JSON。

## 数据模型

### 审批日志表（每个 `sp_no` 一行，最新状态）

| 列 | 来源 | 说明 |
|---|---|---|
| `sp_no` | `meta:spNo` | 审批单号，幂等键 |
| `template_id` | `meta:templateId` | 模板 ID |
| `sp_name` | `meta:spName` | 审批名称 |
| `status` | `meta:spStatus` | 企业微信审批状态 |
| `applicant_userid` | `meta:applyer.userid` | 申请人 |
| `apply_time` | `meta:applyTime` | 提交时间 |
| `finish_time` | `meta:finishTime` | 完成时间 |
| `raw_payload` | `meta:$raw` | 完整详情 JSON |

### pending list 表（仅审批通过，`status='pending'`）

| 列 | 来源 | 说明 |
|---|---|---|
| `sp_no` | `meta:spNo` | 审批单号，幂等键 |
| `studentid` | `control:...` | PowerSchool 学生 ID |
| `sectionid` | `control:...` | PowerSchool 班级 ID |
| `termid` | `control:...` | PowerSchool 学期 ID |
| `storecode` | `control:...` | storedgrades 存储代码 |
| `new_grade` | `control:...` | 新成绩 |
| `new_percent` | `control:...` | 新百分比 |
| `reason` | `control:...` | 变更原因 |
| `status` | `value:"pending"` | 供 PS 侧消费 |

具体列名以部署配置为准；上表是示例映射，不写死在代码中。

## 幂等与并发

- 日志表：`queryRows(table, "sp_no==<spNo>")`；有则 `PUT /{id}`，无则 POST。
- pending 表：同样按 `sp_no` 查询；存在即跳过。
- 进程内 `sp_no` in-flight 集合：同一单号并发进入时串行化；完成后移除。
- 企业微信重复回调、手动 sync 与回调并发，都由上述两层吸收。

## 错误处理

| 场景 | 响应 |
|---|---|
| 验签失败 / CorpID 不匹配 | 403，不返回细节 |
| XML 无法解析 / 缺少事件字段 | 400 |
| 非目标模板 / 非审批事件 | 200 忽略 |
| 企业微信 API `errcode != 0`、PS API 非 2xx、外部超时 | 5xx，触发企业微信重试 |
| 整体处理超过 4.5 秒 | 503，重试 + 手动 sync 兜底 |
| 企业微信未配置 | 503 `PROVIDER_NOT_CONFIGURED` |

- 错误统一抛 `WeComError` / 复用 `PowerSchoolError`，由 Fastify 错误处理器映射状态码。
- 日志字段：`requestId`、`spNo`、阶段、错误信息；不记录 token、secret、完整表单值。
- 回调响应体不包含错误细节，避免信息泄露。

## 安全

- 回调路由不要求 Bearer，安全性依赖 SHA1 签名 + AES 解密 + receiveid 校验。
- 签名比较使用 `crypto.timingSafeEqual`。
- 回调 URL 必须 HTTPS；企业微信后台配置的 Token/EncodingAESKey 与本服务环境变量一致。
- 手动 sync 接口与 MCP 工具沿用现有 Bearer API Key。
- 不把审批表单内容写入应用日志；只写 PowerSchool。

## 测试

- `test/wecom/callback-crypto.test.ts`
  - 固定密钥构造密文；验签成功/失败；PKCS#7 去填充；receiveid 不匹配；URL 验证回显。
- `test/wecom/mapping.test.ts`
  - Text/Number/Money/Date/Selector 拍平；未知控件 JSON 序列化；`control`/`meta`/`value` 三种来源；缺失控件。
- `test/wecom/service.test.ts`
  - fake WeCom client + fake schema client：
    - 通过事件写日志表 + pending 表；
    - 重复回调不重复写；
    - 驳回只写日志；
    - 非目标模板忽略；
    - pending 写入失败时冒泡 5xx；
    - 并发同一 `sp_no` 串行。
- `test/powerschool/schema-client.test.ts`
  - token 缓存与提前刷新；查询响应两种形态拍平；POST/PUT body；非 2xx 抛错。
- `test/http/app.test.ts`
  - 新增回调 GET/POST、sync 鉴权、OpenAPI 与根路由端点；
  - 未配置时 503。
- 所有测试使用 mock fetch，不发真实网络请求。

## 改动清单

新增：

- `src/wecom/callback-crypto.ts`
- `src/wecom/client.ts`
- `src/wecom/mapping.ts`
- `src/wecom/service.ts`
- `src/wecom/contracts.ts`
- `src/powerschool/schema-client.ts`
- `config/wecom-approval.example.json`
- `test/wecom/*`、`test/powerschool/schema-client.test.ts`

修改：

- `src/config.ts`：加载企业微信、PowerSchool 与映射配置。
- `src/bootstrap.ts`：构造企业微信审批服务。
- `src/index.ts`：注入服务。
- `src/http/app.ts`：回调与 sync 路由、错误映射、根端点列表。
- `src/http/openapi.ts`：新接口文档。
- `src/mcp/server.ts`：新增可选参数并注册 `sync_wecom_approval` 工具。
- `src/mcp/http.ts`：把企业微信审批服务传入 `createYkpsMcpServer`。
- `src/stdio.ts`：本地 stdio MCP 同样注入该服务（未配置时工具不注册）。
- `.env.example`、`README.md`、`docs/USAGE.md`。
- `package.json`：新增 `fast-xml-parser`。

## 待实现时验证的外部假设

官方文档站点在本次设计环境中被网络策略拦截，以下细节在实现阶段用真实响应/测试夹具确认：

1. `sys_approval_change` 事件的 XML 字段名与 `ApprovalInfo` 嵌套形态；单号优先取 `SpNoStr`。
2. `SpStatus=2` 表示“已通过”；`StatuChangeEvent` 不参与判断。
3. `getapprovaldetail` 返回的 `ApplyData.Contents[]` 中控件 `Id` 与 `Value` 形态。
4. PowerSchool schema table 响应的 `record`/`tables.<table>` 嵌套形态与 `q` 过滤语法
   （`sp_no==<value>`）。客户端对两种响应形态都做兼容。

以上任何一项与预期不符时，只调整 `client.ts` / `mapping.ts` / `schema-client.ts` 内部，
不影响处理器与路由契约。
