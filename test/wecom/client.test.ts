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
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = input.toString();
      if (url.includes("/cgi-bin/gettoken")) {
        return jsonResponse({
          errcode: 0,
          access_token: "token-1",
          expires_in: 7200,
        });
      }
      const requested = JSON.parse(String(init?.body)) as { sp_no: string };
      return jsonResponse({
        errcode: 0,
        info: { sp_no: requested.sp_no, sp_status: 2, template_id: "TPL-1" },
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
    expect(second).toMatchObject({ sp_no: "SP-2" });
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

    const secondDetailCall = fetch.mock.calls[2]!;
    expect(secondDetailCall[0].toString()).toContain(
      "/cgi-bin/oa/getapprovaldetail?access_token=token-1",
    );
    expect(secondDetailCall[1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ sp_no: "SP-2" }),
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
