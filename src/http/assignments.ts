import type { FastifyInstance } from "fastify";
import { AssignmentConflict, AssignmentService, assignmentJob, type AssignmentSettings } from "../powerschool/assignments.js";
import { createBearerAuthenticator } from "./auth.js";

export const assignmentPath = "/v1/powerschool/assignments/apply";

export function registerAssignments(app: FastifyInstance, settings: AssignmentSettings, fetch = globalThis.fetch) {
  const service = new AssignmentService(settings.credentials, fetch);
  let busy = false;
  app.post(assignmentPath, {
    preHandler: createBearerAuthenticator([settings.proxyKey]), bodyLimit: 131072,
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = request.headers["x-mam-user"];
    if (request.headers.origin !== settings.origin || typeof user !== "string" || !Object.hasOwn(settings.users, user)) {
      return reply.code(403).send({ message: "Administrator access denied" });
    }
    const parsed = assignmentJob.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "Invalid assignment request or confirmation" });
    const job = parsed.data;
    const scope = `${job.school}:${job.year}`;
    const policy = settings.scopes[scope];
    if (!settings.users[user]?.includes(scope) || !policy?.modes.includes(job.mode)) {
      return reply.code(403).send({ message: "School, year or operation not authorized" });
    }
    if (busy) return reply.code(409).send({ message: "Service busy; refresh and preview again" });
    const audit = (outcome: string) => console.log(JSON.stringify({
      requestId: request.id, time: new Date().toISOString(), user, scope, mode: job.mode,
      ids: job.rows.map(row => row.id), outcome,
    }));
    busy = true;
    try {
      audit("start");
      const message = await service.apply(job, policy);
      audit(message);
      return { requestId: request.id, message };
    } catch (error) {
      const conflict = error instanceof AssignmentConflict;
      const message = conflict ? error.message : "Unconfirmed — check SIS before retrying";
      audit(message);
      return reply.code(conflict ? 409 : 502).send({ requestId: request.id, message });
    } finally {
      busy = false;
    }
  });
}
