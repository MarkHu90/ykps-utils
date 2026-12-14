import { z } from "zod/v4";

export const fieldSourceSchema = z.union([
  z.strictObject({ control: z.string().trim().min(1) }),
  z.strictObject({ meta: z.string().trim().min(1) }),
  z.strictObject({
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
  }),
]);

export type FieldSource = z.infer<typeof fieldSourceSchema>;

export const approvalMappingConfigSchema = z.strictObject({
  templateId: z.string().trim().min(1),
  approvedStatus: z.number().int().positive().default(2),
  tables: z.strictObject({
    log: z.string().trim().min(1),
    pending: z.string().trim().min(1),
  }),
  logFields: z.record(z.string(), fieldSourceSchema),
  pendingFields: z.record(z.string(), fieldSourceSchema),
});

export type ApprovalMappingConfig = z.infer<typeof approvalMappingConfigSchema>;

export const syncApprovalRequestSchema = z.strictObject({
  spNo: z.string().trim().min(1).max(128)
    .regex(/^[A-Za-z0-9_-]+$/, "spNo contains unsupported characters."),
});

export type SyncApprovalRequest = z.infer<typeof syncApprovalRequestSchema>;

export const callbackVerificationQuerySchema = z.object({
  msg_signature: z.string().min(1),
  timestamp: z.string().min(1),
  nonce: z.string().min(1),
  echostr: z.string().min(1),
});

export type CallbackVerificationQuery = z.infer<
  typeof callbackVerificationQuerySchema
>;

export const callbackEventQuerySchema = z.object({
  msg_signature: z.string().min(1),
  timestamp: z.string().min(1),
  nonce: z.string().min(1),
});

export type CallbackEventQuery = z.infer<typeof callbackEventQuerySchema>;
