import { z } from 'zod';
import { DEFAULT_OPENCODE_MODEL } from './opencode';

export const rectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().positive(),
  height: z.number().positive()
});

export const semanticRoleSchema = z.enum([
  'button',
  'textField',
  'link',
  'menuItem',
  'tab',
  'checkbox',
  'radio',
  'listItem',
  'comboBox',
  'scrollBar',
  'text',
  'window',
  'other'
]);

export const resolvedTargetSchema = z.object({
  role: semanticRoleSchema,
  rawRole: z.string().max(200).optional(),
  label: z.string().max(500),
  text: z.string().max(1000).optional(),
  app: z.string().max(200).optional(),
  window: z.string().max(400).optional(),
  pid: z.number().int().nullable().optional(),
  bounds: rectSchema,
  source: z.enum(['accessibility', 'ocr', 'vision']),
  confidence: z.number().min(0).max(1),
  id: z.string().max(160).optional(),
  enabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  selected: z.boolean().optional(),
  checked: z.boolean().optional(),
  value: z.string().max(500).optional()
});

export const desktopWindowSchema = z.object({
  id: z.string().max(80),
  pid: z.number().int().nullable(),
  title: z.string().max(400),
  app: z.string().max(200),
  bounds: rectSchema
});

export const desktopObservationSchema = z.object({
  activeWindow: desktopWindowSchema.nullable(),
  targets: z.array(resolvedTargetSchema).max(200),
  accessibility: z.enum(['ready', 'unavailable', 'empty']),
  ocr: z.enum(['ready', 'unavailable', 'empty']),
  notice: z.string().max(1200).optional()
});

export const semanticTargetSchema = z.object({
  role: semanticRoleSchema.optional(),
  label: z.string().max(200).optional(),
  app: z.string().max(120).optional(),
  window: z.string().max(200).optional(),
  text: z.string().max(400).optional(),
  exact: z.boolean().optional(),
  index: z.number().int().min(0).max(50).optional()
});

export const verificationSchema = z.object({
  kind: z.enum(['targetText', 'screenText', 'windowTitle', 'changed', 'targetState']),
  text: z.string().max(400).optional(),
  target: semanticTargetSchema.optional(),
  timeoutMs: z.number().int().min(200).max(5000).optional(),
  state: z.enum(['present', 'absent', 'enabled', 'disabled', 'focused', 'checked', 'unchecked']).optional()
});

export const planStepSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.enum(['highlight', 'focus', 'click', 'type', 'key', 'scroll', 'send', 'delete', 'wait']),
  label: z.string().min(1).max(200),
  target: semanticTargetSchema.optional(),
  text: z.string().max(500).optional(),
  key: z.string().max(80).optional(),
  amount: z.number().int().min(-20).max(20).optional(),
  requiresApproval: z.boolean().optional(),
  risk: z.enum(['low', 'medium', 'high']).optional(),
  verification: verificationSchema.optional()
});

export const overlayStateSchema = z.object({
  visible: z.boolean(),
  rect: rectSchema.optional(),
  label: z.string().max(200).optional()
});

export const customProviderFormatSchema = z.enum(['openai', 'gemini']);

export const customProviderConnectionSchema = z.object({
  baseUrl: z.string().max(500),
  apiKey: z.string().max(500).optional().default(''),
  model: z.string().max(160),
  format: customProviderFormatSchema,
  headers: z.record(z.string(), z.string()).optional().default({})
});

export const customProviderProfileSchema = customProviderConnectionSchema.extend({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(120),
  baseUrl: z.string().min(1).max(500),
  model: z.string().min(1).max(160)
});

export const settingsSchema = z.object({
  provider: z.enum(['scripted', 'gemini', 'opencode', 'custom']),
  mode: z.enum(['read-only', 'dry-run', 'drive']),
  driver: z.enum(['auto', 'xdotool', 'ydotool', 'fixture']),
  overlayEnabled: z.boolean(),
  budgetMinutes: z.number().min(1).max(480),
  geminiApiKey: z.string().max(500),
  opencodeApiKey: z.string().max(500).optional().default(''),
  opencodeModel: z.string().max(120).optional().default(DEFAULT_OPENCODE_MODEL),
  customProviders: z.array(customProviderProfileSchema).max(50).optional().default([]),
  customProviderId: z.string().max(80).optional().default(''),
  updateChannel: z.enum(['stable', 'beta']).optional().default('stable'),
  autoUpdate: z.boolean().optional().default(true)
});

export const driverActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), x: z.number(), y: z.number() }),
  z.object({
    type: z.literal('click'),
    x: z.number().optional(),
    y: z.number().optional(),
    button: z.enum(['left', 'right', 'middle']).optional()
  }),
  z.object({
    type: z.literal('type'),
    text: z.string().max(500),
    focusScratch: z.boolean().optional()
  }),
  z.object({ type: z.literal('key'), key: z.string().min(1).max(80) }),
  z.object({ type: z.literal('scroll'), amount: z.number().int().min(-20).max(20) })
]);

export const generatedPlanStepSchema = z.object({
  kind: z.enum(['highlight', 'focus', 'click', 'type', 'key', 'scroll', 'send', 'delete', 'wait']),
  label: z.string().min(1).max(180),
  target: semanticTargetSchema.optional(),
  text: z.string().max(500).optional(),
  key: z.string().max(80).optional(),
  amount: z.number().int().min(-20).max(20).optional(),
  requiresApproval: z.boolean().optional().default(false),
  risk: z.enum(['low', 'medium', 'high']).optional().default('low'),
  verification: verificationSchema.optional()
});

export const generatedPlanSchema = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(700),
  warnings: z.array(z.string().max(300)).max(5).optional().default([]),
  steps: z.array(generatedPlanStepSchema).min(1).max(8)
});

export const replanContextSchema = z.object({
  userRequest: z.string().min(1).max(1000),
  planTitle: z.string().min(1).max(200),
  completed: z
    .array(z.object({ label: z.string().max(300), detail: z.string().max(600) }))
    .max(24),
  failedStep: z
    .object({ label: z.string().max(300), detail: z.string().max(600) })
    .optional(),
  reason: z.string().min(1).max(500),
  replanCount: z.number().int().min(0).max(10),
  maxReplans: z.number().int().min(1).max(10),
  maxSteps: z.number().int().min(1).max(8)
});
