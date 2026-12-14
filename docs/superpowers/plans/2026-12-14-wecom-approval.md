# 企业微信审批回调写入 PowerSchool 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 接收企业微信审批状态回调，拉取审批详情，写入 PowerSchool 审批日志表与 pending list 表，并保证重复回调幂等。

**Architecture:** 新增 `src/wecom/` 模块负责回调验签/解密、审批 API、表单映射与流程编排；新增 `PowerSchoolSchemaClient` 通过 `/ws/schema/table/{table}` 读写自定义表。Fastify 暴露免鉴权的回调路由和 Bearer 保护的补偿接口，MCP 暴露同步工具。

**Tech Stack:** TypeScript 5、Node.js 20+、Fastify 5、Zod 4、Vitest 3、`fast-xml-parser`、`node:crypto`。

**Spec:** `docs/superpowers/specs/2026-12-14-wecom-approval-design.md`

## Global Constraints

- Node.js >= 20；ESM + NodeNext，所有相对 import 以 `.js` 结尾。
- TypeScript 严格模式，且启用 `exactOptionalPropertyTypes`、`noUncheckedIndexedAccess`、`noUnusedLocals`、`noUnusedParameters`。
- Zod 从 `zod/v4` 导入。
- 测试使用 Vitest，运行 `npm test`；类型检查运行 `npm run typecheck`；完整检查 `npm run check`。
- 只新增一个运行时依赖：`fast-xml-parser`。加解密只用 `node:crypto`。
- 本服务**不写 `storedgrades`**；只写审批日志表和 pending list 表。
- 只处理配置中的单一 `templateId`。
- 表名、列名、控件 ID 全部来自 `config/wecom-approval.json`，代码不硬编码业务列。
- 幂等键固定为列名 `sp_no`；配置必须同时映射 `logFields.sp_no` 与 `pendingFields.sp_no`。
- 回调 GET/POST 不走 Bearer 鉴权；`/v1/wecom/approvals/sync` 走 Bearer。
- 提交信息使用 Conventional Commits，并以 `Co-Authored-By: Claude Code <noreply@anthropic.com>` 结尾。

---

## File Structure

新增：

- `src/wecom/callback-crypto.ts` — SHA1 验签、AES-256-CBC 解密、CorpID 校验。
- `src/wecom/client.ts` — 企业微信 access_token 缓存与 `getapprovaldetail`。
- `src/wecom/mapping.ts` — 审批控件拍平、meta 构建、目标行构建。
- `src/wecom/contracts.ts` — Zod schema 与配置类型。
- `src/wecom/service.ts` — 回调/同步编排、幂等、并发锁。
- `src/powerschool/schema-client.ts` — `/ws/schema/table` 查询/创建/更新。
- `config/wecom-approval.example.json` — 映射配置示例。
- `test/wecom/fixtures.ts` — 加密与签名测试夹具。
- `test/wecom/callback-crypto.test.ts`
- `test/wecom/client.test.ts`
- `test/wecom/mapping.test.ts`
- `test/wecom/service.test.ts`
- `test/powerschool/schema-client.test.ts`
- `test/mcp/wecom.test.ts`

修改：

- `src/config.ts` — 加载企业微信、PowerSchool、映射配置。
- `src/bootstrap.ts` — 构造企业微信审批服务。
- `src/index.ts` — 注入 HTTP app。
- `src/http/app.ts` — 回调与同步路由、XML content-type parser、错误映射、根端点。
- `src/http/openapi.ts` — OpenAPI 文档。
- `src/mcp/server.ts` — `sync_wecom_approval` 工具。
- `src/mcp/http.ts` — 传递审批处理器。
- `src/stdio.ts` — 本地 MCP 注入审批处理器。
- `test/config.test.ts` — 新增配置测试。
- `test/http/app.test.ts` — 新增路由测试与根端点断言。
- `test/mcp/server.test.ts` — 断言新工具存在（可选，`test/mcp/wecom.test.ts` 覆盖调用）。
- `.env.example`、`README.md`、`docs/USAGE.md`。

---

### Task 1: 回调加密与验签

**Files:**
- Modify: `package.json`
- Create: `src/wecom/callback-crypto.ts`
- Create: `test/wecom/fixtures.ts`
- Test: `test/wecom/callback-crypto.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:
  - `class WeComCallbackError extends Error`，`code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD"`。
  - `createCallbackSignature(token: string, timestamp: string, nonce: string, encrypted: string): string`
  - `verifyCallbackSignature(token: string, timestamp: string, nonce: string, encrypted: string, signature: string): boolean`
  - `decryptCallbackPayload(encodingAesKey: string, encrypted: string, expectedCorpId: string): string`
  - 测试夹具：`TEST_CORP_ID`、`TEST_CALLBACK_TOKEN`、`TEST_ENCODING_AES_KEY`、`encryptWeComMessage(message: string, receiveId?: string): string`、`signWeComCallback(...)`、`buildEncryptedCallbackXml(message: string)`、`approvalEventXml(options?)`。

- [ ] **Step 1: 安装依赖**

Run:

```bash
npm install fast-xml-parser
```

Expected: `package.json` 的 `dependencies` 出现 `fast-xml-parser`，`package-lock.json` 更新。

- [ ] **Step 2: 写测试夹具**

Create `test/wecom/fixtures.ts`：

```ts
import { createCipheriv, createHash } from "node:crypto";

export const TEST_CORP_ID = "ww-test-corp";
export const TEST_CALLBACK_TOKEN = "callback-token";
export const TEST_ENCODING_AES_KEY = Buffer.alloc(32, 7)
  .toString("base64")
  .slice(0, 43);

export function signWeComCallback(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
): string {
  return createHash("sha1")
    .update([token, timestamp, nonce, encrypted].sort().join(""))
    .digest("hex");
}

export function encryptWeComMessage(
  message: string,
  receiveId: string = TEST_CORP_ID,
): string {
  const key = Buffer.from(`${TEST_ENCODING_AES_KEY}=`, "base64");
  const iv = key.subarray(0, 16);
  const messageBuffer = Buffer.from(message, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(messageBuffer.length, 0);
  const raw = Buffer.concat([
    Buffer.alloc(16, 1),
    length,
    messageBuffer,
    Buffer.from(receiveId, "utf8"),
  ]);
  const padding = 32 - (raw.length % 32);
  const padded = Buffer.concat([raw, Buffer.alloc(padding, padding)]);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}

export function buildEncryptedCallbackXml(message: string): {
  body: string;
  timestamp: string;
  nonce: string;
  signature: string;
} {
  const encrypted = encryptWeComMessage(message);
  const timestamp = "1700000000";
  const nonce = "nonce-1";
  return {
    body:
      `<xml><ToUserName>${TEST_CORP_ID}</ToUserName>` +
      `<Encrypt><![CDATA[${encrypted}]]></Encrypt>` +
      `<AgentID>1000002</AgentID></xml>`,
    timestamp,
    nonce,
    signature: signWeComCallback(
      TEST_CALLBACK_TOKEN,
      timestamp,
      nonce,
      encrypted,
    ),
  };
}

export function approvalEventXml(
  options: {
    spNo?: string;
    templateId?: string;
    status?: number;
  } = {},
): string {
  const spNo = options.spNo ?? "SP-1";
  const templateId = options.templateId ?? "TPL-1";
  const status = options.status ?? 2;
  return (
    "<xml><ToUserName>" + TEST_CORP_ID + "</ToUserName>" +
    "<FromUserName>sys</FromUserName>" +
    "<CreateTime>1700000000</CreateTime>" +
    "<MsgType>event</MsgType>" +
    "<Event>sys_approval_change</Event>" +
    "<ApprovalInfo>" +
    `<SpNo>${spNo}</SpNo>` +
    `<SpNoStr>${spNo}</SpNoStr>` +
    "<SpName>Grade change</SpName>" +
    `<SpStatus>${status}</SpStatus>` +
    `<TemplateId>${templateId}</TemplateId>` +
    "<ApplyTime>1700000000</ApplyTime>" +
    "<Applyer><UserId>teacher1</UserId></Applyer>" +
    "</ApprovalInfo></xml>"
  );
}
```

- [ ] **Step 3: 写失败的测试**

Create `test/wecom/callback-crypto.test.ts`：

```ts
import { describe, expect, it } from "vitest";

import {
  WeComCallbackError,
  decryptCallbackPayload,
  verifyCallbackSignature,
} from "../../src/wecom/callback-crypto.js";
import {
  TEST_CALLBACK_TOKEN,
  TEST_CORP_ID,
  TEST_ENCODING_AES_KEY,
  encryptWeComMessage,
  signWeComCallback,
} from "./fixtures.js";

describe("WeCom callback crypto", () => {
  it("verifies a valid signature and rejects tampering", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>");
    const signature = signWeComCallback(
      TEST_CALLBACK_TOKEN,
      "1700000000",
      "nonce-1",
      encrypted,
    );

    expect(verifyCallbackSignature(
      TEST_CALLBACK_TOKEN,
      "1700000000",
      "nonce-1",
      encrypted,
      signature,
    )).toBe(true);
    expect(verifyCallbackSignature(
      "wrong-token",
      "1700000000",
      "nonce-1",
      encrypted,
      signature,
    )).toBe(false);
  });

  it("decrypts a payload and returns the message", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>");

    expect(decryptCallbackPayload(
      TEST_ENCODING_AES_KEY,
      encrypted,
      TEST_CORP_ID,
    )).toBe("<xml>ok</xml>");
  });

  it("rejects a mismatched CorpID", () => {
    const encrypted = encryptWeComMessage("<xml>ok</xml>", "other-corp");

    expect(() => decryptCallbackPayload(
      TEST_ENCODING_AES_KEY,
      encrypted,
      TEST_CORP_ID,
    )).toThrowError(WeComCallbackError);
  });

  it("rejects an invalid encoding AES key", () => {
    expect(() => decryptCallbackPayload(
      "too-short",
      encryptWeComMessage("<xml>ok</xml>"),
      TEST_CORP_ID,
    )).toThrowError(WeComCallbackError);
  });
});
```

- [ ] **Step 4: 运行测试确认失败**

Run:

```bash
npx vitest run test/wecom/callback-crypto.test.ts
```

Expected: FAIL，报错 `Failed to resolve import "../../src/wecom/callback-crypto.js"`。

- [ ] **Step 5: 实现回调加密模块**

Create `src/wecom/callback-crypto.ts`：

```ts
import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";

export class WeComCallbackError extends Error {
  constructor(
    message: string,
    readonly code: "INVALID_SIGNATURE" | "INVALID_PAYLOAD",
  ) {
    super(message);
    this.name = "WeComCallbackError";
  }
}

export function createCallbackSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
): string {
  return createHash("sha1")
    .update([token, timestamp, nonce, encrypted].sort().join(""))
    .digest("hex");
}

export function verifyCallbackSignature(
  token: string,
  timestamp: string,
  nonce: string,
  encrypted: string,
  signature: string,
): boolean {
  const expected = Buffer.from(
    createCallbackSignature(token, timestamp, nonce, encrypted),
    "utf8",
  );
  const actual = Buffer.from(signature, "utf8");

  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function decryptCallbackPayload(
  encodingAesKey: string,
  encrypted: string,
  expectedCorpId: string,
): string {
  const normalizedKey = encodingAesKey.endsWith("=")
    ? encodingAesKey
    : `${encodingAesKey}=`;
  const key = Buffer.from(normalizedKey, "base64");
  if (key.length !== 32) {
    throw new WeComCallbackError(
      "Encoding AES key is invalid.",
      "INVALID_PAYLOAD",
    );
  }

  let decrypted: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-cbc", key, key.subarray(0, 16));
    decipher.setAutoPadding(false);
    decrypted = Buffer.concat([
      decipher.update(Buffer.from(encrypted, "base64")),
      decipher.final(),
    ]);
  } catch {
    throw new WeComCallbackError(
      "Callback payload could not be decrypted.",
      "INVALID_PAYLOAD",
    );
  }

  const padding = decrypted.at(-1);
  if (
    padding === undefined
    || padding < 1
    || padding > 32
    || padding > decrypted.length
  ) {
    throw new WeComCallbackError(
      "Callback payload has invalid padding.",
      "INVALID_PAYLOAD",
    );
  }
  for (let index = decrypted.length - padding; index < decrypted.length; index += 1) {
    if (decrypted[index] !== padding) {
      throw new WeComCallbackError(
        "Callback payload has invalid padding.",
        "INVALID_PAYLOAD",
      );
    }
  }

  const content = decrypted.subarray(0, decrypted.length - padding);
  if (content.length < 20) {
    throw new WeComCallbackError(
      "Callback payload is too short.",
      "INVALID_PAYLOAD",
    );
  }
  const messageLength = content.readUInt32BE(16);
  if (20 + messageLength > content.length) {
    throw new WeComCallbackError(
      "Callback payload length is invalid.",
      "INVALID_PAYLOAD",
    );
  }

  const message = content.subarray(20, 20 + messageLength).toString("utf8");
  const receiveId = content.subarray(20 + messageLength).toString("utf8");
  if (receiveId !== expectedCorpId) {
    throw new WeComCallbackError(
      "Callback CorpID does not match.",
      "INVALID_PAYLOAD",
    );
  }

  return message;
}
```

