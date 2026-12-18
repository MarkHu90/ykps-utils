import { timingSafeEqual } from "node:crypto";

import type { FastifyReply, FastifyRequest } from "fastify";

export function createBearerAuthenticator(
  apiKeys: readonly string[],
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request, reply) => {
    const authorization = request.headers.authorization;
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];

    if (token !== undefined && apiKeys.some((apiKey) => securelyEquals(token, apiKey))) {
      return;
    }

    await reply.code(401).send({
      error: {
        code: "UNAUTHORIZED",
        message: "A valid bearer token is required.",
        requestId: request.id,
      },
    });
  };
}

function securelyEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  return (
    leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
  );
}
export interface AssignmentLicense {
  id: string;
  key: string;
  scopes: readonly string[];
}

export type LicensedRequest = FastifyRequest & {
  mamLicense?: AssignmentLicense;
};

export function createLicenseAuthenticator(
  licenses: readonly AssignmentLicense[],
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (request, reply) => {
    const authorization = request.headers.authorization;
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    const license = token === undefined
      ? undefined
      : licenses.find((item) => securelyEquals(token, item.key));

    if (license !== undefined) {
      (request as LicensedRequest).mamLicense = license;
      return;
    }

    await reply.code(401).send({
      error: {
        code: "UNAUTHORIZED",
        message: "A valid license is required.",
        requestId: request.id,
      },
    });
  };
}
