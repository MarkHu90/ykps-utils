import type { FastifyInstance } from "fastify";
import { AssignmentConflict, AssignmentService, assignmentJob, scoreRequest, type AssignmentSettings } from "../powerschool/assignments.js";
import { createLicenseAuthenticator, type LicensedRequest } from "./auth.js";

export const assignmentPath = "/v1/powerschool/assignments/apply";

export function registerAssignments(app: FastifyInstance, settings: AssignmentSettings, fetch = globalThis.fetch) {
  const service = new AssignmentService(settings.credentials, fetch);
  const authenticate = createLicenseAuthenticator(settings.licenses);
  let busy = false;
  for (const action of ["preview", "apply"] as const) {
    app.post(`/v1/powerschool/assignments/scores/${action}`, {
      preHandler: authenticate, bodyLimit: 16384,
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const license = (request as LicensedRequest).mamLicense!;
      if (request.headers.origin !== settings.origin) {
        return reply.code(403).send({ message: "Origin not allowed" });
      }
      const parsed = scoreRequest.safeParse({ action, job: request.body });
      if (!parsed.success) return reply.code(400).send({ message: "Invalid score request" });
      const job = parsed.data.job;
      const scope = `${job.school}:${job.year}`;
      if (!license.scopes.includes(scope) || settings.scopes[scope]?.scoring !== true) {
        return reply.code(403).send({ message: "Scoring not authorized for school and year" });
      }
      if (busy) return reply.code(409).send({ message: "Service busy; refresh and preview again" });
      const audit = (outcome: string) => console.log(JSON.stringify({ requestId: request.id, time: new Date().toISOString(),
        license: license.id, scope, assignmentSectionId: job.assignmentSectionId, mode: `score.${action}`, outcome }));
      busy = true;
      try {
        if (parsed.data.action === "preview") return { requestId: request.id, ...await service.previewScores(parsed.data.job) };
        audit("start");
        const result = await service.applyScores(parsed.data.job);
        audit(result.complete ? "complete" : "stopped");
        return { requestId: request.id, ...result };
      } catch (error) {
        const conflict = error instanceof AssignmentConflict;
        audit(conflict ? "invalid roster or scores" : "preflight failed");
        return reply.code(conflict ? 409 : 502).send({ requestId: request.id,
          message: conflict ? error.message : "Unable to verify assignment roster" });
      } finally {
        busy = false;
      }
    });
  }
  app.post(assignmentPath, {
    preHandler: authenticate, bodyLimit: 131072,
  }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const license = (request as LicensedRequest).mamLicense!;
    if (request.headers.origin !== settings.origin) {
      return reply.code(403).send({ message: "Origin not allowed" });
    }
    const parsed = assignmentJob.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: "Invalid assignment request or confirmation" });
    const job = parsed.data;
    const scope = `${job.school}:${job.year}`;
    const policy = settings.scopes[scope];
    if (!license.scopes.includes(scope) || !policy?.modes.includes(job.mode)) {
      return reply.code(403).send({ message: "School, year or operation not authorized" });
    }
    if (busy) return reply.code(409).send({ message: "Service busy; refresh and preview again" });
    const audit = (outcome: string) => console.log(JSON.stringify({
      requestId: request.id, time: new Date().toISOString(), license: license.id, scope, mode: job.mode,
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
