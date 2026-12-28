import z from 'zod';

import { PluginBaseSchema, PluginTypeEnum } from './plugin-base.entity';

export const ExternalDatasetEventNameSchema = z.enum([
  'search',
  'validate',
  'listDatasets',
  'getDocument',
  'getChunk',
  'downloadDocument'
]);
export type ExternalDatasetEventNameType = z.infer<typeof ExternalDatasetEventNameSchema>;

export const ExternalDatasetMetaSchema = z
  .object({
    /** provider 标识，如 'dify' | 'ragflow' | 'maxkb' | 'custom-http' */
    provider: z.string().min(1).optional(),
    /** provider 文档地址，仅展示用 */
    docUrl: z.string().optional()
  })
  .strict();

export type ExternalDatasetMetaType = z.infer<typeof ExternalDatasetMetaSchema>;

export const ExternalDatasetSchema = z.object({
  ...PluginBaseSchema.shape,
  type: z.literal(PluginTypeEnum.externalDataset),
  secretSchema: z.any().optional(),
  inputSchema: z.any().optional(),
  supportedEvents: z
    .array(ExternalDatasetEventNameSchema)
    .min(1)
    .default(['search'])
    .refine((events) => events.includes('search'), {
      message: 'externalDataset plugin must support search event'
    }),
  meta: ExternalDatasetMetaSchema.optional()
});

export type ExternalDatasetType = z.output<typeof ExternalDatasetSchema>;
