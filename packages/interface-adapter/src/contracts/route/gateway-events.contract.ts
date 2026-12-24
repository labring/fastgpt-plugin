import { GatewayUplinkEventSchema } from '@fastgpt-plugin/connection-gateway-protocol';
import z from 'zod';

import { type ContractMetaType, defineContract, jsonResponse } from '../contract.type';
import { ErrorResponseDTOSchema } from '../dto/common.dto';

import { authToken } from './auth';

const tags = ['connection-gateway'] satisfies ContractMetaType['tags'];

export const GatewayEventsAcceptedResponseDTOSchema = z.object({
  accepted: z.boolean()
});

export const GatewayEventsContract = {
  ReceiveUplinkEvent: defineContract({
    meta: {
      method: 'post',
      path: '/internal/connection-gateway/events',
      operationId: 'connectionGateway.receiveUplinkEvent',
      description: 'Receive uplink lifecycle and frame events from Connection Gateway',
      summary: 'Receive uplink events from Connection Gateway',
      tags,
      security: authToken
    },
    request: GatewayUplinkEventSchema,
    response: {
      200: jsonResponse({ data: GatewayEventsAcceptedResponseDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema }),
      401: jsonResponse({ error: ErrorResponseDTOSchema }),
      403: jsonResponse({ error: ErrorResponseDTOSchema }),
      404: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  })
} as const;
