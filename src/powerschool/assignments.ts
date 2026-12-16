import { readFileSync } from "node:fs";
import { z } from "zod";
import { PowerSchoolService } from "./service.js";

const id = z.string().regex(/^[1-9]\d{0,14}$/);
const origin = z.url().refine(value => value.startsWith("https://") && new URL(value).origin === value);
const scope = { school: id.refine(value => value !== "999999"), year: id };
const amount = z.number().positive().max(1_000_000);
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
});
const settings = z.object({
  origin, proxyKey: z.string().min(32), users: z.record(z.string(), z.array(z.string())),
  scopes: z.record(z.string(), policySchema),
  credentials: z.object({ baseUrl: origin, clientId: z.string().min(1), clientSecret: z.string().min(1) }),
});
export type AssignmentSettings = z.infer<typeof settings>;
type Job = z.infer<typeof assignmentJob>;
type Policy = z.infer<typeof policySchema>;

export function loadAssignments(env: NodeJS.ProcessEnv = process.env): AssignmentSettings | undefined {
  if (!env.MAM_CONFIG_FILE) return undefined;
  const config = JSON.parse(readFileSync(env.MAM_CONFIG_FILE, "utf8"));
  const result = settings.safeParse({ ...config, proxyKey: env.MAM_PROXY_KEY,
    credentials: { baseUrl: config.sis, clientId: env.MAM_CLIENT_ID, clientSecret: env.MAM_CLIENT_SECRET } });
  if (!result.success) throw new Error("Invalid assignment settings or missing MAM credentials");
  return result.data;
}

export class AssignmentConflict extends Error {}

export class AssignmentService {
  private token = "";
  private expires = 0;
  private readonly oauth: PowerSchoolService;

  constructor(private readonly credentials: AssignmentSettings["credentials"], private readonly fetch: typeof globalThis.fetch) {
    this.oauth = new PowerSchoolService((url, init) => fetch(url, { ...init, redirect: "error" }));
  }

  private async request(path: string, method: string, expected: number, data?: unknown) {
    if (Date.now() >= this.expires) {
      const auth = await this.oauth.getAccessToken(this.credentials);
      this.token = auth.accessToken;
      this.expires = Date.now() + (auth.expiresIn - 60) * 1000;
    }
    const response = await this.fetch(this.credentials.baseUrl + path, {
      method, redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: { authorization: `Bearer ${this.token}`, accept: "application/json", "content-type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    if (response.status === 401) this.expires = 0;
    if (response.status !== expected) throw new Error(`SIS HTTP ${response.status}`);
    return response;
  }

  async apply(job: Job, policy: Policy) {
    const ids = job.rows.map(row => Number("section" in row ? row.section : row.id));
    if (new Set(ids).size !== ids.length) throw new AssignmentConflict("Duplicate sections");
    const query = job.mode === "delete" ? "deletable" : "eligible";
    const args = job.mode === "delete" ? { parent: Number(job.parent), expected: ids.length }
      : { sections: ids, title: job.fields.name, due: job.fields.due };
    const response = await this.request(`/ws/schema/query/org.school.mam.guard.${query}?pagesize=101`, "POST", 200,
      { school: Number(job.school), year: Number(job.year), ...args });
    const payload = z.object({ record: z.array(z.record(z.string(), z.unknown())) }).parse(await response.json());
    const aliases = new Set(["sectionid", "staffid", "ownerid", "linkid", "title", "due"]);
    const records = payload.record.map(item => {
      const record: Record<string, string> = {};
      for (const [key, value] of Object.entries(item)) {
        const alias = key.toLowerCase().split(".").pop()!;
        if (!aliases.has(alias)) continue;
        if (Object.hasOwn(record, alias)) throw new AssignmentConflict("Ambiguous PowerQuery column");
        record[alias] = String(value);
      }
      return record;
    });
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
      isscorespublish: false, _assignmentCategoryAssociations: [{ teachercategoryid: category, isprimary: true }],
    }));
    await this.request(`${path}?users_dcid=${teacher}`, "POST", 201, { _assignmentsections: sections });
    return "Created";
  }
}