- [ ] **Step 6: 运行测试确认通过**

Run:

```bash
npx vitest run test/wecom/callback-crypto.test.ts
```

Expected: PASS，4 个测试通过。

- [ ] **Step 7: 提交**

```bash
git add package.json package-lock.json src/wecom/callback-crypto.ts test/wecom/fixtures.ts test/wecom/callback-crypto.test.ts
git commit -m "feat: add WeCom callback signature and decryption helpers" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 企业微信审批 API 客户端

**Files:**
- Create: `src/wecom/client.ts`
- Test: `test/wecom/client.test.ts`

**Interfaces:**
- Consumes: 无。
- Produces:
  - `interface WeComApprovalControl { control: string; id: string; title?: string; value?: unknown }`
  - `interface WeComApprovalDetail { sp_no?: string; sp_name?: string; sp_status?: number; template_id?: string; apply_time?: number; applyer?: { userid?: string; [key: string]: unknown }; apply_data?: { contents?: WeComApprovalControl[] }; sp_record?: Array<Record<string, unknown>>; [key: string]: unknown }`
  - `interface WeComApprovalDetailClient { getApprovalDetail(spNo: string): Promise<WeComApprovalDetail> }`
  - `class WeComError extends Error`，`code: "INVALID_REQUEST" | "PROVIDER_ERROR" | "PROVIDER_NOT_CONFIGURED" | "CALLBACK_TIMEOUT"`。
  - `class WeComClient implements WeComApprovalDetailClient`，构造参数 `{ corpId: string; corpSecret: string; baseUrl?: string; fetch?: typeof globalThis.fetch; now?: () => number }`。

- [ ] **Step 1: 写失败的测试**

Create `test/wecom/client.test.ts`：

```ts
import { describe, expect, it, vi } from "vitest";

import { WeComClient, WeComError } from "../../src/wecom/client.js";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("WeComClient", () => {
  it("caches the access token across approval detail requests", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = input.toString();
      if (url.includes("/cgi-bin/gettoken")) {
        return jsonResponse({
          errcode: 0,
          access_token: "token-1",
          expires_in: 7200,
        });
      }
      return jsonResponse({
        errcode: 0,
        info: { sp_no: "SP-1", sp_status: 2, template_id: "TPL-1" },
      });
    });
    const client = new WeComClient({
      corpId: "corp",
      corpSecret: "secret",
      fetch,
      now: () => 1_000_000,
    });

    const first = await client.getApprovalDetail("SP-1");
    const second = await client.getApprovalDetail("SP-2");

    expect(first).toMatchObject({ sp_no: "SP-1", sp_status: 2 });
    expect(second).toMatchObject({ sp_no: "SP-1" });
    expect(fetch).toHaveBeenCalledTimes(3);

    const tokenUrl = fetch.mock.calls[0]![0].toString();
    expect(tokenUrl).toContain("/cgi-bin/gettoken");
    expect(tokenUrl).toContain("corpid=corp");
    expect(tokenUrl).toContain("corpsecret=secret");

    const detailCall = fetch.mock.calls[1]!;
    expect(detailCall[0].toString()).toContain(
      "/cgi-bin/oa/getapprovaldetail?access_token=token-1",
    );
    expect(detailCall[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ sp_no: "SP-1" }),
    });
  });

  it("refreshes the token after expiry", async () => {
    let now = 1_000_000;
    let tokenCount = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (input.toString().includes("/cgi-bin/gettoken")) {
        tokenCount += 1;
        return jsonResponse({
          errcode: 0,
          access_token: `token-${tokenCount}`,
          expires_in: 7200,
        });
      }
      return jsonResponse({ errcode: 0, info: { sp_no: "SP-1" } });
    });
    const client = new WeComClient({
      corpId: "corp",
      corpSecret: "secret",
      fetch,
      now: () => now,
    });

    await client.getApprovalDetail("SP-1");
    now += 7200 * 1000;
    await client.getApprovalDetail("SP-1");

    expect(tokenCount).toBe(2);
  });

  it("maps WeCom error codes to provider errors", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (input.toString().includes("/cgi-bin/gettoken")) {
        return jsonResponse({ errcode: 0, access_token: "token-1", expires_in: 7200 });
      }
      return jsonResponse({ errcode: 40001, errmsg: "invalid credential" });
    });
    const client = new WeComClient({
      corpId: "corp",
      corpSecret: "secret",
      fetch,
    });

    await expect(client.getApprovalDetail("SP-1"))
      .rejects.toEqual(expect.objectContaining<Partial<WeComError>>({
        code: "PROVIDER_ERROR",
      }));
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/wecom/client.test.ts
```

Expected: FAIL，`Cannot find module '../../src/wecom/client.js'`。

- [ ] **Step 3: 实现客户端**

Create `src/wecom/client.ts`：

```ts
export interface WeComApprovalControl {
  control: string;
  id: string;
  title?: string;
  value?: unknown;
}

export interface WeComApprovalDetail {
  sp_no?: string;
  sp_name?: string;
  sp_status?: number;
  template_id?: string;
  apply_time?: number;
  applyer?: { userid?: string; [key: string]: unknown };
  apply_data?: { contents?: WeComApprovalControl[] };
  sp_record?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

export interface WeComApprovalDetailClient {
  getApprovalDetail(spNo: string): Promise<WeComApprovalDetail>;
}

export class WeComError extends Error {
  constructor(
    message: string,
    readonly code:
      | "INVALID_REQUEST"
      | "PROVIDER_ERROR"
      | "PROVIDER_NOT_CONFIGURED"
      | "CALLBACK_TIMEOUT",
  ) {
    super(message);
    this.name = "WeComError";
  }
}

export interface WeComClientOptions {
  corpId: string;
  corpSecret: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

const DEFAULT_BASE_URL = "https://qyapi.weixin.qq.com";
const REQUEST_TIMEOUT_MS = 3_000;
const TOKEN_REFRESH_MARGIN_SECONDS = 300;

export class WeComClient implements WeComApprovalDetailClient {
  private readonly corpId: string;
  private readonly corpSecret: string;
  private readonly baseUrl: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private token: { value: string; expiresAt: number } | undefined;
  private tokenPromise: Promise<string> | undefined;

  constructor(options: WeComClientOptions) {
    this.corpId = options.corpId;
    this.corpSecret = options.corpSecret;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  async getApprovalDetail(spNo: string): Promise<WeComApprovalDetail> {
    const token = await this.getAccessToken();
    const url = new URL("/cgi-bin/oa/getapprovaldetail", this.baseUrl);
    url.searchParams.set("access_token", token);

    let response: Response;
    try {
      response = await this.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sp_no: spNo }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WeComError("WeCom could not be reached.", "PROVIDER_ERROR");
    }

    if (!response.ok) {
      throw new WeComError(
        `WeCom rejected the approval request with status ${response.status}.`,
        "PROVIDER_ERROR",
      );
    }

    const payload: unknown = await response.json().catch(() => undefined);
    if (!isRecord(payload) || payload.errcode !== 0) {
      throw new WeComError(
        "WeCom returned an invalid approval response.",
        "PROVIDER_ERROR",
      );
    }
    if (!isRecord(payload.info)) {
      throw new WeComError(
        "WeCom returned an invalid approval response.",
        "PROVIDER_ERROR",
      );
    }

    return payload.info as WeComApprovalDetail;
  }

  private async getAccessToken(): Promise<string> {
    const now = this.now();
    if (this.token !== undefined && this.token.expiresAt > now) {
      return this.token.value;
    }
    if (this.tokenPromise !== undefined) {
      return this.tokenPromise;
    }

    this.tokenPromise = this.requestAccessToken().finally(() => {
      this.tokenPromise = undefined;
    });
    return this.tokenPromise;
  }

