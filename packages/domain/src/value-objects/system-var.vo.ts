import z from 'zod';

export const SystemVarSchema = z.object({
  app: z.object({
    id: z.string(),
    name: z.string()
  }),
  chat: z.object({
    chatId: z.string(),
    uid: z.string().optional(),
    usageId: z.string().optional()
  }),
  invokeToken: z.string().optional(),
  teamId: z.string().optional(),
  time: z.string(),
  usageId: z.string().optional()
});

export type SystemVarType = z.infer<typeof SystemVarSchema>;

export const PluginRuntimeSystemVarSchema = SystemVarSchema.omit({
  invokeToken: true,
  teamId: true
});

export type PluginRuntimeSystemVarType = z.infer<typeof PluginRuntimeSystemVarSchema>;

export function toPluginRuntimeSystemVar(
  systemVar: SystemVarType | PluginRuntimeSystemVarType
): PluginRuntimeSystemVarType {
  const runtimeSystemVar: Record<string, unknown> = {
    ...(systemVar as Record<string, unknown>)
  };
  delete runtimeSystemVar.invokeToken;
  delete runtimeSystemVar.teamId;
  return runtimeSystemVar as PluginRuntimeSystemVarType;
}
