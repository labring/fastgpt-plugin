import { ErrorResponseDTOSchema } from '@interface-adapter/contracts/dto/common.dto';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import z from 'zod';

import { isGatewayError } from '@infrastructure/connection-gateway/gateway-error';

export function isForwardedRequest(header: string | undefined): boolean {
  return header === '1' || header?.toLowerCase() === 'true';
}

export function jsonRequest(schema: z.ZodType) {
  return {
    body: {
      content: {
        'application/json': {
          schema
        }
      }
    }
  };
}

export function jsonResponse(schema: z.ZodType) {
  return {
    description: 'JSON response',
    content: {
      'application/json': {
        schema: z.object({ data: schema })
      }
    }
  };
}

export function errorResponse() {
  return {
    description: 'Error response',
    content: {
      'application/json': {
        schema: z.object({ error: ErrorResponseDTOSchema })
      }
    }
  };
}

export function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function statusFromError(error: unknown): ContentfulStatusCode {
  if (isGatewayError(error)) {
    return error.httpStatus as ContentfulStatusCode;
  }

  return 500;
}

export function requiredParam(value: string | undefined): string {
  if (!value) {
    throw new Error('Missing required route param');
  }

  return value;
}