  private async requestAccessToken(): Promise<string> {
    const url = new URL("/cgi-bin/gettoken", this.baseUrl);
    url.searchParams.set("corpid", this.corpId);
    url.searchParams.set("corpsecret", this.corpSecret);

    let response: Response;
    try {
      response = await this.fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new WeComError("WeCom could not be reached.", "PROVIDER_ERROR");
    }

    if (!response.ok) {
      throw new WeComError(
        `WeCom rejected the token request with status ${response.status}.`,
        "PROVIDER_ERROR",
      );
    }

    const payload: unknown = await response.json().catch(() => undefined);
    if (
      !isRecord(payload)
      || payload.errcode !== 0
      || typeof payload.access_token !== "string"
      || payload.access_token.length === 0
      || typeof payload.expires_in !== "number"
      || !Number.isSafeInteger(payload.expires_in)
      || payload.expires_in <= 0
    ) {
      throw new WeComError(
        "WeCom returned an invalid token response.",
        "PROVIDER_ERROR",
      );
    }

    const ttlSeconds = Math.max(
      payload.expires_in - TOKEN_REFRESH_MARGIN_SECONDS,
      60,
    );
    this.token = {
      value: payload.access_token,
      expiresAt: this.now() + ttlSeconds * 1000,
    };
    return payload.access_token;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
```

- [ ] **Step 4: 运行测试确认通过**

Run:

```bash
npx vitest run test/wecom/client.test.ts
```

Expected: PASS，3 个测试通过。

- [ ] **Step 5: 提交**

```bash
git add src/wecom/client.ts test/wecom/client.test.ts
git commit -m "feat: add WeCom approval API client with token caching" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 审批表单映射

**Files:**
- Create: `src/wecom/mapping.ts`
- Test: `test/wecom/mapping.test.ts`

**Interfaces:**
- Consumes:
  - `WeComApprovalDetail`、`WeComApprovalControl` from `./client.js`。
  - `ApprovalMappingConfig`、`FieldSource` from `./contracts.js`（Task 5 创建；本任务先在测试中用字面量对象，类型将在 Task 5 接入）。
- Produces:
  - `flattenApprovalControls(detail: WeComApprovalDetail): Map<string, unknown>`
  - `buildApprovalMeta(detail: WeComApprovalDetail, callbackInfo?: Record<string, unknown>): Record<string, unknown>`
  - `buildRow(fields: Record<string, FieldSource>, controls: Map<string, unknown>, meta: Record<string, unknown>): Record<string, unknown>`
  - `stringValue(value: unknown): string | undefined`
  - `numberValue(value: unknown): number | undefined`

> 注意：本任务先创建 `src/wecom/contracts.ts` 中 `FieldSource` 所需的最小类型，Task 5 再扩展为完整 Zod schema。为避免循环依赖，`mapping.ts` 从 `./contracts.js` 导入类型；Task 5 会实现该文件。**本任务必须同时创建 `src/wecom/contracts.ts` 的最小版本**（见 Step 3）。

- [ ] **Step 1: 写失败的测试**

Create `test/wecom/mapping.test.ts`：

```ts
import { describe, expect, it } from "vitest";

import {
  buildApprovalMeta,
  buildRow,
  flattenApprovalControls,
  numberValue,
  stringValue,
} from "../../src/wecom/mapping.js";
import type { FieldSource } from "../../src/wecom/contracts.js";

describe("approval mapping", () => {
  it("flattens supported control types", () => {
    const controls = flattenApprovalControls({
      apply_data: {
        contents: [
          { control: "Text", id: "student_id", value: { text: "12345" } },
          { control: "Number", id: "new_grade", value: { new_number: "88" } },
          { control: "Money", id: "amount", value: { new_money: "10.5" } },
          { control: "Date", id: "effective", value: { new_date: "2026-01-01" } },
          {
            control: "Selector",
            id: "section",
            value: { selected_number: "678", selected_name: "Math 1" },
          },
          {
            control: "Table",
            id: "rows",
            value: { children: [{ id: "1" }] },
          },
        ],
      },
    });

    expect(controls.get("student_id")).toBe("12345");
    expect(controls.get("new_grade")).toBe("88");
    expect(controls.get("amount")).toBe("10.5");
    expect(controls.get("effective")).toBe("2026-01-01");
    expect(controls.get("section")).toBe("678");
    expect(controls.get("rows")).toBe(JSON.stringify({ children: [{ id: "1" }] }));
  });

  it("builds a row from control, meta, and constant sources", () => {
    const fields: Record<string, FieldSource> = {
      sp_no: { meta: "spNo" },
      studentid: { control: "student_id" },
      status: { value: "pending" },
      missing: { control: "absent" },
    };
    const row = buildRow(
      fields,
      new Map([["student_id", "12345"]]),
      { spNo: "SP-1" },
    );

    expect(row).toEqual({
      sp_no: "SP-1",
      studentid: "12345",
      status: "pending",
    });
  });

  it("reads nested meta paths and exposes raw detail", () => {
    const meta = buildApprovalMeta(
      {
        sp_no: "SP-1",
        sp_name: "Grade change",
        sp_status: 2,
        template_id: "TPL-1",
        apply_time: 1700000000,
        applyer: { userid: "teacher1" },
        sp_record: [{ approve_time: 1700000100 }],
      },
      { SpStatus: 2 },
    );

    expect(meta).toMatchObject({
      spNo: "SP-1",
      templateId: "TPL-1",
      spName: "Grade change",
      spStatus: 2,
      applyTime: 1700000000,
      finishTime: 1700000100,
      applyer: { userid: "teacher1" },
    });
    expect(String(meta.$raw)).toContain('"sp_no":"SP-1"');
  });

  it("normalizes string and number values", () => {
    expect(stringValue(123)).toBe("123");
    expect(stringValue("  ")).toBeUndefined();
    expect(numberValue("88")).toBe(88);
    expect(numberValue("not-a-number")).toBeUndefined();
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/wecom/mapping.test.ts
```

Expected: FAIL，`Cannot find module '../../src/wecom/mapping.js'`。

- [ ] **Step 3: 创建最小 contracts 类型**

Create `src/wecom/contracts.ts`（最小版本，Task 5 扩展）：

```ts
export type FieldSource =
  | { control: string }
  | { meta: string }
  | { value: unknown };
```

- [ ] **Step 4: 实现映射模块**

Create `src/wecom/mapping.ts`：

```ts
import type {
  WeComApprovalControl,
  WeComApprovalDetail,
} from "./client.js";
import type { FieldSource } from "./contracts.js";

export function flattenApprovalControls(
  detail: WeComApprovalDetail,
): Map<string, unknown> {
  const controls = new Map<string, unknown>();
  for (const item of detail.apply_data?.contents ?? []) {
    if (typeof item.id !== "string" || item.id.length === 0) {
      continue;
    }
    const value = flattenControlValue(item);
    if (value !== undefined) {
      controls.set(item.id, value);
    }
  }

  return controls;
}

export function buildApprovalMeta(
  detail: WeComApprovalDetail,
  callbackInfo: Record<string, unknown> = {},
): Record<string, unknown> {
  const applyer = isRecord(detail.applyer) ? detail.applyer : undefined;
  return {
    spNo:
      stringValue(detail.sp_no)
      ?? stringValue(callbackInfo.SpNoStr)
      ?? stringValue(callbackInfo.SpNo),
    templateId:
      stringValue(detail.template_id) ?? stringValue(callbackInfo.TemplateId),
    spName: stringValue(detail.sp_name) ?? stringValue(callbackInfo.SpName),
    spStatus:
      numberValue(detail.sp_status) ?? numberValue(callbackInfo.SpStatus),
    applyTime: numberValue(detail.apply_time),
    finishTime: findFinishTime(detail),
    applyer,
    $raw: JSON.stringify(detail),
  };
}

export function buildRow(
  fields: Record<string, FieldSource>,
  controls: Map<string, unknown>,
  meta: Record<string, unknown>,
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [column, source] of Object.entries(fields)) {
    const value = resolveSource(source, controls, meta);
    if (value !== undefined) {
      row[column] = value;
    }
  }

  return row;
}

export function stringValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return undefined;
}

export function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  return undefined;
}

function flattenControlValue(control: WeComApprovalControl): unknown {
  const value = control.value;
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    return value;
  }

  switch (control.control) {
    case "Text":
      return stringValue(value.text);
    case "Number":
      return stringValue(value.new_number);
    case "Money":
      return stringValue(value.new_money);
    case "Date":
      return stringValue(value.new_date);
    case "Selector":
      return stringValue(value.selected_number)
        ?? stringValue(value.selected_name);
    default:
      return JSON.stringify(value);
  }
}

function resolveSource(
  source: FieldSource,
  controls: Map<string, unknown>,
  meta: Record<string, unknown>,
): unknown {
  if ("control" in source) {
    return controls.get(source.control);
  }
  if ("meta" in source) {
    return readMeta(meta, source.meta);
  }

  return source.value;
}

function readMeta(meta: Record<string, unknown>, path: string): unknown {
  let current: unknown = meta;
  for (const segment of path.split(".")) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }

  return current;
}

function findFinishTime(detail: WeComApprovalDetail): number | undefined {
  const records = detail.sp_record;
  if (!Array.isArray(records)) {
    return undefined;
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!isRecord(record)) {
      continue;
    }
    const value = numberValue(record.approve_time) ?? numberValue(record.spe_time);
    if (value !== undefined) {
      return value;
    }
  }

  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
```

- [ ] **Step 5: 运行测试确认通过**

Run:

```bash
npx vitest run test/wecom/mapping.test.ts
```

Expected: PASS，4 个测试通过。

- [ ] **Step 6: 提交**

```bash
git add src/wecom/contracts.ts src/wecom/mapping.ts test/wecom/mapping.test.ts
git commit -m "feat: map WeCom approval controls to PowerSchool columns" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: PowerSchool schema table 客户端

**Files:**
- Create: `src/powerschool/schema-client.ts`
- Test: `test/powerschool/schema-client.test.ts`

**Interfaces:**
- Consumes: `PowerSchoolService`、`PowerSchoolError` from `./service.js`。
- Produces:
  - `interface SchemaTableClient { queryRows(table: string, filter: string): Promise<Record<string, unknown>[]>; createRow(table: string, row: Record<string, unknown>): Promise<Record<string, unknown>>; updateRow(table: string, id: string | number, row: Record<string, unknown>): Promise<void> }`
  - `class PowerSchoolSchemaClient implements SchemaTableClient`，构造参数 `{ baseUrl: string; clientId: string; clientSecret: string; fetch?: typeof globalThis.fetch; now?: () => number }`。

- [ ] **Step 1: 写失败的测试**

Create `test/powerschool/schema-client.test.ts`：

```ts
import { describe, expect, it, vi } from "vitest";

import { PowerSchoolError } from "../../src/powerschool/service.js";
import { PowerSchoolSchemaClient } from "../../src/powerschool/schema-client.js";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("PowerSchoolSchemaClient", () => {
  it("queries a table, squashes nested rows, and caches the token", async () => {
    let now = 1_000_000;
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = input.toString();
      if (url.endsWith("/oauth/access_token/")) {
        return jsonResponse({
          access_token: "ps-token",
          token_type: "Bearer",
          expires_in: 2592000,
        });
      }
      if (init?.method === "GET") {
        return jsonResponse({
          record: [
            { id: 9, tables: { u_log: { sp_no: "SP-1", status: 2 } } },
          ],
        });
      }
      return jsonResponse({ record: [{ id: 10, sp_no: "SP-1" }] });
    });
    const client = new PowerSchoolSchemaClient({
      baseUrl: "https://school.example.com/admin/home.html",
      clientId: "client-id",
      clientSecret: "client-secret",
      fetch,
      now: () => now,
    });

    const rows = await client.queryRows("u_log", "sp_no==SP-1");
    await client.queryRows("u_log", "sp_no==SP-1");

    expect(rows).toEqual([{ id: 9, sp_no: "SP-1", status: 2 }]);
    const tokenCalls = fetch.mock.calls.filter(([input]) =>
      input.toString().endsWith("/oauth/access_token/")
    );
    expect(tokenCalls).toHaveLength(1);

    const queryCall = fetch.mock.calls.find(([input, init]) =>
      input.toString().includes("/ws/schema/table/u_log") && init?.method === "GET"
    );
    expect(queryCall?.[0].toString()).toBe(
      "https://school.example.com/ws/schema/table/u_log?q=sp_no%3D%3DSP-1",
    );
    expect(queryCall?.[1]).toMatchObject({
      headers: expect.objectContaining({
        authorization: "Bearer ps-token",
        accept: "application/json",
      }),
    });

    now += 2592000 * 1000;
    await client.queryRows("u_log", "sp_no==SP-1");
    expect(fetch.mock.calls.filter(([input]) =>
      input.toString().endsWith("/oauth/access_token/")
    )).toHaveLength(2);
  });

  it("creates and updates rows with JSON bodies", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (input.toString().endsWith("/oauth/access_token/")) {
        return jsonResponse({
          access_token: "ps-token",
          token_type: "Bearer",
          expires_in: 2592000,
        });
      }
      return jsonResponse({ record: [{ id: 11, sp_no: "SP-1" }] });
    });
    const client = new PowerSchoolSchemaClient({
      baseUrl: "https://school.example.com",
      clientId: "client-id",
      clientSecret: "client-secret",
      fetch,
    });

    const created = await client.createRow("u_log", { sp_no: "SP-1" });
    await client.updateRow("u_log", 11, { status: 2 });

    expect(created).toEqual({ id: 11, sp_no: "SP-1" });
    const post = fetch.mock.calls.find(([input, init]) =>
      input.toString().includes("/ws/schema/table/u_log")
      && init?.method === "POST"
    );
    expect(post?.[0].toString()).toBe(
      "https://school.example.com/ws/schema/table/u_log",
    );
    expect(post?.[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ sp_no: "SP-1" }),
      headers: expect.objectContaining({ "content-type": "application/json" }),
    });
    const put = fetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(put?.[0].toString()).toBe(
      "https://school.example.com/ws/schema/table/u_log/11",
    );
    expect(put?.[1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ status: 2 }),
    });
  });

  it("rejects non-2xx responses with a provider error", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (input.toString().endsWith("/oauth/access_token/")) {
        return jsonResponse({
          access_token: "ps-token",
          token_type: "Bearer",
          expires_in: 2592000,
        });
      }
      return new Response("denied", { status: 403 });
    });
    const client = new PowerSchoolSchemaClient({
      baseUrl: "https://school.example.com",
      clientId: "client-id",
      clientSecret: "client-secret",
      fetch,
    });

    await expect(client.queryRows("u_log", "sp_no==SP-1"))
      .rejects.toEqual(expect.objectContaining<Partial<PowerSchoolError>>({
        code: "PROVIDER_ERROR",
      }));
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/powerschool/schema-client.test.ts
```

Expected: FAIL，`Cannot find module '../../src/powerschool/schema-client.js'`。

- [ ] **Step 3: 实现 schema 客户端**

Create `src/powerschool/schema-client.ts`：

```ts
import { PowerSchoolError, PowerSchoolService } from "./service.js";

export interface SchemaTableClient {
  queryRows(
    table: string,
    filter: string,
  ): Promise<Record<string, unknown>[]>;
  createRow(
    table: string,
    row: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  updateRow(
    table: string,
    id: string | number,
    row: Record<string, unknown>,
  ): Promise<void>;
}

export interface PowerSchoolSchemaClientOptions {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

const REQUEST_TIMEOUT_MS = 3_000;
const TOKEN_REFRESH_MARGIN_SECONDS = 300;

export class PowerSchoolSchemaClient implements SchemaTableClient {
  private readonly baseUrl: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly powerSchool: PowerSchoolService;
  private token: { value: string; expiresAt: number } | undefined;
  private tokenPromise: Promise<string> | undefined;

  constructor(options: PowerSchoolSchemaClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.fetch = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
    this.powerSchool = new PowerSchoolService(this.fetch);
  }

  async queryRows(
    table: string,
    filter: string,
  ): Promise<Record<string, unknown>[]> {
    const path = `/ws/schema/table/${encodeURIComponent(table)}`
      + `?q=${encodeURIComponent(filter)}`;
    const payload = await this.send(path, "GET");

    return normalizeRecordList(payload, table);
  }

  async createRow(
    table: string,
    row: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const payload = await this.send(
      `/ws/schema/table/${encodeURIComponent(table)}`,
      "POST",
      row,
    );

    return normalizeSingleRecord(payload, table);
  }

  async updateRow(
    table: string,
    id: string | number,
    row: Record<string, unknown>,
  ): Promise<void> {
    await this.send(
      `/ws/schema/table/${encodeURIComponent(table)}/${encodeURIComponent(String(id))}`,
      "PUT",
      row,
    );
  }

  private async send(
    path: string,
    method: "GET" | "POST" | "PUT",
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const token = await this.getAccessToken();
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: "application/json",
    };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      throw new PowerSchoolError(
        "PowerSchool could not be reached.",
        "PROVIDER_ERROR",
      );
    }

    if (!response.ok) {
      throw new PowerSchoolError(
        `PowerSchool schema request failed with status ${response.status}.`,
        "PROVIDER_ERROR",
      );
    }
    if (response.status === 204) {
      return undefined;
    }

    return response.json().catch(() => undefined);
  }

  private async getAccessToken(): Promise<string> {
    const now = this.now();
    if (this.token !== undefined && this.token.expiresAt > now) {
      return this.token.value;
    }
    if (this.tokenPromise !== undefined) {
      return this.tokenPromise;
    }

    this.tokenPromise = this.requestAccessToken().finally(() => {
      this.tokenPromise = undefined;
    });
    return this.tokenPromise;
  }

