import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAssignments } from "../../src/http/assignments.js";

const origin = "https://sis.example.org";
const key = "a".repeat(36);
const rows = ["1", "2"].map(id => ({ id, staff: "7", category: "647" }));
const fields = { name: "Exam", description: "", points: 25, weight: 4, due: "2026-10-10", publish: true, counted: true };
const shared = { school: "20", year: "36", mode: "shared", fields, rows };
const deletion = { school: "20", year: "36", mode: "delete", parent: "33", confirm: "DELETE 33",
  rows: [{ id: "91", section: "1", staff: "7", name: fields.name, due: fields.due }] };

function setup() {
  const app = Fastify();
  const call = vi.fn<typeof fetch>();
  registerAssignments(app, {
    origin, licenses: [{ id: "school-20", key, scopes: ["20:36"] }],
    scopes: { "20:36": { modes: ["individual", "shared", "delete"], categories: { "123": ["647"] } } },
    credentials: { baseUrl: origin, clientId: "test", clientSecret: "test" },
  }, call);
  const post = (payload: object, headers = {}) => app.inject({ method: "POST",
    url: "/v1/powerschool/assignments/apply", payload, headers: {
      origin, authorization: `Bearer ${key}`, ...headers,
    } });
  call.mockResolvedValueOnce(Response.json({ access_token: "test", token_type: "Bearer", expires_in: 3600 }));
  return { post, call };
}

const records = rows.map(row => ({ sectionid: row.id, staffid: "7", ownerid: "123", linkid: "91", title: fields.name, due: fields.due }));

describe("assignment gateway", () => {
  it("accepts additive PowerQuery and XTE metadata without forwarding it", async () => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json({ pagination: {}, record: [{ ...records[0], future: { id: 5 } }] }))
      .mockResolvedValueOnce(Response.json({ extra: true, _assignmentsections: [
        { assignmentsectionid: 91, sectionsdcid: "1", _assignmentStudentAssociations: [{ future: true }] },
      ] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await post(deletion)).json().message).toBe("Deleted");
    expect(call.mock.calls[3]?.[1]?.body).toBeUndefined();
  });

  it("does not let an additional qualified field override a changed teacher", async () => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json({ record: records.map(row => ({ ...row, staffid: "8", "other.staffid": "7" })) }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect((await post(shared)).statusCode).toBe(409);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each([{}, { _assignmentsections: [{ sectionsdcid: 1 }] }])("stops on missing XTE evidence: %j", async payload => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json({ record: records.slice(0, 1) }))
      .mockResolvedValueOnce(Response.json(payload));
    expect((await post(deletion)).statusCode).toBeGreaterThanOrEqual(400);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("denies untrusted callers, other schools and detach before OAuth", async () => {
    const { post, call } = setup();
    expect((await post(shared, { authorization: "Bearer other" })).statusCode).toBe(401);
    expect((await post(shared, { origin: "https://other.example.org" })).statusCode).toBe(403);
    expect((await post({ ...shared, school: "21" })).statusCode).toBe(403);
    expect((await post({ ...shared, mode: "detach" })).statusCode).toBe(400);
    expect(call).not.toHaveBeenCalled();
  });

  it.each(["individual", "shared"])("creates one %s group after checking the scope", async mode => {
    const { post, call } = setup();
    const size = mode === "shared" ? 2 : 1;
    call.mockResolvedValueOnce(Response.json({ record: records.slice(0, size) }))
      .mockResolvedValueOnce(new Response(null, { status: 201 }));
    expect((await post({ ...shared, mode, rows: rows.slice(0, size) })).json().message).toBe("Created");
    expect(call).toHaveBeenCalledTimes(3);
    expect(call.mock.calls[2]?.[0]).toBe(`${origin}/ws/xte/section/assignment/?users_dcid=123`);
    const sections = JSON.parse(String(call.mock.calls[2]?.[1]?.body))._assignmentsections;
    expect(sections).toHaveLength(size);
    for (const section of sections) {
      expect(section._assignmentcategoryassociations).toEqual([{ teachercategoryid: "647", isprimary: true }]);
    }
  });

  it.each([shared, deletion])("stops $mode on a metadata-only PowerQuery result", async job => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json({ "@extensions": "" }));
    expect((await post(job)).statusCode).toBe(409);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each([{}, { "@extensions": "", record: null }])("rejects malformed PowerQuery results: %j", async payload => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json(payload));
    expect((await post(deletion)).statusCode).toBe(502);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("refuses incomplete preflight or changed links", async () => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json({ record: [] }))
      .mockResolvedValueOnce(Response.json({ record: records.slice(0, 1) }))
      .mockResolvedValueOnce(Response.json({ _assignmentsections: [] }));
    expect((await post(deletion)).statusCode).toBe(409);
    expect((await post(deletion)).statusCode).toBe(409);
    expect(call).toHaveBeenCalledTimes(4);
  });

  it("rejects total point values above 9999 before calling SIS", async () => {
    const { post, call } = setup();
    const response = await post({ ...shared, fields: { ...fields, points: 100, weight: 100 } });
    expect(response.statusCode).toBe(409);
    expect(response.json().message).toContain("9999");
    expect(call).not.toHaveBeenCalled();
  });

  it("reports the failing SIS status on an upstream error", async () => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const response = await post(shared);
    expect(response.statusCode).toBe(502);
    expect(response.json().message).toContain("SIS HTTP 403");
  });

  it("deletes only matching links without forcing", async () => {
    const { post, call } = setup();
    call.mockResolvedValueOnce(Response.json({ record: records.slice(0, 1) }))
      .mockResolvedValueOnce(Response.json({ _assignmentsections: [{ assignmentsectionid: 91, sectionsdcid: 1 }] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect((await post(deletion)).json().message).toBe("Deleted");
    expect(call).toHaveBeenLastCalledWith(`${origin}/ws/xte/section/assignment/33?users_dcid=123&force=false`, expect.objectContaining({ method: "DELETE" }));
  });
});
