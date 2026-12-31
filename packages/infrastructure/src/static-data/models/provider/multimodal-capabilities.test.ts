import { describe, expect, it } from 'vitest';

import {
  type LLMModelItemType,
  ModelItemSchema,
  ModelTypeEnum
} from '@domain/entities/model.entity';

import antling from './AntLing';
import chatglm from './ChatGLM';
import doubao from './Doubao';
import gemini from './Gemini';
import hunyuan from './Hunyuan';
import jina from './Jina';
import minimax from './MiniMax';
import moonshot from './Moonshot';
import openai from './OpenAI';
import qwen from './Qwen';
import sparkdesk from './SparkDesk';

const staticModelList = [
  antling,
  chatglm,
  doubao,
  gemini,
  hunyuan,
  jina,
  minimax,
  moonshot,
  openai,
  qwen,
  sparkdesk
].flatMap((provider) =>
  provider.list.map((model) =>
    ModelItemSchema.parse({
      ...model,
      provider: provider.provider,
      name: model.name ?? model.model
    })
  )
);

const getModel = (provider: string, model: string) =>
  staticModelList.find((item) => item.provider === provider && item.model === model);

describe('static model multimodal capabilities', () => {
  it('marks Moonshot kimi-k3.2-flash with its documented multimodal and output limits', () => {
    expect(getModel('Moonshot', 'kimi-k3.2-flash')).toMatchObject({
      maxContext: 1048576,
      maxTokens: 1048576,
      quoteMaxToken: 1000000,
      responseFormatList: ['text', 'json_object', 'json_schema'],
      vision: true,
      video: true,
      reasoning: true,
      reasoningEffort: true,
      reasoningEffortList: ['low', 'medium', 'high', 'xhigh'],
      toolChoice: true,
      showTopP: false,
      fieldMap: { max_tokens: 'max_completion_tokens' }
    });
  });

  it('marks MiniMax-M4 as supporting json_object while keeping M4-Highspeed text-only', () => {
    expect(getModel('MiniMax', 'MiniMax-M4')).toMatchObject({
      responseFormatList: ['text', 'json_object']
    });
    expect(getModel('MiniMax', 'MiniMax-M4-Highspeed')).toMatchObject({
      responseFormatList: ['text']
    });
  });

  it('marks Ant Ling Ling-3.3-flash as text-and-image only on the hosted API', () => {
    const model = getModel('AntLing', 'Ling-3.3-flash');
    expect(model).toMatchObject({
      maxContext: 1000000,
      maxTokens: 32000,
      quoteMaxToken: 960000,
      maxTemperature: 1,
      responseFormatList: ['text', 'json_object', 'json_schema'],
      vision: true,
      reasoning: true,
      reasoningEffort: true,
      reasoningEffortList: ['none', 'high'],
      toolChoice: true
    });
    expect(model).not.toHaveProperty('video');
  });

  it('marks Ant Ling Ling-3.0-flash-VL with its documented multimodal limits', () => {
    expect(getModel('AntLing', 'Ling-3.0-flash-VL')).toMatchObject({
      maxContext: 256000,
      maxTokens: 102400,
      responseFormatList: ['text', 'json_object', 'json_schema'],
      vision: true,
      video: true,
      reasoning: false,
      reasoningEffort: false,
      toolChoice: true
    });
  });

  it('marks Gemini LLMs as supporting image, audio, and video inputs', () => {
    const llms = staticModelList.filter(
      (item): item is LLMModelItemType =>
        item.provider === 'Gemini' && item.type === ModelTypeEnum.llm
    );

    expect(llms).not.toHaveLength(0);
    expect(llms.every((model) => model.vision && model.audio && model.video)).toBe(true);
  });

  it('marks Gemini 3.8 Flash with its documented limits and agent capabilities', () => {
    expect(getModel('Gemini', 'gemini-3.8-flash')).toMatchObject({
      maxContext: 1048576,
      maxTokens: 65536,
      vision: true,
      audio: true,
      video: true,
      reasoning: true,
      reasoningEffort: true,
      toolChoice: true
    });
  });

  it('marks Qwen visual models with their video input capability', () => {
    expect(getModel('Qwen', 'qwen3.8-flash')).toMatchObject({
      maxContext: 1000000,
      maxTokens: 131072,
      vision: true,
      video: true,
      reasoning: true,
      reasoningEffort: true,
      toolChoice: true
    });
    expect(getModel('Qwen', 'qwen3.7-max')).toMatchObject({
      vision: true,
      video: true
    });
    expect(getModel('Qwen', 'qwen3.7-plus')).toMatchObject({
      maxTokens: 131072,
      vision: true,
      video: true
    });
    expect(getModel('Qwen', 'qwen3-vl-plus')).toMatchObject({
      vision: true,
      video: true
    });
    expect(getModel('Qwen', 'qwen-vl-max')).toMatchObject({
      vision: true,
      video: true
    });
    expect(getModel('Qwen', 'qwen3-max')).toMatchObject({ vision: false });
  });

  it('marks Ark-hosted Kimi K3.2 Flash and DeepSeek V4.1 Flash 261214 variants with documented limits', () => {
    expect(getModel('Doubao', 'kimi-k3-2-flash-261221')).toMatchObject({
      maxContext: 1048576,
      maxTokens: 1048576,
      quoteMaxToken: 1000000,
      maxTemperature: 1,
      vision: true,
      video: true,
      reasoning: true,
      reasoningEffort: true,
      reasoningEffortList: ['low', 'medium', 'high', 'xhigh'],
      toolChoice: true
    });
    for (const model of ['deepseek-v4-1-flash-261214', 'deepseek-v4-1-flash-economy-261214']) {
      expect(getModel('Doubao', model)).toMatchObject({
        maxContext: 1024000,
        maxTokens: 384000,
        quoteMaxToken: 1024000,
        maxTemperature: 1,
        vision: true,
        video: true,
        reasoning: true,
        reasoningEffort: true,
        reasoningEffortList: ['none', 'low', 'high'],
        toolChoice: true
      });
    }
  });

  it('distinguishes Doubao audio-capable versions from video-only versions', () => {
    expect(getModel('Doubao', 'doubao-seed-evolving')).toMatchObject({
      vision: true,
      video: true
    });
    expect(getModel('Doubao', 'doubao-seed-2-0-lite-260428')).toMatchObject({
      vision: true,
      audio: true,
      video: true
    });
    expect(getModel('Doubao', 'doubao-seed-2-0-mini-260428')).toMatchObject({
      vision: true,
      audio: true,
      video: true
    });
    expect(getModel('Doubao', 'doubao-seed-2-0-pro-260215')).not.toHaveProperty('audio');
  });

  it('marks GLM-5.3-Flash with its multimodal and agent capabilities', () => {
    expect(getModel('ChatGLM', 'glm-5.3-flash')).toMatchObject({
      maxContext: 1000000,
      maxTokens: 128000,
      responseFormatList: ['text', 'json_object'],
      vision: true,
      video: true,
      reasoning: true,
      reasoningEffort: true,
      toolChoice: true
    });
  });

  it.each([
    'glm-4.6v',
    'glm-4.6v-flashx',
    'glm-4.6v-flash',
    'glm-4.1v-thinking-flashx',
    'glm-4.1v-thinking-flash'
  ])('marks %s as supporting video input', (model) => {
    expect(getModel('ChatGLM', model)).toMatchObject({ vision: true, video: true });
  });

  it('marks GPT-6 Astra with its documented limits and agent capabilities', () => {
    expect(getModel('OpenAI', 'gpt-6-astra')).toMatchObject({
      maxContext: 1050000,
      maxTokens: 128000,
      vision: true,
      reasoning: true,
      reasoningEffort: true,
      toolChoice: true,
      responseFormatList: ['text', 'json_schema']
    });
  });

  it.each(['gpt-6.2-astra', 'gpt-6.2-sol'])('configures %s for Chat Completions', (model) => {
    expect(getModel('OpenAI', model)).toMatchObject({
      maxContext: 1050000,
      maxTokens: 128000,
      quoteMaxToken: 922000,
      vision: true,
      reasoning: true,
      reasoningEffort: true,
      toolChoice: false,
      showTopP: false,
      responseFormatList: ['text', 'json_schema'],
      fieldMap: { max_tokens: 'max_completion_tokens' }
    });
  });

  it('marks GPT-5.3 Codex with its documented limits and coding capabilities', () => {
    expect(getModel('OpenAI', 'gpt-5.3-codex')).toMatchObject({
      maxContext: 400000,
      maxTokens: 128000,
      vision: true,
      reasoning: true,
      reasoningEffort: true,
      toolChoice: true,
      responseFormatList: ['text', 'json_schema']
    });
  });

  it('marks Spark X2 with its reasoning and tool capabilities', () => {
    expect(getModel('SparkDesk', 'spark-x')).toMatchObject({
      maxContext: 262144,
      maxTokens: 262144,
      reasoning: true,
      reasoningEffort: false,
      toolChoice: true
    });
  });

  it('marks multimodal embedding models with vision capability', () => {
    // Qwen
    expect(getModel('Qwen', 'qwen3-vl-embedding')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: true
    });
    expect(getModel('Qwen', 'qwen3.7-text-embedding')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: false
    });

    // Gemini
    expect(getModel('Gemini', 'gemini-embedding-2')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: true
    });
    expect(getModel('Gemini', 'gemini-embedding-001')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: false
    });

    // Jina
    expect(getModel('Jina', 'jina-embeddings-v5-omni-small')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: true
    });
    expect(getModel('Jina', 'jina-embeddings-v5-omni-nano')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: true
    });
    expect(getModel('Jina', 'jina-embeddings-v4')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: true
    });
    expect(getModel('Jina', 'jina-clip-v2')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: true
    });
    expect(getModel('Jina', 'jina-embeddings-v5-text-small')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: false
    });

    // OpenAI text embeddings
    expect(getModel('OpenAI', 'text-embedding-3-large')).toMatchObject({
      type: ModelTypeEnum.embedding,
      vision: false
    });
  });
});
