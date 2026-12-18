import { readFileSync } from "node:fs";
import { z } from "zod";
import { PowerSchoolService } from "./service.js";

const id = z.string().regex(/^[1-9]\d{0,14}$/);
const origin = z.url().refine(value => value.startsWith("https://") && new URL(value).origin === value);
const scope = { school: id.refine(value => value !== "999999"), year: id };
const amount = z.number().positive().max(1_000_000);
const MAX_TOTAL_POINT_VALUE = 9999;
const guardResult = z.union([
  z.object({ record: z.array(z.record(z.string(), z.unknown())) }),
  z.strictObject({ "@extensions": z.string() }).transform(() => ({ record: [] })),
]);
const link = z.object({ id, staff: id, section: id, name: z.string(), due: z.iso.date() });
const section = z.object({ id, staff: id, category: id });
export const assignmentJob = z.discriminatedUnion("mode", [
  z.object({ ...scope, mode: z.enum(["individual", "shared"]), rows: z.array(section).min(1).max(100),
    fields: z.object({ name: z.string().trim().min(1).max(50), description: z.string().max(4000),
      due: z.iso.date(), points: amount, weight: amount, publish: z.boolean(), counted: z.boolean() }),
  }),
  z.object({ ...scope, mode: z.literal("delete"), parent: id, confirm: z.string(), rows: z.array(link).min(1).max(100) }),
]).refine(job => job.mode === "delete" ? job.confirm === `DELETE ${job.parent}`
  : job.mode !== "individual" || job.rows.length === 1);

const policySchema = z.object({
  modes: z.array(z.enum(["individual", "shared", "delete"])),
  categories: z.record(id, z.array(id)),
  scoring: z.boolean().optional(),
});
const scorePreview = z.strictObject({ ...scope, assignmentSectionId: id });
const scoreBatch = scorePreview.extend({
  scores: z.array(z.strictObject({ studentDcid: id, points: z.number().min(0).max(1_000_000) })).min(1).max(25),
}).refine(batch => new Set(batch.scores.map(score => score.studentDcid)).size === batch.scores.length);
export const scoreRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("preview"), job: scorePreview }),
  z.object({ action: z.literal("apply"), job: scoreBatch }),
]);
const rosterRow = z.object({
  ownerid: id, linkid: id, studentdcid: id, scoretype: z.literal("POINTS"),
  maxpoints: z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number).pipe(amount),
  hasscore: z.enum(["0", "1"]), rostercount: z.string().regex(/^\d+$/).transform(Number),
});
const rosterAliases = new Set(["ownerid", "linkid", "studentdcid", "scoretype", "maxpoints", "hasscore", "rostercount"]);
type ScoreTarget = z.infer<typeof scorePreview>;
type ScoreResult = { studentDcid: string; status: "written" | "skipped" | "failed" | "unconfirmed" | "not_attempted"; upstreamStatus?: number };
const licenseSchema = z.object({
  id: z.string().trim().min(1).max(100),
  key: z.string().min(32).max(500),
  scopes: z.array(z.string().regex(/^[1-9]\d*:[1-9]\d*$/)).min(1),
});
const settings = z.object({
  origin,
  licenses: z.array(licenseSchema).min(1).superRefine((licenses, context) => {
    for (const field of ["id", "key"] as const) {
      const seen = new Set<string>();
      for (const [index, license] of licenses.entries()) {
        if (seen.has(license[field])) {
          context.addIssue({ code: "custom", path: [index, field], message: `Duplicate license ${field}` });
        }
        seen.add(license[field]);
      }
    }
  }),
  scopes: z.record(z.string(), policySchema),
  credentials: z.object({ baseUrl: origin, clientId: z.string().min(1), clientSecret: z.string().min(1) }),
});
export type AssignmentSettings = z.infer<typeof settings>;
type Job = z.infer<typeof assignmentJob>;
type Policy = z.infer<typeof policySchema>;

export function loadAssignments(env: NodeJS.ProcessEnv = process.env): AssignmentSettings | undefined {
  if (!env.MAM_CONFIG_FILE) return undefined;
  const config = JSON.parse(readFileSync(env.MAM_CONFIG_FILE, "utf8"));
  const result = settings.safeParse({ ...config,
    credentials: { baseUrl: config.sis, clientId: env.MAM_CLIENT_ID, clientSecret: env.MAM_CLIENT_SECRET } });
  if (!result.success) {
    const reasons = result.error.issues.map(issue => `${issue.path.join(".") || "config"}: ${issue.message}`);
    throw new Error(`Invalid assignment settings or missing MAM credentials (${reasons.join("; ")})`);
  }
  return result.data;
}

