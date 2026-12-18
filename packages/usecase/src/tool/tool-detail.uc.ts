/**
 * Usecase Description
 * Description：Tool Detail
 * Version：v1.0.0
 * Author：FinleyGe
 */

import type {
  ToolDetailInputType,
  ToolDetailType,
  ToolManagerPort
} from '@domain/ports/plugin/tool.port';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ToolDetailUCDeps = {
  toolManager: ToolManagerPort;
  logger: UsecaseLogger;
};

type Input = ToolDetailInputType;
type Output = Promise<Result<ToolDetailType>>;

export const makeToolDetailUC =
  ({ logger, toolManager }: ToolDetailUCDeps) =>
  async (input: Input): Output => {
    logger.debug('Tool Detail', { input });
    const [result, error] = await toolManager.detail(input);
    if (error) {
      logUsecaseError(logger, 'Tool Detail Error', error, { input });
      return failureResult(error);
    }
    return successResult(result);
  };
