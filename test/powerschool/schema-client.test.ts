import { describe, expect, it, vi } from "vitest";

import { PowerSchoolError } from "../../src/powerschool/service.js";
import { PowerSchoolSchemaClient } from "../../src/powerschool/schema-client.js";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function providerFetch(
  handler: (...args: Parameters<typeof globalThis.fetch>) => Promise<Response>,
) {
  return vi.fn<typeof globalThis.fetch>(async (input, init) => {
    if (input.toString().endsWith("/oauth/access_token/")) {
      return jsonResponse({
        access_token: "ps-token",
        token_type: "Bearer",
        expires_in: 2592000,
      });
    }
    return handler(input, init);
  });
}

function schemaClient(fetch: typeof globalThis.fetch): PowerSchoolSchemaClient {
  return new PowerSchoolSchemaClient({
    baseUrl: "https://school.example.com",
    clientId: "client-id",
    clientSecret: "client-secret",
    fetch,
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

  it("rejects a 2xx response whose body is not JSON", async () => {
    const fetch = providerFetch(async () =>
      new Response("<html>gateway error</html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    );

    await expect(schemaClient(fetch).queryRows("u_log", "sp_no==SP-1"))
      .rejects.toEqual(expect.objectContaining<Partial<PowerSchoolError>>({
        code: "PROVIDER_ERROR",
        message: "PowerSchool returned an invalid schema response.",
      }));
  });

  it("accepts an empty 200 response when updating a row", async () => {
    const fetch = providerFetch(async () => new Response(null, { status: 200 }));

    await expect(schemaClient(fetch).updateRow("u_log", 11, { status: 2 }))
      .resolves.toBeUndefined();
  });

  it("accepts an empty 200 response when creating a row", async () => {
    const fetch = providerFetch(async () => new Response(null, { status: 200 }));

    await expect(schemaClient(fetch).createRow("u_log", { sp_no: "SP-1" }))
      .resolves.toEqual({});
  });

  it("accepts a non-JSON 200 response from a write", async () => {
    const fetch = providerFetch(async () => new Response("ok", {
      status: 200,
      headers: { "content-type": "text/plain" },
    }));

    await expect(schemaClient(fetch).updateRow("u_log", 11, { status: 2 }))
      .resolves.toBeUndefined();
  });

  it("rejects a 2xx response without a record array", async () => {
    for (const body of [{}, { record: { id: 9 } }, { record: "nope" }]) {
      const fetch = providerFetch(async () => jsonResponse(body));

      await expect(schemaClient(fetch).queryRows("u_log", "sp_no==SP-1"))
        .rejects.toEqual(expect.objectContaining<Partial<PowerSchoolError>>({
          code: "PROVIDER_ERROR",
          message: "PowerSchool returned an invalid schema response.",
        }));
    }
  });

  it("returns an empty list for a valid response with no records", async () => {
    const fetch = providerFetch(async () => jsonResponse({ record: [] }));

    await expect(schemaClient(fetch).queryRows("u_log", "sp_no==SP-1"))
      .resolves.toEqual([]);
  });
});