export class AssignmentConflict extends Error {}
export class SisHttpError extends Error {
  constructor(readonly status: number, readonly detail = "") { super(`SIS HTTP ${status}`); }
}

function readAliases(item: Record<string, unknown>, aliases: Set<string>) {
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(item)) {
    const alias = key.toLowerCase().split(".").pop()!;
    if (!aliases.has(alias)) continue;
    if (Object.hasOwn(record, alias)) throw new AssignmentConflict("Ambiguous PowerQuery column");
    if (typeof value !== "string" && typeof value !== "number") throw new AssignmentConflict("Invalid PowerQuery column");
    record[alias] = String(value);
  }
  return record;
}

export class AssignmentService {
  private token = "";
  private expires = 0;
  private readonly oauth: PowerSchoolService;

  constructor(private readonly credentials: AssignmentSettings["credentials"], private readonly fetch: typeof globalThis.fetch) {
    this.oauth = new PowerSchoolService((url, init) => fetch(url, { ...init, redirect: "error" }));
  }

  private async request(path: string, method: string, expected: number, data?: unknown, deadline?: AbortSignal) {
    deadline?.throwIfAborted();
    if (Date.now() >= this.expires) {
      const auth = await this.oauth.getAccessToken(this.credentials);
      this.token = auth.accessToken;
      this.expires = Date.now() + (auth.expiresIn - 60) * 1000;
    }
    deadline?.throwIfAborted();
    const timeout = AbortSignal.timeout(15_000);
    const response = await this.fetch(this.credentials.baseUrl + path, {
      method, redirect: "error", signal: deadline ? AbortSignal.any([timeout, deadline]) : timeout,
      headers: { authorization: `Bearer ${this.token}`, accept: "application/json", "content-type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    if (response.status === 401) this.expires = 0;
    if (response.status !== expected) {
      const detail = await response.text().catch(() => "");
      throw new SisHttpError(response.status, detail.slice(0, 1000));
    }
    return response;
  }

  private async roster(target: ScoreTarget, deadline?: AbortSignal) {
    const response = await this.request("/ws/schema/query/org.school.mam.guard.scoring?pagesize=501", "POST", 200,
      { school: Number(target.school), year: Number(target.year), link: Number(target.assignmentSectionId) }, deadline);
    const payload = guardResult.parse(await response.json());
    const rows = payload.record.map(item => readAliases(item, rosterAliases));
    const parsed = z.array(rosterRow).min(1).max(500).safeParse(rows);
    if (!parsed.success) throw new AssignmentConflict("No eligible roster or unsupported assignment score type");
    const [first] = parsed.data;
    const students = new Map(parsed.data.map(row => [row.studentdcid, row.hasscore === "1"]));
    if (students.size !== rows.length || parsed.data.some(row => row.rostercount !== rows.length ||
      row.linkid !== target.assignmentSectionId || row.ownerid !== first!.ownerid || row.maxpoints !== first!.maxpoints)) {
      throw new AssignmentConflict("Incomplete or conflicting roster");
    }
    return { owner: first!.ownerid, maxPoints: first!.maxpoints, students };
  }

  async previewScores(target: ScoreTarget) {
    const { maxPoints, students } = await this.roster(target);
    return { maxPoints, students: Array.from(students, ([studentDcid, hasScore]) => ({ studentDcid, hasScore })) };
  }

  async applyScores(batch: z.infer<typeof scoreBatch>) {
    const deadline = AbortSignal.timeout(60_000);
    const { owner, maxPoints, students } = await this.roster(batch, deadline);
    if (batch.scores.some(score => !students.has(score.studentDcid) || score.points > maxPoints)) {
      throw new AssignmentConflict("Student outside assignment roster or points exceed assignment maximum");
    }
    const results: ScoreResult[] = [];
    let stopped = false;
    for (const { studentDcid, points } of batch.scores) {
      if (students.get(studentDcid)) results.push({ studentDcid, status: "skipped" });
      else if (stopped || deadline.aborted) {
        stopped = true;
        results.push({ studentDcid, status: "not_attempted" });
      }
      else {
        try {
          await this.request(`/ws/xte/score?users_dcid=${owner}`, "PUT", 200, {
            assignment_scores: [{
              yearid: Number(batch.year), studentsdcid: Number(studentDcid),
              _assignmentsection: { assignmentsectionid: Number(batch.assignmentSectionId) },
              actualscoreentered: String(points), actualscorekind: "REAL_SCORE",
            }],
          }, deadline);
          results.push({ studentDcid, status: "written" });
        } catch (error) {
          const upstreamStatus = error instanceof SisHttpError ? error.status : undefined;
          const denied = upstreamStatus !== undefined && [400, 401, 403, 404, 409, 422].includes(upstreamStatus);
          results.push({ studentDcid, status: denied ? "failed" : "unconfirmed", ...(upstreamStatus === undefined ? {} : { upstreamStatus }) });
          stopped = true;
        }
      }
    }
    return { complete: !stopped, results };
  }

  async apply(job: Job, policy: Policy) {
    const ids = job.rows.map(row => Number("section" in row ? row.section : row.id));
    if (new Set(ids).size !== ids.length) throw new AssignmentConflict("Duplicate sections");
    if (job.mode !== "delete" && job.fields.points * job.fields.weight > MAX_TOTAL_POINT_VALUE) {
      throw new AssignmentConflict("Total point value must be 9999 or less");
    }
    const query = job.mode === "delete" ? "deletable" : "eligible";
    const args = job.mode === "delete" ? { parent: Number(job.parent), expected: ids.length }
      : { sections: ids, title: job.fields.name, due: job.fields.due };
    const response = await this.request(`/ws/schema/query/org.school.mam.guard.${query}?pagesize=101`, "POST", 200,
      { school: Number(job.school), year: Number(job.year), ...args });
    const payload = guardResult.parse(await response.json());
    const aliases = new Set(["sectionid", "staffid", "ownerid", "linkid", "title", "due"]);
    const records = payload.record.map(item => readAliases(item, aliases));
    if (records.length !== ids.length) throw new AssignmentConflict("Scope, dates, duplicates, links or scores changed");
    const teacher = id.parse(records[0]?.ownerid);
    for (const [index, row] of job.rows.entries()) {
      const live = records.find(item => item.sectionid === String(ids[index]));
      if (!live || live.ownerid !== teacher || live.staffid !== row.staff) {
        throw new AssignmentConflict("Teacher changed or mixed teachers");
      }
      if ("section" in row && (live.linkid !== row.id || live.title !== row.name || live.due !== row.due)) {
        throw new AssignmentConflict("Assignment changed");
      }
    }
    const path = "/ws/xte/section/assignment/";
    if (job.mode === "delete") {
      const target = `${path}${job.parent}?users_dcid=${teacher}`;
      const lookup = await this.request(target, "GET", 200);
      const { _assignmentsections: links } = z.object({ _assignmentsections: z.array(z.object({
        assignmentsectionid: z.coerce.string(), sectionsdcid: z.coerce.string(),
      })) }).parse(await lookup.json());
      if (links.length !== ids.length || !job.rows.every(row => links.some(item =>
        item.assignmentsectionid === row.id && item.sectionsdcid === row.section))) {
        throw new AssignmentConflict("XTE links do not match preview");
      }
      await this.request(`${target}&force=false`, "DELETE", 204);
      return "Deleted";
    }
    const category = job.rows[0]!.category;
    if (!policy.categories[teacher]?.includes(category) || job.rows.some(row => row.category !== category)) {
      throw new AssignmentConflict("Category not approved or mixed categories");
    }
    const fields = job.fields;
    const sections = ids.map(sectionsdcid => ({
      sectionsdcid, name: fields.name, duedate: fields.due, scoretype: "POINTS",
      ...(fields.description ? { description: fields.description } : {}),
      scoreentrypoints: fields.points, weight: fields.weight, totalpointvalue: fields.points * fields.weight,
      iscountedinfinalgrade: fields.counted, publishoption: fields.publish ? "Immediately" : "Never",
      isscorespublish: false, _assignmentcategoryassociations: [{ teachercategoryid: category, isprimary: true }],
    }));
    await this.request(`${path}?users_dcid=${teacher}`, "POST", 201, { _assignmentsections: sections });
    return "Created";
  }
}
