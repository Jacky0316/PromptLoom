import { z } from 'zod';

export const CURRENT_SCHEMA_VERSION = 1;

export const PromptSegmentSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['system', 'user', 'assistant']),
  content: z.string()
});

export const PromptBodySchema = z.object({
  format: z.enum(['single', 'chat']),
  segments: z.array(PromptSegmentSchema).min(1)
});

export const VariableMetaSchema = z.object({
  label: z.string().default(''),
  source: z.string().default(''),
  example: z.string().default(''),
  updatedAt: z.string()
});

export const ProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string().default(''),
  isInbox: z.boolean().default(false),
  schemaVersion: z.number().int().default(CURRENT_SCHEMA_VERSION),
  createdAt: z.string(),
  updatedAt: z.string(),
  rev: z.number().int().min(1).default(1),
  deletedAt: z.string().nullable().default(null)
});

export const PromptSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1).max(120),
  description: z.string().default(''),
  variables: z.record(z.string(), VariableMetaSchema).default({}),
  liveVersionId: z.string().nullable().default(null),
  liveMarkedAt: z.string().nullable().default(null),
  nextVersionNo: z.number().int().min(1).default(1),
  modelHint: z.string().optional(),
  schemaVersion: z.number().int().default(CURRENT_SCHEMA_VERSION),
  createdAt: z.string(),
  updatedAt: z.string(),
  rev: z.number().int().min(1).default(1),
  deletedAt: z.string().nullable().default(null)
});

export const DraftSchema = z.object({
  promptId: z.string().min(1),
  body: PromptBodySchema,
  baseVersionId: z.string().nullable().default(null),
  schemaVersion: z.number().int().default(CURRENT_SCHEMA_VERSION),
  createdAt: z.string(),
  updatedAt: z.string(),
  rev: z.number().int().min(1).default(1)
});

export const SnippetSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  key: z.string().min(1).max(60),
  description: z.string().default(''),
  content: z.string(),
  variables: z.array(z.string()).default([]),
  schemaVersion: z.number().int().default(CURRENT_SCHEMA_VERSION),
  createdAt: z.string(),
  updatedAt: z.string(),
  rev: z.number().int().min(1).default(1),
  deletedAt: z.string().nullable().default(null)
});

export const SnippetLockEntrySchema = z.object({
  id: z.string(),
  key: z.string(),
  content: z.string(),
  hash: z.string()
});

export const PromptVersionSchema = z.object({
  id: z.string().min(1),
  promptId: z.string().min(1),
  versionNo: z.number().int().min(1),
  note: z.string().default(''),
  body: PromptBodySchema,
  variables: z.record(z.string(), VariableMetaSchema).default({}),
  snippetLock: z.record(z.string(), SnippetLockEntrySchema).default({}),
  flattened: z.string(),
  contentHash: z.string(),
  rolledBackFrom: z.string().nullable().default(null),
  schemaVersion: z.number().int().default(CURRENT_SCHEMA_VERSION),
  createdAt: z.string()
});

export type PromptSegment = z.infer<typeof PromptSegmentSchema>;
export type PromptBody = z.infer<typeof PromptBodySchema>;
export type VariableMeta = z.infer<typeof VariableMetaSchema>;
export type Project = z.infer<typeof ProjectSchema>;
export type Prompt = z.infer<typeof PromptSchema>;
export type Draft = z.infer<typeof DraftSchema>;
export type Snippet = z.infer<typeof SnippetSchema>;
export type SnippetLockEntry = z.infer<typeof SnippetLockEntrySchema>;
export type PromptVersion = z.infer<typeof PromptVersionSchema>;

export function createSingleTextBody(content: string, segmentId = 'seg_main'): PromptBody {
  return {
    format: 'single',
    segments: [{ id: segmentId, role: 'system', content }]
  };
}

export function getPrimaryText(body: PromptBody): string {
  return body.segments[0]?.content ?? '';
}

export function updatePrimaryText(body: PromptBody, content: string): PromptBody {
  const first = body.segments[0];
  if (!first) {
    return createSingleTextBody(content);
  }
  return {
    ...body,
    segments: [{ ...first, content }, ...body.segments.slice(1)]
  };
}
