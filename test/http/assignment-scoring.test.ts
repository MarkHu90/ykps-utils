import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerAssignments } from "../../src/http/assignments.js";

const origin = "https://sis.example.org";
const key = "a".repeat(36);
const scope = { school: "20", year: "36", assignmentSectionId: "91" };
const scores = [{ studentDcid: "101", points: 3 }, { studentDcid: "102", points: 8.5 }];
const roster = (existing = "0", type = "POINTS", count = "2") => Response.json({ record: scores.map(({ studentDcid }, index) => ({
  ownerid: "123", linkid: "91", studentdcid: studentDcid, scoretype: type, maxpoints: "10",
  hasscore: index === 0 ? existing : "0", rostercount: count, additional: "ignored",
})) });

function setup(scoring = true) {
  const app = Fastify();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const settings = { origin, proxyKey: key, users: { tester: ["20:36"] },
    scopes: { "20:36": { modes: [], categories: {}, scoring } },
    credentials: { baseUrl: origin, clientId: "test", clientSecret: "test" },
  };
  registerAssignments(app, settings, fetch);
  const post = (action: string, payload: object) => app.inject({
    method: "POST", url: `/v1/powerschool/assignments/scores/${action}`, payload,
    headers: { origin, authorization: `Bearer ${key}`, "x-mam-user": "tester" },
  });
  fetch.mockResolvedValueOnce(Response.json({ access_token: "test", token_type: "Bearer", expires_in: 3600 }));
  return { post, fetch };
}

describe("assignment scoring gateway", () => {
  it("denies scoring without mode or scope access before OAuth", async () => {
    const disabled = setup(false);
    expect((await disabled.post("preview", scope)).statusCode).toBe(403);
    expect(disabled.fetch).not.toHaveBeenCalled();
    const enabled = setup();
    expect((await enabled.post("apply", { ...scope, school: "21", scores })).statusCode).toBe(403);
    expect(enabled.fetch).not.toHaveBeenCalled();
  });

  it("previews a scoped roster without any writes", async () => {
    const { post, fetch } = setup();
    fetch.mockResolvedValueOnce(roster("1"));
    expect((await post("preview", scope)).json()).toMatchObject({ maxPoints: 10, students: [
      { studentDcid: "101", hasScore: true }, { studentDcid: "102", hasScore: false },
    ] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("uses each student's own score and disables standard-score propagation", async () => {
    const { post, fetch } = setup();
    fetch.mockResolvedValueOnce(roster()).mockResolvedValueOnce(new Response(null)).mockResolvedValueOnce(new Response(null));
    expect((await post("apply", { ...scope, scores })).json()).toMatchObject({ complete: true, results: scores.map(({ studentDcid }) => ({ studentDcid, status: "written" })) });
    expect(fetch.mock.calls.slice(2).map(([url, init]) => ({ url, method: init?.method, body: JSON.parse(String(init?.body)) }))).toEqual(
      scores.map(({ studentDcid, points }) => ({ url: `${origin}/ws/xte/score/assignment?users_dcid=123&status=A&push_assignment_scores=false`,
        method: "PUT", body: { yearid: 36, studentsdcid: Number(studentDcid), _assignmentsection: { assignmentsectionid: 91 },
          actualscoreentered: String(points), ActualScoreKind: "REAL_SCORE" },
      })),
    );
  });

  it.each([{ studentDcid: "103", points: 1 }, { studentDcid: "101", points: 11 }])("rejects invalid scores: %j", async score => {
    const { post, fetch } = setup();
    fetch.mockResolvedValueOnce(roster());
    expect((await post("apply", { ...scope, scores: [score] })).statusCode).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects duplicate student IDs before OAuth", async () => {
    const { post, fetch } = setup();
    expect((await post("apply", { ...scope, scores: [scores[0], scores[0]] })).statusCode).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([["GRADESCALE", "2"], ["POINTS", "3"]])("rejects unsupported types or incomplete rosters (%s, %s)", async (type, count) => {
    const { post, fetch } = setup();
    fetch.mockResolvedValueOnce(roster("0", type, count));
    expect((await post("apply", { ...scope, scores })).statusCode).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("skips existing records and reports a confirmed rejection", async () => {
    const { post, fetch } = setup();
    fetch.mockResolvedValueOnce(roster("1")).mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await post("apply", { ...scope, scores })).json()).toMatchObject({ complete: false, results: [
      { status: "skipped" }, { status: "failed", upstreamStatus: 403 },
    ] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("stops after an ambiguous write without retrying", async () => {
    const { post, fetch } = setup();
    fetch.mockResolvedValueOnce(roster()).mockRejectedValueOnce(new Error("timeout"));
    expect((await post("apply", { ...scope, scores })).json()).toMatchObject({ complete: false, results: [
      { status: "unconfirmed" }, { status: "not_attempted" },
    ] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