  private async requestAccessToken(): Promise<string> {
    const result = await this.powerSchool.getAccessToken({
      baseUrl: this.baseUrl,
      clientId: this.clientId,
      clientSecret: this.clientSecret,
    });
    const ttlSeconds = Math.max(
      result.expiresIn - TOKEN_REFRESH_MARGIN_SECONDS,
      60,
    );
    this.token = {
      value: result.accessToken,
      expiresAt: this.now() + ttlSeconds * 1000,
    };

    return result.accessToken;
  }
}

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PowerSchoolError(
      "baseUrl must be a valid HTTP or HTTPS URL.",
      "INVALID_REQUEST",
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new PowerSchoolError(
      "baseUrl must be a valid HTTP or HTTPS URL.",
      "INVALID_REQUEST",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new PowerSchoolError(
      "baseUrl must not contain credentials.",
      "INVALID_REQUEST",
    );
  }

  return url.origin;
}

function normalizeRecordList(
  payload: unknown,
  table: string,
): Record<string, unknown>[] {
  if (!isRecord(payload) || !Array.isArray(payload.record)) {
    return [];
  }

  return payload.record
    .filter(isRecord)
    .map((item) => squashRecord(item, table));
}

function normalizeSingleRecord(
  payload: unknown,
  table: string,
): Record<string, unknown> {
  if (!isRecord(payload)) {
    return {};
  }
  if (Array.isArray(payload.record) && payload.record.length === 1) {
    const first = payload.record[0];
    if (isRecord(first)) {
      return squashRecord(first, table);
    }
  }

  return squashRecord(payload, table);
}

function squashRecord(
  item: Record<string, unknown>,
  table: string,
): Record<string, unknown> {
  if (isRecord(item.tables) && isRecord(item.tables[table])) {
    return {
      ...(item.id === undefined ? {} : { id: item.id }),
      ...item.tables[table],
    };
  }

  return item;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
```

- [ ] **Step 4: 运行测试确认通过**

Run:

```bash
npx vitest run test/powerschool/schema-client.test.ts
```

Expected: PASS，3 个测试通过。

- [ ] **Step 5: 提交**

```bash
git add src/powerschool/schema-client.ts test/powerschool/schema-client.test.ts
git commit -m "feat: add PowerSchool schema table client" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: 配置与 Zod 契约

**Files:**
- Modify: `src/wecom/contracts.ts`
- Modify: `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Consumes: `FieldSource`（Task 3 的最小类型将扩展）、`ApprovalMappingConfig`。
- Produces:
  - `fieldSourceSchema`、`approvalMappingConfigSchema`、`syncApprovalRequestSchema`、`callbackVerificationQuerySchema`、`callbackEventQuerySchema`
  - `type ApprovalMappingConfig`
  - `type CallbackVerificationQuery`、`CallbackEventQuery`
  - `type SyncApprovalRequest`
  - `loadWeComApprovalConfig(environment?): WeComApprovalConfig | undefined`
  - `loadPowerSchoolCredentials(environment?): PowerSchoolCredentials | undefined`
  - `interface WeComApprovalConfig { corpId: string; corpSecret: string; callbackToken: string; callbackEncodingAesKey: string; apiBaseUrl: string; mapping: ApprovalMappingConfig }`
  - `interface PowerSchoolCredentials { baseUrl: string; clientId: string; clientSecret: string }`

- [ ] **Step 1: 写失败的配置测试**

在 `test/config.test.ts` 的 import 中加入：

```ts
  loadPowerSchoolCredentials,
  loadWeComApprovalConfig,
```

在 `describe("configuration", ...)` 内新增：

```ts
  it("loads WeCom approval and PowerSchool credentials from the environment", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      approvedStatus: 2,
      tables: { log: "u_log", pending: "u_pending" },
      logFields: {
        sp_no: { meta: "spNo" },
        status: { meta: "spStatus" },
      },
      pendingFields: {
        sp_no: { meta: "spNo" },
        studentid: { control: "student_id" },
        status: { value: "pending" },
      },
    }));

    expect(loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY:
        Buffer.alloc(32, 7).toString("base64").slice(0, 43),
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toMatchObject({
      corpId: "corp",
      corpSecret: "secret",
      callbackToken: "token",
      apiBaseUrl: "https://qyapi.weixin.qq.com",
      mapping: {
        templateId: "TPL-1",
        tables: { log: "u_log", pending: "u_pending" },
      },
    });

    expect(loadPowerSchoolCredentials({
      POWERSCHOOL_BASE_URL: "https://school.example.com/admin/home.html",
      POWERSCHOOL_CLIENT_ID: "client-id",
      POWERSCHOOL_CLIENT_SECRET: "client-secret",
    })).toEqual({
      baseUrl: "https://school.example.com",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
  });

  it("returns undefined when WeCom or PowerSchool settings are absent", () => {
    expect(loadWeComApprovalConfig({})).toBeUndefined();
    expect(loadPowerSchoolCredentials({})).toBeUndefined();
  });

  it("rejects partial WeCom settings", () => {
    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
    })).toThrowError("must be provided together");
  });

  it("rejects an invalid WeCom encoding AES key", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      tables: { log: "u_log", pending: "u_pending" },
      logFields: { sp_no: { meta: "spNo" } },
      pendingFields: { sp_no: { meta: "spNo" } },
    }));

    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY: "short",
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toThrowError("43 characters");
  });

  it("requires sp_no in both approval mappings", () => {
    const directory = mkdtempSync(join(tmpdir(), "ykps-wecom-"));
    temporaryDirectories.push(directory);
    const mappingPath = join(directory, "wecom-approval.json");
    writeFileSync(mappingPath, JSON.stringify({
      templateId: "TPL-1",
      tables: { log: "u_log", pending: "u_pending" },
      logFields: { status: { meta: "spStatus" } },
      pendingFields: { sp_no: { meta: "spNo" } },
    }));

    expect(() => loadWeComApprovalConfig({
      WECOM_CORP_ID: "corp",
      WECOM_CORP_SECRET: "secret",
      WECOM_CALLBACK_TOKEN: "token",
      WECOM_CALLBACK_ENCODING_AES_KEY:
        Buffer.alloc(32, 7).toString("base64").slice(0, 43),
      WECOM_APPROVAL_CONFIG_FILE: mappingPath,
    })).toThrowError("sp_no");
  });
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/config.test.ts
```

Expected: FAIL，`loadWeComApprovalConfig is not a function`。

- [ ] **Step 3: 扩展 contracts**

Replace `src/wecom/contracts.ts` with：

```ts
import { z } from "zod/v4";

export const fieldSourceSchema = z.union([
  z.strictObject({ control: z.string().trim().min(1) }),
  z.strictObject({ meta: z.string().trim().min(1) }),
  z.strictObject({
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  }),
]);

export type FieldSource = z.infer<typeof fieldSourceSchema>;

export const approvalMappingConfigSchema = z.strictObject({
  templateId: z.string().trim().min(1),
  approvedStatus: z.number().int().positive().default(2),
  tables: z.strictObject({
    log: z.string().trim().min(1),
    pending: z.string().trim().min(1),
  }),
  logFields: z.record(z.string(), fieldSourceSchema),
  pendingFields: z.record(z.string(), fieldSourceSchema),
});

export type ApprovalMappingConfig = z.infer<typeof approvalMappingConfigSchema>;

export const syncApprovalRequestSchema = z.strictObject({
  spNo: z.string().trim().min(1).max(128)
    .regex(/^[A-Za-z0-9_-]+$/, "spNo contains unsupported characters."),
});

export type SyncApprovalRequest = z.infer<typeof syncApprovalRequestSchema>;

export const callbackVerificationQuerySchema = z.object({
  msg_signature: z.string().min(1),
  timestamp: z.string().min(1),
  nonce: z.string().min(1),
  echostr: z.string().min(1),
});

export type CallbackVerificationQuery = z.infer<
  typeof callbackVerificationQuerySchema
>;

export const callbackEventQuerySchema = z.object({
  msg_signature: z.string().min(1),
  timestamp: z.string().min(1),
  nonce: z.string().min(1),
});

export type CallbackEventQuery = z.infer<typeof callbackEventQuerySchema>;
```

- [ ] **Step 4: 扩展 config.ts**

在 `src/config.ts` 顶部 import 中加入：

```ts
import {
  approvalMappingConfigSchema,
  type ApprovalMappingConfig,
} from "./wecom/contracts.js";
```

在 `HttpConfig` 之后加入：

```ts
export interface WeComApprovalConfig {
  corpId: string;
  corpSecret: string;
  callbackToken: string;
  callbackEncodingAesKey: string;
  apiBaseUrl: string;
  mapping: ApprovalMappingConfig;
}

export interface PowerSchoolCredentials {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
}
```

在 `loadHttpConfig` 之前加入：

```ts
export function loadPowerSchoolCredentials(
  environment: NodeJS.ProcessEnv = process.env,
): PowerSchoolCredentials | undefined {
  const baseUrl = optionalValue(environment.POWERSCHOOL_BASE_URL);
  const clientId = optionalValue(environment.POWERSCHOOL_CLIENT_ID);
  const clientSecret = optionalValue(environment.POWERSCHOOL_CLIENT_SECRET);

  if (baseUrl === undefined && clientId === undefined && clientSecret === undefined) {
    return undefined;
  }
  if (baseUrl === undefined || clientId === undefined || clientSecret === undefined) {
    throw new ConfigurationError(
      "POWERSCHOOL_BASE_URL, POWERSCHOOL_CLIENT_ID and POWERSCHOOL_CLIENT_SECRET must be provided together.",
    );
  }

  return {
    baseUrl: normalizeHttpBaseUrl(baseUrl, "POWERSCHOOL_BASE_URL"),
    clientId,
    clientSecret,
  };
}

export function loadWeComApprovalConfig(
  environment: NodeJS.ProcessEnv = process.env,
): WeComApprovalConfig | undefined {
  const corpId = optionalValue(environment.WECOM_CORP_ID);
  const corpSecret = optionalValue(environment.WECOM_CORP_SECRET);
  const callbackToken = optionalValue(environment.WECOM_CALLBACK_TOKEN);
  const callbackEncodingAesKey = optionalValue(
    environment.WECOM_CALLBACK_ENCODING_AES_KEY,
  );

  if (
    corpId === undefined
    && corpSecret === undefined
    && callbackToken === undefined
    && callbackEncodingAesKey === undefined
  ) {
    return undefined;
  }
  if (
    corpId === undefined
    || corpSecret === undefined
    || callbackToken === undefined
    || callbackEncodingAesKey === undefined
  ) {
    throw new ConfigurationError(
      "WECOM_CORP_ID, WECOM_CORP_SECRET, WECOM_CALLBACK_TOKEN and WECOM_CALLBACK_ENCODING_AES_KEY must be provided together.",
    );
  }
  if (callbackEncodingAesKey.length !== 43) {
    throw new ConfigurationError(
      "WECOM_CALLBACK_ENCODING_AES_KEY must be 43 characters.",
    );
  }

  const mapping = loadWeComApprovalMapping(environment);
  if (mapping === undefined) {
    throw new ConfigurationError(
      "WECOM_APPROVAL_CONFIG_FILE is required when WeCom approval is enabled.",
    );
  }

  return {
    corpId,
    corpSecret,
    callbackToken,
    callbackEncodingAesKey,
    apiBaseUrl: normalizeHttpsUrl(
      environment.WECOM_API_BASE_URL ?? "https://qyapi.weixin.qq.com",
      "WECOM_API_BASE_URL",
    ),
    mapping,
  };
}

