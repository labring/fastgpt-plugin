import { defineContract, jsonResponse } from '../contract.type';
import { ErrorResponseDTOSchema } from '../dto/common.dto';
import {
  ExternalDatasetDetailDTOSchema,
  ExternalDatasetDownloadDocumentInputDTOSchema,
  ExternalDatasetDownloadDocumentResultDTOSchema,
  ExternalDatasetGetChunkInputDTOSchema,
  ExternalDatasetGetChunkResultDTOSchema,
  ExternalDatasetGetDocumentInputDTOSchema,
  ExternalDatasetGetDocumentResultDTOSchema,
  ExternalDatasetGetParamsDTOSchema,
  ExternalDatasetListDatasetsInputDTOSchema,
  ExternalDatasetListDatasetsResultDTOSchema,
  ExternalDatasetSearchInputDTOSchema,
  ExternalDatasetSearchResultDTOSchema,
  ExternalDatasetValidateInputDTOSchema,
  ExternalDatasetValidateResultDTOSchema
} from '../dto/external-dataset.dto';

import { authToken } from './auth';

export const ExternalDatasetContract = {
  Get: defineContract({
    meta: {
      method: 'get',
      path: '/external-dataset',
      operationId: 'externalDataset.get',
      description: 'Get an externalDataset plugin by pluginId, version and source',
      summary: 'Get externalDataset plugin detail',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetGetParamsDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetDetailDTOSchema }),
      404: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  Search: defineContract({
    meta: {
      method: 'post',
      path: '/external-dataset/search',
      operationId: 'externalDataset.search',
      description: 'Search chunks via an externalDataset plugin',
      summary: 'Search externalDataset plugin',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetSearchInputDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetSearchResultDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  Validate: defineContract({
    meta: {
      method: 'post',
      path: '/external-dataset/validate',
      operationId: 'externalDataset.validate',
      description: 'Validate credentials and connectivity for an externalDataset plugin',
      summary: 'Validate externalDataset plugin credentials',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetValidateInputDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetValidateResultDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  ListDatasets: defineContract({
    meta: {
      method: 'post',
      path: '/external-dataset/list-datasets',
      operationId: 'externalDataset.listDatasets',
      description: 'List remote datasets via an externalDataset plugin',
      summary: 'List remote datasets for externalDataset plugin',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetListDatasetsInputDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetListDatasetsResultDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  GetDocument: defineContract({
    meta: {
      method: 'post',
      path: '/external-dataset/get-document',
      operationId: 'externalDataset.getDocument',
      description: 'Fetch original document chunks, text, or preview URL via an externalDataset plugin',
      summary: 'Get original document from externalDataset plugin',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetGetDocumentInputDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetGetDocumentResultDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  GetChunk: defineContract({
    meta: {
      method: 'post',
      path: '/external-dataset/get-chunk',
      operationId: 'externalDataset.getChunk',
      description: 'Fetch a single chunk by ID via an externalDataset plugin',
      summary: 'Get single chunk from externalDataset plugin',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetGetChunkInputDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetGetChunkResultDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  }),
  DownloadDocument: defineContract({
    meta: {
      method: 'post',
      path: '/external-dataset/download-document',
      operationId: 'externalDataset.downloadDocument',
      description: 'Download original document binary via an externalDataset plugin',
      summary: 'Download original document from externalDataset plugin',
      tags: ['externalDataset'],
      security: authToken
    },
    request: ExternalDatasetDownloadDocumentInputDTOSchema,
    response: {
      200: jsonResponse({ data: ExternalDatasetDownloadDocumentResultDTOSchema }),
      400: jsonResponse({ error: ErrorResponseDTOSchema })
    }
  })
} as const;
