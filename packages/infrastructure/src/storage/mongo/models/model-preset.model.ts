import { type InferSchemaType, Schema } from 'mongoose';

import { ModelPresetSourceSchema } from '@domain/entities/model-preset.entity';

import { defineModel } from './utils';

const schema = new Schema({
  pluginId: { type: String, required: true },
  provider: { type: String, required: true },
  version: { type: String, required: true },
  etag: { type: String, required: true },
  source: {
    type: String,
    required: true,
    enum: ModelPresetSourceSchema.options
  },
  order: { type: Number, required: false },
  avatarFileKey: { type: String, required: false },
  channelAvatarFileKeys: { type: Object, required: false },
  presets: { type: Schema.Types.Mixed, required: true },
  updatedAt: { type: Date, default: Date.now, required: true }
})
  .index({ provider: 1 }, { unique: true })
  .index({ pluginId: 1 }, { unique: true });

export type MongoModelPresetSchemaType = InferSchemaType<typeof schema>;

const model = defineModel('model_presets', schema);

export default model;