export function loadWeComApprovalMapping(
  environment: NodeJS.ProcessEnv = process.env,
): ApprovalMappingConfig | undefined {
  const filePath = optionalValue(environment.WECOM_APPROVAL_CONFIG_FILE);
  if (filePath === undefined) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const result = approvalMappingConfigSchema.safeParse(parsed);
    if (!result.success) {
      throw new ConfigurationError(
        `WECOM_APPROVAL_CONFIG_FILE is invalid: ${result.error.issues
          .map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`)
          .join("; ")}`,
      );
    }
    if (
      !("sp_no" in result.data.logFields)
      || !("sp_no" in result.data.pendingFields)
    ) {
      throw new ConfigurationError(
        "WECOM_APPROVAL_CONFIG_FILE must map the sp_no column in logFields and pendingFields.",
      );
    }

    return result.data;
  } catch (error) {
    if (error instanceof ConfigurationError) {
      throw error;
    }
    throw new ConfigurationError(
      `Could not load WECOM_APPROVAL_CONFIG_FILE: ${error instanceof Error ? error.message : "unknown error"}`,
    );
  }
}
```

把现有 `normalizeHttpsEndpoint` 改为调用通用函数，并在其后加入：

```ts
function normalizeHttpsUrl(value: string, name: string): string {
  let endpoint: URL;
  try {
    endpoint = new URL(value.trim());
  } catch (error) {
    throw new ConfigurationError(
      `${name} must be a valid URL: ${error instanceof Error ? error.message : "invalid URL"}`,
    );
  }

  if (endpoint.protocol !== "https:") {
    throw new ConfigurationError(`${name} must use HTTPS.`);
  }

  return endpoint.href.replace(/\/$/, "");
}

function normalizeHttpsEndpoint(value: string): string {
  return normalizeHttpsUrl(value, "AZURE_TRANSLATOR_ENDPOINT");
}

function normalizeHttpBaseUrl(value: string, name: string): string {
  let endpoint: URL;
  try {
    endpoint = new URL(value.trim());
  } catch {
    throw new ConfigurationError(
      `${name} must be a valid HTTP or HTTPS URL.`,
    );
  }
  if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
    throw new ConfigurationError(
      `${name} must be a valid HTTP or HTTPS URL.`,
    );
  }
  if (endpoint.username !== "" || endpoint.password !== "") {
    throw new ConfigurationError(`${name} must not contain credentials.`);
  }

  return endpoint.origin;
}
```

- [ ] **Step 5: 运行配置测试与类型检查**

Run:

```bash
npx vitest run test/config.test.ts test/wecom/mapping.test.ts
npm run typecheck
```

Expected: 测试全部 PASS，typecheck 通过。

- [ ] **Step 6: 提交**

```bash
git add src/config.ts src/wecom/contracts.ts test/config.test.ts
git commit -m "feat: load WeCom approval and PowerSchool schema configuration" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: 审批流程编排服务

**Files:**
- Create: `src/wecom/service.ts`
- Test: `test/wecom/service.test.ts`

**Interfaces:**
- Consumes:
  - `WeComApprovalDetailClient`、`WeComApprovalDetail`、`WeComError` from `./client.js`
  - `SchemaTableClient`、`ApprovalMappingConfig`、`CallbackVerificationQuery`、`CallbackEventQuery`、`FieldSource`
  - `PowerSchoolError` from `../powerschool/service.js`
  - `WeComCallbackError`、`verifyCallbackSignature`、`decryptCallbackPayload` from `./callback-crypto.js`
  - `buildApprovalMeta`、`buildRow`、`flattenApprovalControls`、`numberValue`、`stringValue` from `./mapping.js`
- Produces:
  - `interface WeComCallbackCredentials { token: string; encodingAesKey: string; corpId: string }`
  - `interface ApprovalSyncResult { spNo: string; templateId: string; status: number; logAction: "inserted" | "updated"; pendingAction: "inserted" | "skipped" | "not-approved" }`
  - `interface WeComApprovalHandler { verifyUrl(query: CallbackVerificationQuery): Promise<string>; handleCallback(query: CallbackEventQuery, body: string): Promise<void>; syncApproval(spNo: string): Promise<ApprovalSyncResult> }`
  - `interface WeComApprovalServiceOptions { client: WeComApprovalDetailClient; schema: SchemaTableClient; mapping: ApprovalMappingConfig; callback: WeComCallbackCredentials }`
  - `class WeComApprovalService implements WeComApprovalHandler`

- [ ] **Step 1: 写失败的服务测试**

Create `test/wecom/service.test.ts`：

```ts
import { describe, expect, it } from "vitest";

import type { WeComApprovalDetail, WeComApprovalDetailClient } from "../../src/wecom/client.js";
import type { ApprovalMappingConfig } from "../../src/wecom/contracts.js";
import {
  WeComApprovalService,
  type WeComApprovalServiceOptions,
} from "../../src/wecom/service.js";
import type { SchemaTableClient } from "../../src/powerschool/schema-client.js";
import {
  TEST_CALLBACK_TOKEN,
  TEST_CORP_ID,
  TEST_ENCODING_AES_KEY,
  approvalEventXml,
  buildEncryptedCallbackXml,
  encryptWeComMessage,
  signWeComCallback,
} from "./fixtures.js";

const mapping: ApprovalMappingConfig = {
  templateId: "TPL-1",
  approvedStatus: 2,
  tables: { log: "u_log", pending: "u_pending" },
  logFields: {
    sp_no: { meta: "spNo" },
    status: { meta: "spStatus" },
    raw_payload: { meta: "$raw" },
  },
  pendingFields: {
    sp_no: { meta: "spNo" },
    studentid: { control: "student_id" },
    new_grade: { control: "new_grade" },
    status: { value: "pending" },
  },
};

function detail(status: number): WeComApprovalDetail {
  return {
    sp_no: "SP-1",
    sp_name: "Grade change",
    sp_status: status,
    template_id: "TPL-1",
    apply_time: 1700000000,
    applyer: { userid: "teacher1" },
    apply_data: {
      contents: [
        { control: "Text", id: "student_id", value: { text: "12345" } },
        { control: "Text", id: "new_grade", value: { text: "A" } },
      ],
    },
    sp_record: [{ approve_time: 1700000100 }],
  };
}

class FakeSchemaTableClient implements SchemaTableClient {
  readonly rows = new Map<string, Record<string, unknown>[]>();
  nextId = 1;
  failTable: string | undefined;

  async queryRows(
    table: string,
    filter: string,
  ): Promise<Record<string, unknown>[]> {
    const spNo = /^sp_no==(.+)$/.exec(filter)?.[1];
    return (this.rows.get(table) ?? []).filter(
      (row) => spNo === undefined || row.sp_no === spNo,
    );
  }

  async createRow(
    table: string,
    row: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (table === this.failTable) {
      throw new Error(`failed to write ${table}`);
    }
    const created = { id: this.nextId, ...row };
    this.nextId += 1;
    this.rows.set(table, [...(this.rows.get(table) ?? []), created]);
    return created;
  }

  async updateRow(
    table: string,
    id: string | number,
    row: Record<string, unknown>,
  ): Promise<void> {
    const list = this.rows.get(table) ?? [];
    const index = list.findIndex((item) => item.id === id);
    if (index >= 0) {
      list[index] = { ...(list[index] ?? {}), ...row };
    }
  }
}

function createService(
  options: {
    detail?: WeComApprovalDetail;
    schema?: FakeSchemaTableClient;
    onDetail?: (spNo: string) => void | Promise<void>;
  } = {},
): { service: WeComApprovalService; schema: FakeSchemaTableClient } {
  const schema = options.schema ?? new FakeSchemaTableClient();
  const client: WeComApprovalDetailClient = {
    getApprovalDetail: async (spNo) => {
      await options.onDetail?.(spNo);
      return options.detail ?? detail(2);
    },
  };
  const service = new WeComApprovalService({
    client,
    schema,
    mapping,
    callback: {
      token: TEST_CALLBACK_TOKEN,
      encodingAesKey: TEST_ENCODING_AES_KEY,
      corpId: TEST_CORP_ID,
    },
  } satisfies WeComApprovalServiceOptions);

  return { service, schema };
}

async function sendCallback(
  service: WeComApprovalService,
  xml: string,
): Promise<void> {
  const callback = buildEncryptedCallbackXml(xml);
  await service.handleCallback(
    {
      msg_signature: callback.signature,
      timestamp: callback.timestamp,
      nonce: callback.nonce,
    },
    callback.body,
  );
}

describe("WeComApprovalService", () => {
  it("writes the log and pending rows for an approved approval", async () => {
    const { service, schema } = createService();

    await sendCallback(service, approvalEventXml());

    expect(schema.rows.get("u_log")).toHaveLength(1);
    expect(schema.rows.get("u_log")![0]).toMatchObject({
      sp_no: "SP-1",
      status: 2,
    });
    expect(schema.rows.get("u_pending")).toEqual([
      {
        id: 2,
        sp_no: "SP-1",
        studentid: "12345",
        new_grade: "A",
        status: "pending",
      },
    ]);
  });

  it("does not duplicate rows when the callback is repeated", async () => {
    const { service, schema } = createService();

    await sendCallback(service, approvalEventXml());
    await sendCallback(service, approvalEventXml());

    expect(schema.rows.get("u_log")).toHaveLength(1);
    expect(schema.rows.get("u_pending")).toHaveLength(1);
  });

  it("writes only the log for a rejected approval", async () => {
    const { service, schema } = createService({ detail: detail(3) });

    await sendCallback(service, approvalEventXml({ status: 3 }));

    expect(schema.rows.get("u_log")).toHaveLength(1);
    expect(schema.rows.get("u_log")![0]).toMatchObject({ status: 3 });
    expect(schema.rows.get("u_pending")).toBeUndefined();
  });

  it("ignores events for other templates without calling WeCom", async () => {
    let called = false;
    const { service, schema } = createService({
      onDetail: () => {
        called = true;
      },
    });

    await sendCallback(
      service,
      approvalEventXml({ templateId: "OTHER-TEMPLATE" }),
    );

    expect(called).toBe(false);
    expect(schema.rows.size).toBe(0);
  });

  it("propagates PowerSchool failures so the callback can be retried", async () => {
    const schema = new FakeSchemaTableClient();
    schema.failTable = "u_pending";
    const { service } = createService({ schema });

    await expect(sendCallback(service, approvalEventXml()))
      .rejects.toThrow("failed to write u_pending");
  });

  it("syncs an approval idempotently", async () => {
    const { service, schema } = createService();

    const first = await service.syncApproval("SP-1");
    const second = await service.syncApproval("SP-1");

    expect(first).toEqual({
      spNo: "SP-1",
      templateId: "TPL-1",
      status: 2,
      logAction: "inserted",
      pendingAction: "inserted",
    });
    expect(second).toEqual({
      spNo: "SP-1",
      templateId: "TPL-1",
      status: 2,
      logAction: "updated",
      pendingAction: "skipped",
    });
    expect(schema.rows.get("u_log")).toHaveLength(1);
    expect(schema.rows.get("u_pending")).toHaveLength(1);
  });

  it("serializes concurrent syncs for the same sp_no", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, schema } = createService({
      onDetail: async () => {
        await gate;
      },
    });

    const first = service.syncApproval("SP-1");
    const second = service.syncApproval("SP-1");
    release?.();

    const results = await Promise.all([first, second]);

    expect(results.map((result) => result.logAction)).toEqual([
      "inserted",
      "updated",
    ]);
    expect(results.map((result) => result.pendingAction)).toEqual([
      "inserted",
      "skipped",
    ]);
    expect(schema.rows.get("u_log")).toHaveLength(1);
    expect(schema.rows.get("u_pending")).toHaveLength(1);
  });

  it("verifies the callback URL and echoes the decrypted challenge", async () => {
    const { service } = createService();
    const echostr = encryptWeComMessage("challenge-123");
    const timestamp = "1700000000";
    const nonce = "nonce-1";

    const challenge = await service.verifyUrl({
      msg_signature: signWeComCallback(
        TEST_CALLBACK_TOKEN,
        timestamp,
        nonce,
        echostr,
      ),
      timestamp,
      nonce,
      echostr,
    });

    expect(challenge).toBe("challenge-123");
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/wecom/service.test.ts
```

Expected: FAIL，`Cannot find module '../../src/wecom/service.js'`。

- [ ] **Step 3: 实现服务**

Create `src/wecom/service.ts`：

```ts
import { XMLParser } from "fast-xml-parser";

import type { SchemaTableClient } from "../powerschool/schema-client.js";
import { PowerSchoolError } from "../powerschool/service.js";
import {
  WeComCallbackError,
  decryptCallbackPayload,
  verifyCallbackSignature,
} from "./callback-crypto.js";
import type {
  WeComApprovalDetail,
  WeComApprovalDetailClient,
} from "./client.js";
import { WeComError } from "./client.js";
import type {
  ApprovalMappingConfig,
  CallbackEventQuery,
  CallbackVerificationQuery,
} from "./contracts.js";
import {
  buildApprovalMeta,
  buildRow,
  flattenApprovalControls,
  numberValue,
  stringValue,
} from "./mapping.js";

export interface WeComCallbackCredentials {
  token: string;
  encodingAesKey: string;
  corpId: string;
}

export interface ApprovalSyncResult {
  spNo: string;
  templateId: string;
  status: number;
  logAction: "inserted" | "updated";
  pendingAction: "inserted" | "skipped" | "not-approved";
}

export interface WeComApprovalHandler {
  verifyUrl(query: CallbackVerificationQuery): Promise<string>;
  handleCallback(query: CallbackEventQuery, body: string): Promise<void>;
  syncApproval(spNo: string): Promise<ApprovalSyncResult>;
}

export interface WeComApprovalServiceOptions {
  client: WeComApprovalDetailClient;
  schema: SchemaTableClient;
  mapping: ApprovalMappingConfig;
  callback: WeComCallbackCredentials;
}

interface ParsedApprovalEvent {
  spNo: string;
  templateId: string;
  info: Record<string, unknown>;
}

const xmlParser = new XMLParser({
  ignoreAttributes: true,
  trimValues: true,
});
const CALLBACK_DEADLINE_MS = 4_500;

export class WeComApprovalService implements WeComApprovalHandler {
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(private readonly options: WeComApprovalServiceOptions) {}

  async verifyUrl(query: CallbackVerificationQuery): Promise<string> {
    if (!verifyCallbackSignature(
      this.options.callback.token,
      query.timestamp,
      query.nonce,
      query.echostr,
      query.msg_signature,
    )) {
      throw new WeComCallbackError(
        "Invalid callback signature.",
        "INVALID_SIGNATURE",
      );
    }

    return decryptCallbackPayload(
      this.options.callback.encodingAesKey,
      query.echostr,
      this.options.callback.corpId,
    );
  }

  async handleCallback(
    query: CallbackEventQuery,
    body: string,
  ): Promise<void> {
    const encrypted = extractEncryptedCallback(body);
    if (!verifyCallbackSignature(
      this.options.callback.token,
      query.timestamp,
      query.nonce,
      encrypted,
      query.msg_signature,
    )) {
      throw new WeComCallbackError(
        "Invalid callback signature.",
        "INVALID_SIGNATURE",
      );
    }

    const plaintext = decryptCallbackPayload(
      this.options.callback.encodingAesKey,
      encrypted,
      this.options.callback.corpId,
    );
    const event = parseApprovalEvent(plaintext);
    if (event === undefined) {
      return;
    }
    if (event.templateId !== this.options.mapping.templateId) {
      return;
    }

    await withDeadline(
      this.process(event.spNo, event.info),
      CALLBACK_DEADLINE_MS,
    );
  }

  async syncApproval(spNo: string): Promise<ApprovalSyncResult> {
    return this.withLock(spNo, () => this.processUnlocked(spNo, {}));
  }

  private async process(
    spNo: string,
    callbackInfo: Record<string, unknown>,
  ): Promise<ApprovalSyncResult> {
    return this.withLock(spNo, () => this.processUnlocked(spNo, callbackInfo));
  }

  private async processUnlocked(
    spNo: string,
    callbackInfo: Record<string, unknown>,
  ): Promise<ApprovalSyncResult> {
    if (!/^[A-Za-z0-9_-]+$/.test(spNo)) {
      throw new WeComError("Invalid approval number.", "INVALID_REQUEST");
    }

    const detail = await this.options.client.getApprovalDetail(spNo);
    const templateId = stringValue(detail.template_id);
    if (templateId !== this.options.mapping.templateId) {
      throw new WeComError(
        "Approval does not use the configured template.",
        "INVALID_REQUEST",
      );
    }

    const meta = buildApprovalMeta(detail, callbackInfo);
    const status = numberValue(meta.spStatus);
    if (status === undefined) {
      throw new WeComError(
        "Approval detail is missing sp_status.",
        "PROVIDER_ERROR",
      );
    }

    const controls = flattenApprovalControls(detail);
    const logRow = buildRow(
      this.options.mapping.logFields,
      controls,
      meta,
    );
    const logAction = await this.writeLog(spNo, logRow);

    if (status !== this.options.mapping.approvedStatus) {
      return {
        spNo,
        templateId: this.options.mapping.templateId,
        status,
        logAction,
        pendingAction: "not-approved",
      };
    }

    const pendingAction = await this.writePending(spNo, controls, meta);

    return {
      spNo,
      templateId: this.options.mapping.templateId,
      status,
      logAction,
      pendingAction,
    };
  }

  private async writeLog(
    spNo: string,
    row: Record<string, unknown>,
  ): Promise<"inserted" | "updated"> {
    const table = this.options.mapping.tables.log;
    const existing = await this.options.schema.queryRows(
      table,
      `sp_no==${spNo}`,
    );
    if (existing.length === 0) {
      await this.options.schema.createRow(table, row);
      return "inserted";
    }

    const id = existing[0]?.id;
    if (typeof id !== "string" && typeof id !== "number") {
      throw new PowerSchoolError(
        "PowerSchool log row is missing an id.",
        "PROVIDER_ERROR",
      );
    }
    await this.options.schema.updateRow(table, id, row);
    return "updated";
  }

  private async writePending(
    spNo: string,
    controls: Map<string, unknown>,
    meta: Record<string, unknown>,
  ): Promise<"inserted" | "skipped"> {
    const table = this.options.mapping.tables.pending;
    const existing = await this.options.schema.queryRows(
      table,
      `sp_no==${spNo}`,
    );
    if (existing.length > 0) {
      return "skipped";
    }

    await this.options.schema.createRow(
      table,
      buildRow(this.options.mapping.pendingFields, controls, meta),
    );
    return "inserted";
  }

  private async withLock<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.inFlight.get(key);
    if (previous !== undefined) {
      await previous.catch(() => undefined);
    }

    const current = operation();
    this.inFlight.set(key, current);
    try {
      return await current;
    } finally {
      if (this.inFlight.get(key) === current) {
        this.inFlight.delete(key);
      }
    }
  }
}

function extractEncryptedCallback(body: string): string {
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(body);
  } catch {
    throw new WeComCallbackError(
      "Callback payload could not be parsed.",
      "INVALID_PAYLOAD",
    );
  }
  const root = isRecord(parsed) ? parsed.xml : undefined;
  const encrypted = isRecord(root) ? root.Encrypt : undefined;
  if (typeof encrypted !== "string" || encrypted.length === 0) {
    throw new WeComCallbackError(
      "Callback body is missing Encrypt.",
      "INVALID_PAYLOAD",
    );
  }

  return encrypted;
}

function parseApprovalEvent(xml: string): ParsedApprovalEvent | undefined {
  let parsed: unknown;
  try {
    parsed = xmlParser.parse(xml);
  } catch {
    throw new WeComCallbackError(
      "Callback payload could not be parsed.",
      "INVALID_PAYLOAD",
    );
  }
  const root = isRecord(parsed) ? parsed.xml : undefined;
  if (!isRecord(root)) {
    throw new WeComCallbackError(
      "Callback payload is missing the xml root.",
      "INVALID_PAYLOAD",
    );
  }
  if (root.MsgType !== "event" || root.Event !== "sys_approval_change") {
    return undefined;
  }
  const info = isRecord(root.ApprovalInfo) ? root.ApprovalInfo : undefined;
  if (info === undefined) {
    throw new WeComCallbackError(
      "Approval event is missing ApprovalInfo.",
      "INVALID_PAYLOAD",
    );
  }
  const spNo = stringValue(info.SpNoStr) ?? stringValue(info.SpNo);
  const templateId = stringValue(info.TemplateId);
  if (spNo === undefined || templateId === undefined) {
    throw new WeComCallbackError(
      "Approval event is missing identifiers.",
      "INVALID_PAYLOAD",
    );
  }

  return { spNo, templateId, info };
}

function withDeadline<T>(
  operation: Promise<T>,
  milliseconds: number,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new WeComError(
        "WeCom callback processing timed out.",
        "CALLBACK_TIMEOUT",
      ));
    }, milliseconds);

    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
