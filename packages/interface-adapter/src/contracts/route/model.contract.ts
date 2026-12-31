import { z } from 'zod';

import { type ContractMetaType, defineContract, jsonResponse } from '../contract.type';
import { ErrorResponseDTOSchema } from '../dto/common.dto';
import {
  ModelListDTOSchema,
  ModelPresetInstallResponseDTOSchema,
  ModelPresetMetaDTOSchema,
  ModelProviderListDTOSchema
} from '../dto/model.dto';

import { authToken } from './auth';

const installPresetsMeta = {
  method: 'post',
  path: '/models/presets/install',
  operationId: 'model.installPresets',
  description: 'Install one or more model preset .pkg files or a .zip archive containing .pkg files',
  summary: 'Install model preset packages',
  tags: ['model'],
  security: authToken
} satisfies ContractMetaType;

const installPresetsResponse = {
  200: jsonResponse({ data: ModelPresetInstallResponseDTOSchema }),
  400: jsonResponse({ error: ErrorResponseDTOSchema }),
  500: jsonResponse({ error: ErrorResponseDTOSchema })
};

export const ModelContract = {
  List: defineContract({
    meta: {
      method: 'get',
      path: '/models',
      operationId: 'model.list',
      description: 'Get a list of all available AI models',
      summary: 'List models',
      tags: ['model'],
      security: authToken
    },
    response: {
      200: jsonResponse({ data: ModelListDTOSchema }),
      500: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  GetProviders: defineContract({
    meta: {
      method: 'get',
      path: '/models/get-providers',
      operationId: 'model.getProviders',
      description: 'Get all available model providers with their avatars',
      summary: 'Get model providers',
      tags: ['model'],
      security: authToken
    },
    response: {
      200: jsonResponse({ data: ModelProviderListDTOSchema }),
      500: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  GetPresetMeta: defineContract({
    meta: {
      method: 'get',
      path: '/models/presets/meta',
      operationId: 'model.getPresetMeta',
      description: 'Get installed model preset metadata and per-provider ETags',
      summary: 'Get model preset metadata',
      tags: ['model'],
      security: authToken
    },
    response: {
      200: jsonResponse({ data: ModelPresetMetaDTOSchema }),
      500: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  InstallPresets: defineContract({
    meta: installPresetsMeta,
    response: installPresetsResponse,
    openapi: {
      ...installPresetsMeta,
      request: {
        body: {
          content: {
            'multipart/form-data': {
              schema: z.object({
                files: z.any(),
                source: z.string().optional()
              })
            }
          }
        }
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: installPresetsResponse[200]
            }
          }
        },
        400: {
          description: 'HTTP 400 response',
          content: {
            'application/json': {
              schema: installPresetsResponse[400]
            }
          }
        },
        500: {
          description: 'HTTP 500 response',
          content: {
            'application/json': {
              schema: installPresetsResponse[500]
            }
          }
        }
      }
    }
  })
} as const;
