import { z } from 'zod';

export const rectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive()
});

export const driverActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('move'), x: z.number().finite(), y: z.number().finite() }),
  z.object({
    type: z.literal('click'),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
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

export const overlayStateSchema = z.object({
  visible: z.boolean(),
  rect: rectSchema.optional(),
  label: z.string().max(140).optional()
});

export const settingsSchema = z.object({
  provider: z.enum(['scripted', 'gemini']),
  mode: z.enum(['read-only', 'dry-run', 'drive']),
  driver: z.enum(['auto', 'xdotool', 'fixture']),
  overlayEnabled: z.boolean(),
  budgetMinutes: z.number().min(1).max(480),
  geminiApiKey: z.string().max(500)
});

export const generatedPlanStepSchema = z.object({
  kind: z.enum(['highlight', 'type', 'send', 'wait']),
  label: z.string().min(1).max(160),
  target: z.string().max(160).optional(),
  text: z.string().max(500).optional(),
  requiresApproval: z.boolean().optional().default(false),
  risk: z.enum(['low', 'medium', 'high']).optional().default('low')
});

export const generatedPlanSchema = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  warnings: z.array(z.string().max(240)).max(5).optional().default([]),
  steps: z.array(generatedPlanStepSchema).min(1).max(6)
});