```

- [ ] **Step 4: 运行测试确认通过**

Run:

```bash
npx vitest run test/wecom/service.test.ts
```

Expected: PASS，7 个测试通过。

- [ ] **Step 5: 类型检查**

Run:

```bash
npm run typecheck
```

Expected: 通过。

- [ ] **Step 6: 提交**

```bash
git add src/wecom/service.ts test/wecom/service.test.ts
git commit -m "feat: orchestrate WeCom approval callbacks into PowerSchool" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: HTTP 路由、错误映射与 OpenAPI

**Files:**
- Modify: `src/http/app.ts`
- Modify: `src/http/openapi.ts`
- Modify: `test/http/app.test.ts`

**Interfaces:**
- Consumes: `WeComApprovalHandler`、`ApprovalSyncResult` from `../wecom/service.js`；`WeComCallbackError` from `../wecom/callback-crypto.js`；`WeComError` from `../wecom/client.js`；`syncApprovalRequestSchema`、`callbackVerificationQuerySchema`、`callbackEventQuerySchema` from `../wecom/contracts.js`。
- Produces:
  - `HttpAppOptions.weComApprovalService?: WeComApprovalHandler`
  - `GET /v1/wecom/approval/callback`
  - `POST /v1/wecom/approval/callback`
  - `GET /v1/wecom/approvals/sync`（usage）
  - `POST /v1/wecom/approvals/sync`

- [ ] **Step 1: 写失败的 HTTP 测试**

在 `test/http/app.test.ts` 的 import 中加入：

```ts
import {
  WeComCallbackError,
  decryptCallbackPayload,
  verifyCallbackSignature,
} from "../../src/wecom/callback-crypto.js";
import type { WeComApprovalHandler } from "../../src/wecom/service.js";
import {
  TEST_CALLBACK_TOKEN,
  TEST_CORP_ID,
  TEST_ENCODING_AES_KEY,
  approvalEventXml,
  buildEncryptedCallbackXml,
  encryptWeComMessage,
  signWeComCallback,
} from "../wecom/fixtures.js";
```

在 `describe("translation REST API", ...)` 内新增：

```ts
  function createApprovalHandler(
    onSync: (spNo: string) => void = () => undefined,
  ): WeComApprovalHandler {
    return {
      verifyUrl: async (query) => {
        if (!verifyCallbackSignature(
          TEST_CALLBACK_TOKEN,
          query.timestamp,
          query.nonce,
          query.echostr,
          query.msg_signature,
        )) {
          throw new WeComCallbackError(
            "Invalid callback signature.",
            "INVALID_SIGNATURE",
          );
        }
        return decryptCallbackPayload(
          TEST_ENCODING_AES_KEY,
          query.echostr,
          TEST_CORP_ID,
        );
      },
      handleCallback: async () => undefined,
      syncApproval: async (spNo) => {
        onSync(spNo);
        return {
          spNo,
          templateId: "TPL-1",
          status: 2,
          logAction: "inserted",
          pendingAction: "inserted",
        };
      },
    };
  }

  it("verifies the WeCom callback URL", async () => {
    const service = createApprovalHandler();
    const approvalApp = createHttpApp({
      translationService: new TranslationService({
        name: "test-provider",
        detectLanguages: async (texts) => texts.map(() => "en"),
        translate: async (request) =>
          request.texts.map((text) => ({ text: `translated:${text}` })),
      }),
      apiKeys: ["client-key"],
      weComApprovalService: service,
    });
    try {
      const echostr = encryptWeComMessage("challenge-123");
      const timestamp = "1700000000";
      const nonce = "nonce-1";
      const signature = signWeComCallback(
        TEST_CALLBACK_TOKEN,
        timestamp,
        nonce,
        echostr,
      );
      const response = await approvalApp.inject({
        method: "GET",
        url: "/v1/wecom/approval/callback",
        query: {
          msg_signature: signature,
          timestamp,
          nonce,
          echostr,
        },
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("challenge-123");
      expect(response.headers["content-type"]).toContain("text/plain");
    } finally {
      await approvalApp.close();
    }
  });

  it("accepts a signed WeCom approval callback", async () => {
    let handled = false;
    const callback = buildEncryptedCallbackXml(approvalEventXml());
    const approvalApp = createHttpApp({
      translationService: new TranslationService({
        name: "test-provider",
        detectLanguages: async (texts) => texts.map(() => "en"),
        translate: async (request) =>
          request.texts.map((text) => ({ text: `translated:${text}` })),
      }),
      apiKeys: ["client-key"],
      weComApprovalService: {
        verifyUrl: async () => "",
        handleCallback: async () => {
          handled = true;
        },
        syncApproval: async (spNo) => ({
          spNo,
          templateId: "TPL-1",
          status: 2,
          logAction: "inserted",
          pendingAction: "inserted",
        }),
      },
    });
    try {
      const response = await approvalApp.inject({
        method: "POST",
        url: "/v1/wecom/approval/callback",
        query: {
          msg_signature: callback.signature,
          timestamp: callback.timestamp,
          nonce: callback.nonce,
        },
        headers: { "content-type": "text/xml" },
        payload: callback.body,
      });

      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("");
      expect(handled).toBe(true);
    } finally {
      await approvalApp.close();
    }
  });

  it("syncs a WeCom approval through the authenticated endpoint", async () => {
    let synced = "";
    const approvalApp = createHttpApp({
      translationService: new TranslationService({
        name: "test-provider",
        detectLanguages: async (texts) => texts.map(() => "en"),
        translate: async (request) =>
          request.texts.map((text) => ({ text: `translated:${text}` })),
      }),
      apiKeys: ["client-key"],
      weComApprovalService: createApprovalHandler((spNo) => {
        synced = spNo;
      }),
    });
    try {
      const response = await approvalApp.inject({
        method: "POST",
        url: "/v1/wecom/approvals/sync",
        headers: { authorization: "Bearer client-key" },
        payload: { spNo: "SP-1" },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        spNo: "SP-1",
        logAction: "inserted",
        pendingAction: "inserted",
      });
      expect(synced).toBe("SP-1");
    } finally {
      await approvalApp.close();
    }
  });

  it("rejects unauthenticated WeCom sync requests", async () => {
    const approvalApp = createHttpApp({
      translationService: new TranslationService({
        name: "test-provider",
        detectLanguages: async (texts) => texts.map(() => "en"),
        translate: async (request) =>
          request.texts.map((text) => ({ text: `translated:${text}` })),
      }),
      apiKeys: ["client-key"],
      weComApprovalService: createApprovalHandler(),
    });
    try {
      const response = await approvalApp.inject({
        method: "POST",
        url: "/v1/wecom/approvals/sync",
        payload: { spNo: "SP-1" },
      });

      expect(response.statusCode).toBe(401);
    } finally {
      await approvalApp.close();
    }
  });

  it("returns 503 when WeCom approval is not configured", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/v1/wecom/approval/callback",
      query: {
        msg_signature: "signature",
        timestamp: "1700000000",
        nonce: "nonce-1",
        echostr: "challenge",
      },
    });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      error: { code: "PROVIDER_NOT_CONFIGURED" },
    });
  });

  it("rejects an invalid WeCom callback signature", async () => {
    const approvalApp = createHttpApp({
      translationService: new TranslationService({
        name: "test-provider",
        detectLanguages: async (texts) => texts.map(() => "en"),
        translate: async (request) =>
          request.texts.map((text) => ({ text: `translated:${text}` })),
      }),
      apiKeys: ["client-key"],
      weComApprovalService: {
        verifyUrl: async () => {
          throw new WeComCallbackError(
            "Invalid callback signature.",
            "INVALID_SIGNATURE",
          );
        },
        handleCallback: async () => undefined,
        syncApproval: async (spNo) => ({
          spNo,
          templateId: "TPL-1",
          status: 2,
          logAction: "inserted",
          pendingAction: "inserted",
        }),
      },
    });
    try {
      const response = await approvalApp.inject({
        method: "GET",
        url: "/v1/wecom/approval/callback",
        query: {
          msg_signature: "bad-signature",
          timestamp: "1700000000",
          nonce: "nonce-1",
          echostr: "challenge",
        },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: { code: "INVALID_SIGNATURE" },
      });
    } finally {
      await approvalApp.close();
    }
  });
```

