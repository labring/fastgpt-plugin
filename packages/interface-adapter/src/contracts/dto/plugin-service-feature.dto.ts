import z from 'zod';

export const PluginServiceFeaturesDTOSchema = z.object({
  remoteDebug: z.boolean(),
  version: z.string().optional()
});

export type PluginServiceFeaturesDTO = z.infer<typeof PluginServiceFeaturesDTOSchema>;
