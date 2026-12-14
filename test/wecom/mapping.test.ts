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