并把根路由断言改为包含新端点：

```ts
        powerSchoolAccessToken: "/v1/powerschool/access-token",
        weComApprovalCallback: "/v1/wecom/approval/callback",
        weComApprovalSync: "/v1/wecom/approvals/sync",
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/http/app.test.ts
```

Expected: FAIL，根端点不匹配、`/v1/wecom/...` 返回 404。

- [ ] **Step 3: 修改 app.ts**

在 `src/http/app.ts` import 中加入：

```ts
import { WeComCallbackError } from "../wecom/callback-crypto.js";
import { WeComError } from "../wecom/client.js";
import {
  callbackEventQuerySchema,
  callbackVerificationQuerySchema,
  syncApprovalRequestSchema,
} from "../wecom/contracts.js";
import type { WeComApprovalHandler } from "../wecom/service.js";
```

在 `HttpAppOptions` 中加入：

```ts
  weComApprovalService?: WeComApprovalHandler;
```

在 `createHttpApp` 内、`const powerSchoolService = ...` 之后加入：

```ts
  const weComApprovalService = options.weComApprovalService;
  app.addContentTypeParser(
    ["text/xml", "application/xml"],
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, body);
    },
  );
```

在根路由 `endpoints` 中加入：

```ts
      weComApprovalCallback: "/v1/wecom/approval/callback",
      weComApprovalSync: "/v1/wecom/approvals/sync",
```

在 PowerSchool 路由之后、`registerMcpHttpRoutes` 之前加入：

```ts
  app.get("/v1/wecom/approvals/sync", async () => ({
    name: "WeCom Approval Sync API",
    operation: "syncWeComApproval",
    method: "POST",
    authentication: "Authorization: Bearer <SERVICE_API_KEY>",
    contentType: "application/json",
    requestBody: { spNo: "SP-1" },
    documentation: "/openapi.json",
  }));

  app.get("/v1/wecom/approval/callback", async (request, reply) => {
    const parsedQuery = callbackVerificationQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: {
          code: "INVALID_REQUEST",
          message: parsedQuery.error.issues
            .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
            .join("; "),
          requestId: request.id,
        },
      });
    }
    if (weComApprovalService === undefined) {
      return reply.code(503).send({
        error: {
          code: "PROVIDER_NOT_CONFIGURED",
          message: "WeCom approval is not configured.",
          requestId: request.id,
        },
      });
    }

    const challenge = await weComApprovalService.verifyUrl(parsedQuery.data);
    return reply.type("text/plain").send(challenge);
  });

  app.post("/v1/wecom/approval/callback", async (request, reply) => {
    const parsedQuery = callbackEventQuerySchema.safeParse(request.query);
    if (!parsedQuery.success) {
      return reply.code(400).send({
        error: {
          code: "INVALID_REQUEST",
          message: parsedQuery.error.issues
            .map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`)
            .join("; "),
          requestId: request.id,
        },
      });
    }
    if (weComApprovalService === undefined) {
      return reply.code(503).send({
        error: {
          code: "PROVIDER_NOT_CONFIGURED",
          message: "WeCom approval is not configured.",
          requestId: request.id,
        },
      });
    }
    if (typeof request.body !== "string" || request.body.length === 0) {
      return reply.code(400).send({
        error: {
          code: "INVALID_REQUEST",
          message: "A WeCom XML callback body is required.",
          requestId: request.id,
        },
      });
    }

    await weComApprovalService.handleCallback(
      parsedQuery.data,
      request.body,
    );
    return reply.type("text/plain").send("");
  });

  app.post(
    "/v1/wecom/approvals/sync",
    { preHandler: authenticate },
    async (request, reply) => {
      if (weComApprovalService === undefined) {
        return reply.code(503).send({
          error: {
            code: "PROVIDER_NOT_CONFIGURED",
            message: "WeCom approval is not configured.",
            requestId: request.id,
          },
        });
      }
      const parsedRequest = syncApprovalRequestSchema.safeParse(request.body);
      if (!parsedRequest.success) {
        return reply.code(400).send({
          error: {
            code: "INVALID_REQUEST",
            message: parsedRequest.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
            requestId: request.id,
          },
        });
      }

      const result = await weComApprovalService.syncApproval(
        parsedRequest.data.spNo,
      );
      return reply.code(200).send({ requestId: request.id, ...result });
    },
  );
```

在 `registerMcpHttpRoutes` 调用中加入最后一个参数：

```ts
    weComApprovalService,
```

在 `app.setErrorHandler` 中，在现有错误类型判断之前加入：

```ts
    if (error instanceof WeComCallbackError) {
      return reply
        .code(error.code === "INVALID_SIGNATURE" ? 403 : 400)
        .send({
          error: {
            code: error.code,
            message: error.message,
            requestId: request.id,
          },
        });
    }
```

并把 `WeComError` 加入现有 provider 错误判断：

```ts
      || error instanceof PowerSchoolError
      || error instanceof WeComError
```

同时把该判断块内的状态码三元表达式改为：

```ts
      const statusCode =
        error.code === "INVALID_REQUEST"
          ? 400
          : error.code === "NO_ROUTE"
            ? 422
            : error.code === "PROVIDER_NOT_CONFIGURED"
                || error.code === "CALLBACK_TIMEOUT"
              ? 503
              : 502;
```

- [ ] **Step 4: 修改 openapi.ts**

在 `tags` 数组中加入：

```ts
    {
      name: "WeCom Approval",
      description: "WeCom approval callbacks and PowerSchool pending-list writes.",
    },
```

在 `/v1/powerschool/access-token` 之后加入：

```ts
    "/v1/wecom/approval/callback": {
      get: {
        tags: ["WeCom Approval"],
        operationId: "verifyWeComApprovalCallback",
        summary: "Verify the WeCom callback URL",
        description:
          "Validates msg_signature and returns the decrypted echostr as plain text.",
        parameters: [
          { name: "msg_signature", in: "query", required: true, schema: { type: "string" } },
          { name: "timestamp", in: "query", required: true, schema: { type: "string" } },
          { name: "nonce", in: "query", required: true, schema: { type: "string" } },
          { name: "echostr", in: "query", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "Decrypted challenge.",
            content: { "text/plain": { schema: { type: "string" } } },
          },
          "400": { description: "Invalid callback query." },
          "403": { description: "Invalid callback signature." },
          "503": { description: "WeCom approval is not configured." },
        },
      },
      post: {
        tags: ["WeCom Approval"],
        operationId: "receiveWeComApprovalCallback",
        summary: "Receive a WeCom approval status callback",
        description:
          "Decrypts the XML event and writes the approval log and pending-list rows to PowerSchool.",
        parameters: [
          { name: "msg_signature", in: "query", required: true, schema: { type: "string" } },
          { name: "timestamp", in: "query", required: true, schema: { type: "string" } },
          { name: "nonce", in: "query", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: { "text/xml": { schema: { type: "string" } } },
        },
        responses: {
          "200": { description: "Callback accepted." },
          "400": { description: "Invalid callback payload." },
          "403": { description: "Invalid callback signature." },
          "502": { description: "WeCom or PowerSchool provider failed." },
          "503": { description: "WeCom approval is not configured." },
        },
      },
    },
    "/v1/wecom/approvals/sync": {
      get: {
        tags: ["WeCom Approval"],
        operationId: "getSyncWeComApprovalUsage",
        summary: "Get WeCom approval sync endpoint usage information",
        responses: { "200": { description: "POST request usage information." } },
      },
      post: {
        tags: ["WeCom Approval"],
        operationId: "syncWeComApproval",
        summary: "Sync a WeCom approval into PowerSchool",
        description:
          "Fetches the approval detail and writes the audit log and pending-list rows. Idempotent by sp_no.",
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/SyncWeComApprovalRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Approval synced.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SyncWeComApprovalResponse" },
              },
            },
          },
          "400": { description: "Invalid request or approval template mismatch." },
          "401": { description: "Missing or invalid bearer token." },
          "502": { description: "WeCom or PowerSchool provider failed." },
          "503": { description: "WeCom approval is not configured." },
        },
      },
    },
```

在 `components.schemas` 末尾加入：

```ts
      SyncWeComApprovalRequest: {
        type: "object",
        additionalProperties: false,
        properties: {
          spNo: { type: "string", minLength: 1, maxLength: 128 },
        },
        required: ["spNo"],
      },
      SyncWeComApprovalResponse: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          spNo: { type: "string" },
          templateId: { type: "string" },
          status: { type: "integer" },
          logAction: { type: "string", enum: ["inserted", "updated"] },
          pendingAction: {
            type: "string",
            enum: ["inserted", "skipped", "not-approved"],
          },
        },
        required: [
          "requestId",
          "spNo",
          "templateId",
          "status",
          "logAction",
          "pendingAction",
        ],
      },
```

- [ ] **Step 5: 运行 HTTP 测试**

Run:

```bash
npx vitest run test/http/app.test.ts
```

Expected: PASS。若根端点测试仍未更新，按 Step 1 的断言修改。

- [ ] **Step 6: 提交**

```bash
git add src/http/app.ts src/http/openapi.ts test/http/app.test.ts
git commit -m "feat: expose WeCom approval callback and sync endpoints" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 8: MCP 工具与启动装配

**Files:**
- Modify: `src/mcp/server.ts`
- Modify: `src/mcp/http.ts`
- Modify: `src/bootstrap.ts`
- Modify: `src/index.ts`
- Modify: `src/stdio.ts`
- Test: `test/mcp/wecom.test.ts`

**Interfaces:**
- Consumes: `WeComApprovalHandler`、`ApprovalSyncResult`、`WeComError`；`createConfiguredWeComApprovalService`。
- Produces:
  - `createYkpsMcpServer(translationService, emailService?, notificationService?, weComApprovalService?)`
  - `registerMcpHttpRoutes(app, translationService, authenticate, emailService?, notificationService?, weComApprovalService?)`
  - `createConfiguredWeComApprovalService(environment?): WeComApprovalService | undefined`

- [ ] **Step 1: 写失败的 MCP 测试**

Create `test/mcp/wecom.test.ts`：

