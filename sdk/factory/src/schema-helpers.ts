import z from 'zod';

import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';

/**
 * String schema annotated with `format: "modelId"` so FastGPT renders a model selector
 * and passes the selected model identifier to the plugin handler.
 */
export const Model: z.ZodString = z.string().meta({ format: 'modelId' });

/**
 * String array schema annotated with `format: "datasetIds"` so FastGPT renders a dataset
 * selector and passes the selected dataset IDs (`string[]`) to the plugin handler.
 */
export const Datasets: z.ZodArray<z.ZodString> = z.array(z.string()).meta({ format: 'datasetIds' });

type UiFieldDefinition<T extends z.ZodType> = {
  type: T;
  title: I18nStringType;
  description?: I18nStringType;
  placeholder?: I18nStringType;
};

export type InputFieldDefinition<T extends z.ZodType = z.ZodType> = UiFieldDefinition<T> & {
  isToolParam?: boolean;
};

export type OutputFieldDefinition<T extends z.ZodType = z.ZodType> = UiFieldDefinition<T> & {
  isToolParam?: never;
};

export type SecretFieldDefinition<T extends z.ZodType = z.ZodType> = UiFieldDefinition<T> & {
  isSecret: boolean;
  isToolParam?: never;
};

type FieldDefinition = UiFieldDefinition<z.ZodType> & {
  isToolParam?: boolean;
  isSecret?: boolean;
};
type FieldMap<T extends Record<string, FieldDefinition>> = {
  -readonly [K in keyof T]: T[K]['type'];
};

function isNonEmptyRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  for (const key in value) {
    if (Object.hasOwn(value, key)) {
      return true;
    }
  }

  return false;
}

function createSchemaFromFields<const T extends Record<string, FieldDefinition>>(
  fields: T
): z.ZodObject<FieldMap<T>> {
  const shape: Record<string, z.ZodType> = Object.create(null);

  for (const key in fields) {
    if (!Object.hasOwn(fields, key)) {
      continue;
    }

    const field = fields[key];
    const existingMetadata = field.type.meta() ?? {};
    const existingI18n = isNonEmptyRecord(existingMetadata['x-i18n'])
      ? existingMetadata['x-i18n']
      : {};
    const i18nMetadata: Record<string, unknown> = { ...existingI18n };
    const mergedMetadata: z.GlobalMeta = {
      ...existingMetadata,
      title: field.title.en,
      'x-i18n': i18nMetadata
    };
    mergedMetadata.toolDescription = undefined;

    i18nMetadata.title = field.title;
    if (field.placeholder !== undefined) {
      mergedMetadata.placeholder = field.placeholder.en;
      i18nMetadata.placeholder = field.placeholder;
    }


    if (field.description !== undefined) {
      mergedMetadata.description = field.description.en;
      i18nMetadata.description = field.description;
    }


    if (field.isToolParam !== undefined) {
      mergedMetadata.isToolParam = field.isToolParam;
    }

    if (field.isSecret !== undefined) {
      mergedMetadata.isSecret = field.isSecret;
    }

    shape[key] = field.type.meta(mergedMetadata);
  }

  return z.object(shape) as z.ZodObject<FieldMap<T>>;
}

export function defineInputSchema<const T extends Record<string, InputFieldDefinition>>(
  fields: T
): z.ZodObject<{ -readonly [K in keyof T]: T[K]['type'] }> {
  return createSchemaFromFields(fields);
}

export function defineOutputSchema<const T extends Record<string, OutputFieldDefinition>>(
  fields: T
): z.ZodObject<{ -readonly [K in keyof T]: T[K]['type'] }> {
  return createSchemaFromFields(fields);
}

export function defineSecretSchema<const T extends Record<string, SecretFieldDefinition>>(
  fields: T
): z.ZodObject<{ -readonly [K in keyof T]: T[K]['type'] }> {
  return createSchemaFromFields(fields);
}
