import { ModelTypeEnum, type ProviderConfigType } from '../../type';

const models: ProviderConfigType = {
  provider: 'Vuto',
  list: [
    {
      type: ModelTypeEnum.llm,
      model: 'vuto-2',
      maxContext: 524288,
      maxTokens: 16384,
      quoteMaxToken: 480000,
      maxTemperature: 1.2,
      responseFormatList: ['text', 'json_object'],
      vision: true,
      reasoning: true,
      reasoningEffort: true,
      reasoningEffortList: ['none', 'low', 'medium', 'high'],
      toolChoice: true
    }
  ]
};

export default models;