```ts
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";

import { createYkpsMcpServer } from "../../src/mcp/server.js";
import {
  TranslationService,
  type TranslationProvider,
} from "../../src/translation/service.js";
import type { WeComApprovalHandler } from "../../src/wecom/service.js";

const provider: TranslationProvider = {
  name: "test-provider",
  detectLanguages: async (texts) => texts.map(() => "en"),
  translate: async (request) =>
    request.texts.map((text) => ({ text: `translated:${text}` })),
};

describe("WeCom approval MCP tool", () => {
  it("lists and calls sync_wecom_approval", async () => {
    const service: WeComApprovalHandler = {
      verifyUrl: async () => "",
      handleCallback: async () => undefined,
      syncApproval: async (spNo) => ({
        spNo,
        templateId: "TPL-1",
        status: 2,
        logAction: "inserted",
        pendingAction: "inserted",
      }),
    };
    const server = createYkpsMcpServer(
      new TranslationService(provider),
      undefined,
      undefined,
      service,
    );
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("sync_wecom_approval");

      const result = await client.callTool({
        name: "sync_wecom_approval",
        arguments: { spNo: "SP-1" },
      });

      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({
        spNo: "SP-1",
        templateId: "TPL-1",
        status: 2,
        logAction: "inserted",
        pendingAction: "inserted",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

Run:

```bash
npx vitest run test/mcp/wecom.test.ts
```

Expected: FAIL，`sync_wecom_approval` 不在工具列表中（第 4 个参数被忽略）。

- [ ] **Step 3: 修改 mcp/server.ts**

在 import 中加入：

```ts
import { WeComError } from "../wecom/client.js";
import {
  syncApprovalRequestSchema,
} from "../wecom/contracts.js";
import type { WeComApprovalHandler } from "../wecom/service.js";
```

加入输出 schema（放在 `notificationOutputSchema` 之后）：

```ts
const syncWeComApprovalOutputSchema = z.object({
  spNo: z.string(),
  templateId: z.string(),
  status: z.number().int(),
  logAction: z.enum(["inserted", "updated"]),
  pendingAction: z.enum(["inserted", "skipped", "not-approved"]),
});
```

修改函数签名：

```ts
export function createYkpsMcpServer(
  translationService: TranslationService,
  emailService?: EmailService,
  notificationService?: NotificationService,
  weComApprovalService?: WeComApprovalHandler,
): McpServer {
```

在 `return server;` 之前加入：

```ts
  if (weComApprovalService !== undefined) {
    server.registerTool(
      "sync_wecom_approval",
      {
        title: "Sync WeCom approval",
        description:
          "Fetch a WeCom approval and write its audit log and pending-list rows to PowerSchool. Idempotent by sp_no.",
        inputSchema: syncApprovalRequestSchema,
        outputSchema: syncWeComApprovalOutputSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (request) => {
        try {
          const output = await weComApprovalService.syncApproval(request.spNo);
          return {
            content: [{ type: "text", text: JSON.stringify(output) }],
            structuredContent: output,
          };
        } catch (error) {
          const message = error instanceof WeComError
            ? error.message
            : "An unexpected error occurred.";
          return {
            isError: true,
            content: [{ type: "text", text: message }],
          };
        }
      },
    );
  }
```

- [ ] **Step 4: 修改 mcp/http.ts**

在 import 中加入：

```ts
import type { WeComApprovalHandler } from "../wecom/service.js";
```

修改签名并传递：

```ts
export function registerMcpHttpRoutes(
  app: FastifyInstance,
  translationService: TranslationService,
  authenticate: PreHandler,
  emailService?: EmailService,
  notificationService?: NotificationService,
  weComApprovalService?: WeComApprovalHandler,
): void {
```

```ts
    const server = createYkpsMcpServer(
      translationService,
      emailService,
      notificationService,
      weComApprovalService,
    );
```

- [ ] **Step 5: 修改 bootstrap.ts**

在 import 中加入：

```ts
import { ConfigurationError, loadPowerSchoolCredentials, loadWeComApprovalConfig } from "./config.js";
import { WeComClient } from "./wecom/client.js";
import { PowerSchoolSchemaClient } from "./powerschool/schema-client.js";
import { WeComApprovalService } from "./wecom/service.js";
```

在文件末尾加入：

```ts
export function createConfiguredWeComApprovalService(
  environment: NodeJS.ProcessEnv = process.env,
): WeComApprovalService | undefined {
  const weCom = loadWeComApprovalConfig(environment);
  if (weCom === undefined) {
    return undefined;
  }

  const powerSchool = loadPowerSchoolCredentials(environment);
  if (powerSchool === undefined) {
    throw new ConfigurationError(
      "POWERSCHOOL_BASE_URL, POWERSCHOOL_CLIENT_ID and POWERSCHOOL_CLIENT_SECRET are required when WeCom approval is enabled.",
    );
  }

  return new WeComApprovalService({
    client: new WeComClient({
      corpId: weCom.corpId,
      corpSecret: weCom.corpSecret,
      baseUrl: weCom.apiBaseUrl,
    }),
    schema: new PowerSchoolSchemaClient(powerSchool),
    mapping: weCom.mapping,
    callback: {
      token: weCom.callbackToken,
      encodingAesKey: weCom.callbackEncodingAesKey,
      corpId: weCom.corpId,
    },
  });
}
```

- [ ] **Step 6: 修改 index.ts**

在 import 中加入：

```ts
  createConfiguredWeComApprovalService,
```

在 `const notificationService = ...` 之后加入：

```ts
  const weComApprovalService = createConfiguredWeComApprovalService();
```

在 `createHttpApp({ ... })` 中加入：

```ts
    ...(weComApprovalService === undefined ? {} : { weComApprovalService }),
```

- [ ] **Step 7: 修改 stdio.ts**

在 import 中加入：

```ts
  createConfiguredWeComApprovalService,
```

在 `const emailService = ...` 之后加入：

```ts
  const weComApprovalService = createConfiguredWeComApprovalService();
```

把 `createYkpsMcpServer` 调用改为：

```ts
  const server = createYkpsMcpServer(
    createConfiguredTranslationService(),
    emailService,
    createConfiguredNotificationService(emailService),
    weComApprovalService,
  );
```

- [ ] **Step 8: 运行 MCP 与类型检查**

Run:

```bash
npx vitest run test/mcp/wecom.test.ts test/mcp/server.test.ts
npm run typecheck
```

Expected: 全部 PASS，typecheck 通过。

- [ ] **Step 9: 提交**

```bash
git add src/mcp/server.ts src/mcp/http.ts src/bootstrap.ts src/index.ts src/stdio.ts test/mcp/wecom.test.ts
git commit -m "feat: wire WeCom approval sync into MCP and startup" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 9: 示例配置、文档与完整验证

**Files:**
- Create: `config/wecom-approval.example.json`
- Modify: `.env.example`
- Modify: `README.md`
- Modify: `docs/USAGE.md`

**Interfaces:**
- Consumes: 前 8 个任务的最终实现。
- Produces: 部署所需的环境变量说明、回调 URL 配置步骤、映射配置示例。

- [ ] **Step 1: 创建示例映射配置**

Create `config/wecom-approval.example.json`：

```json
{
  "templateId": "REPLACE_WITH_APPROVAL_TEMPLATE_ID",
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
    "studentid": { "control": "REPLACE_WITH_STUDENT_CONTROL_ID" },
    "sectionid": { "control": "REPLACE_WITH_SECTION_CONTROL_ID" },
    "termid": { "control": "REPLACE_WITH_TERM_CONTROL_ID" },
    "storecode": { "control": "REPLACE_WITH_STORE_CODE_CONTROL_ID" },
    "new_grade": { "control": "REPLACE_WITH_GRADE_CONTROL_ID" },
    "new_percent": { "control": "REPLACE_WITH_PERCENT_CONTROL_ID" },
    "reason": { "control": "REPLACE_WITH_REASON_CONTROL_ID" },
    "status": { "value": "pending" }
  }
}
```

- [ ] **Step 2: 更新 .env.example**

在文件末尾加入：

```dotenv

# 企业微信审批回调（全部提供才启用；回调路由不需要 SERVICE_API_KEYS）
# WECOM_CORP_ID=your-corp-id
# WECOM_CORP_SECRET=your-approval-app-secret
# WECOM_CALLBACK_TOKEN=your-callback-token
# WECOM_CALLBACK_ENCODING_AES_KEY=your-43-character-encoding-aes-key
# WECOM_API_BASE_URL=https://qyapi.weixin.qq.com
# WECOM_APPROVAL_CONFIG_FILE=./config/wecom-approval.json

# 企业微信审批写入 PowerSchool 时使用的插件凭据（启用审批时必填）
# POWERSCHOOL_BASE_URL=https://school.example.com
# POWERSCHOOL_CLIENT_ID=your-powerschool-client-id
# POWERSCHOOL_CLIENT_SECRET=your-powerschool-client-secret
```

- [ ] **Step 3: 更新 README 接口列表**

在 `## 接口` 列表中加入：

```md
- `GET/POST /v1/wecom/approval/callback`：企业微信审批状态回调（签名校验，不走 Bearer）
- `POST /v1/wecom/approvals/sync`：按审批单号手动补写 PowerSchool 日志表与 pending list
```

在快速开始的环境变量示例中加入（注释形式）：

```dotenv
WECOM_CORP_ID=<corp-id>
WECOM_CORP_SECRET=<approval-app-secret>
WECOM_CALLBACK_TOKEN=<callback-token>
WECOM_CALLBACK_ENCODING_AES_KEY=<43-character-key>
WECOM_APPROVAL_CONFIG_FILE=./config/wecom-approval.json
POWERSCHOOL_BASE_URL=<powerschool-base-url>
POWERSCHOOL_CLIENT_ID=<powerschool-client-id>
POWERSCHOOL_CLIENT_SECRET=<powerschool-client-secret>
```

- [ ] **Step 4: 更新 docs/USAGE.md**

在文件末尾加入：

````md
## 企业微信审批回调

1. 复制 `config/wecom-approval.example.json` 为 `config/wecom-approval.json`，填写模板 ID、
   两张 PowerSchool 自定义表名，以及 pending list 各列对应的审批控件 ID。
2. 在企业微信管理后台的审批应用回调配置中填写：

   ```text
   URL: https://<your-host>/v1/wecom/approval/callback
   Token: <WECOM_CALLBACK_TOKEN>
   EncodingAESKey: <WECOM_CALLBACK_ENCODING_AES_KEY>
   ```

3. 回调只处理 `WECOM_APPROVAL_CONFIG_FILE` 中 `templateId` 对应的审批。审批通过
   （`SpStatus=2`）时写日志表和 pending list；其他状态只更新日志表。
4. 漏单或失败时，用以下请求补写：

   ```bash
   curl -X POST https://<your-host>/v1/wecom/approvals/sync \
     -H 'Authorization: Bearer <client-api-key>' \
     -H 'Content-Type: application/json' \
     -d '{"spNo":"审批单号"}'
   ```

5. 本服务不修改 `storedgrades`。PowerSchool 侧机制按 pending list 的 `status='pending'`
   消费并完成成绩更新。
````

- [ ] **Step 5: 运行完整检查**

Run:

```bash
npm run check
```

Expected: `typecheck` 通过，全部 Vitest 测试通过。

- [ ] **Step 6: 提交**

```bash
git add config/wecom-approval.example.json .env.example README.md docs/USAGE.md
git commit -m "docs: document WeCom approval callback setup" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Self-Review

**Spec coverage：**

- URL 验证与签名/AES 解密 → Task 1、Task 6、Task 7。
- `sys_approval_change` 事件解析、单号优先 `SpNoStr` → Task 6。
- `getapprovaldetail` 与 token 缓存 → Task 2。
- 单一模板过滤 → Task 6、Task 5 配置。
- 审批日志表按 `sp_no` 插入/更新 → Task 6。
- 仅 `SpStatus=2` 写 pending 表 → Task 6。
- 幂等（查重 + 进程内锁）→ Task 6。
- 同步处理、5xx 重试、手动 sync → Task 6、Task 7。
- PowerSchool `/ws/schema/table` 查询/创建/更新、响应拍平 → Task 4。
- 配置与严格校验、`sp_no` 必填 → Task 5。
- REST + MCP 接入、根端点、OpenAPI → Task 7、Task 8。
- 文档与示例配置 → Task 9。
- 不写 `storedgrades` → 全计划未出现写入该表的代码。

**Placeholder scan：** 示例配置中的 `REPLACE_WITH_*` 是部署方必须替换的配置值，不是实现占位符；
所有代码步骤均给出完整实现。

**Type consistency：**

- `FieldSource` 在 Task 3 定义最小版本，Task 5 用 Zod 推导同名类型；`mapping.ts` 导入路径不变。
- `WeComApprovalDetailClient` 在 Task 2 定义，Task 6 使用。
- `SchemaTableClient` 在 Task 4 定义，Task 6 使用。
- `ApprovalSyncResult` 在 Task 6 定义，Task 7、Task 8 使用。
- `WeComApprovalHandler` 在 Task 6 定义，Task 7、Task 8 使用。
- `createConfiguredWeComApprovalService` 在 Task 8 定义并被 `index.ts`、`stdio.ts` 使用。

