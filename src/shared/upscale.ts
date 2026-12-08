import { z } from 'zod';

/**
 * 宿主内置图像超分（Upscayl NCNN）。
 * 语义：对所选资产逐张放大并**覆盖原文件**，不改变资产身份与路径。
 */

export const upscaleModelSchema = z.enum(['standard', 'digital-art']);
export type UpscaleModel = z.infer<typeof upscaleModelSchema>;

export const upscaleRequestSchema = z.strictObject({
  libraryId: z.string().min(1),
  assetIds: z.array(z.string().min(1)).min(1).max(500),
  scale: z.union([z.literal(1), z.literal(2), z.literal(4)]).default(4),
  model: upscaleModelSchema.default('standard'),
});
export type UpscaleRequest = z.input<typeof upscaleRequestSchema>;

export const upscaleFailureSchema = z.strictObject({
  assetId: z.string(),
  message: z.string(),
});

export const upscaleResultSchema = z.strictObject({
  ok: z.literal(true),
  total: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.array(upscaleFailureSchema),
});
export type UpscaleResult = z.infer<typeof upscaleResultSchema>;

export const upscaleErrorResultSchema = z.strictObject({
  ok: z.literal(false),
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
  }),
});
