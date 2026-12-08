import { ModelTypeEnum, type ProviderConfigType } from '../../type';

const models: ProviderConfigType = {
  provider: 'AceDataCloud',
  list: [
    {
      type: ModelTypeEnum.llm,
      model: 'mimo-v2.6-flash',
      maxContext: 1048576,
      maxTokens: 131072,
      quoteMaxToken: 917504,
      responseFormatList: ['text'],
      vision: false,
      reasoning: true,
      reasoningEffort: false,
      toolChoice: true
    },
    {
      type: ModelTypeEnum.llm,
      model: 'mimo-v2.6-pro',
      maxContext: 1048576,
      maxTokens: 131072,
      quoteMaxToken: 917504,
      responseFormatList: ['text'],
      vision: false,
      reasoning: true,
      reasoningEffort: false,
      toolChoice: true
    },
    {
      type: ModelTypeEnum.llm,
      model: 'gpt-4.1-mini',
      maxContext: 1047576,
      maxTokens: 32768,
      quoteMaxToken: 1014808,
      responseFormatList: ['text'],
      vision: true,
      reasoning: false,
      reasoningEffort: false,
      toolChoice: true
    }
  ]
};

export default models;
