import * as pluginServer from '@omp-desktop/plugin/server';
import { z } from 'zod';

const {
  defineRpc,
  PluginFileAttachmentItemSchema,
  PluginFileAttachmentReadSchema,
  PluginFileAttachmentChunkSchema,
} = pluginServer;

const PLUGIN_RESOLVED_IMAGE_MAX_COUNT = pluginServer.PLUGIN_RESOLVED_IMAGE_MAX_COUNT ?? 64;
const PLUGIN_RESOLVED_IMAGE_MAX_BYTES = pluginServer.PLUGIN_RESOLVED_IMAGE_MAX_BYTES ?? 20 * 1024 * 1024;

export const PluginAttachmentResolveSchema =
  pluginServer.PluginAttachmentResolveSchema ??
  z.object({
    id: z.string().min(1),
  });

export const PluginResolvedImageAssetSchema =
  pluginServer.PluginResolvedImageAssetSchema ??
  z.object({
    id: z.string().min(1),
    fileName: z.string().min(1),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    size: z.number().int().positive().max(PLUGIN_RESOLVED_IMAGE_MAX_BYTES),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    label: z.string().min(1).optional(),
    defaultSelected: z.boolean().optional(),
  });

export const PluginResolvedAttachmentWarningSchema =
  pluginServer.PluginResolvedAttachmentWarningSchema ??
  z.object({
    level: z.enum(['info', 'warning']),
    message: z.string().min(1),
  });

export const PluginResolvedAttachmentBundleSchema =
  pluginServer.PluginResolvedAttachmentBundleSchema ??
  z.object({
    title: z.string().min(1),
    subtitle: z.string().min(1).optional(),
    quotedText: z
      .object({
        text: z.string().min(1),
        label: z.string().min(1).optional(),
      })
      .optional(),
    images: z
      .array(PluginResolvedImageAssetSchema)
      .max(PLUGIN_RESOLVED_IMAGE_MAX_COUNT)
      .refine(
        (images) => new Set(images.map((image) => image.id)).size === images.length,
        'Resolved image asset IDs must be unique.',
      ),
    warnings: z.array(PluginResolvedAttachmentWarningSchema).optional(),
    rawFile: PluginFileAttachmentItemSchema.optional(),
  });

export const search = defineRpc({
  name: 'windows-chat-share.search',
  input: z.object({ query: z.string() }),
  output: z.object({ items: z.array(PluginFileAttachmentItemSchema) }),
});

export const readFile = defineRpc({
  name: 'windows-chat-share.read-file',
  input: PluginFileAttachmentReadSchema,
  output: PluginFileAttachmentChunkSchema,
});

export const resolveAttachment = defineRpc({
  name: 'windows-chat-share.resolve-attachment',
  input: PluginAttachmentResolveSchema,
  output: PluginResolvedAttachmentBundleSchema,
});
