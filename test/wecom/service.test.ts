import { describe, expect, it } from "vitest";

import {
  WeComError,
  type WeComApprovalDetail,
  type WeComApprovalDetailClient,
} from "../../src/wecom/client.js";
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

function detailWithoutSpNo(status: number): WeComApprovalDetail {
  return {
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

  it("writes the requested sp_no when the detail omits it", async () => {
    const { service, schema } = createService({
      detail: detailWithoutSpNo(2),
    });

    const first = await service.syncApproval("SP-1");
    const second = await service.syncApproval("SP-1");

    expect(first.logAction).toBe("inserted");
    expect(second.logAction).toBe("updated");
    expect(schema.rows.get("u_log")).toHaveLength(1);
    expect(schema.rows.get("u_log")![0]).toMatchObject({ sp_no: "SP-1" });
    expect(schema.rows.get("u_pending")).toHaveLength(1);
    expect(schema.rows.get("u_pending")![0]).toMatchObject({ sp_no: "SP-1" });
  });

  it("rejects a detail whose sp_no differs from the requested approval", async () => {
    const { service, schema } = createService({
      detail: { ...detail(2), sp_no: "SP-OTHER" },
    });

    await expect(service.syncApproval("SP-1"))
      .rejects.toEqual(expect.objectContaining<Partial<WeComError>>({
        code: "PROVIDER_ERROR",
      }));
    expect(schema.rows.size).toBe(0);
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

  it("serializes three concurrent syncs when the first fails", async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service, schema } = createService({
      onDetail: async () => {
        calls += 1;
        if (calls === 1) {
          await gate;
          throw new Error("detail failed");
        }
      },
    });

    const first = service.syncApproval("SP-1");
    const second = service.syncApproval("SP-1");
    const third = service.syncApproval("SP-1");
    release?.();

    await expect(first).rejects.toThrow("detail failed");
    const results = await Promise.all([second, third]);

    expect(results.map((result) => result.logAction)).toEqual([
      "inserted",
      "updated",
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
