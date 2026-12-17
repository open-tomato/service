import { z } from 'zod';

/**
 * The answer of `GET /api/openapi.json`: the OpenAPI document itself, bare,
 * as Swagger UI and other readers fetch it. The contract checks the fields a
 * reader needs first and leaves the rest of the document open.
 */
export const OpenApiDocumentResponseSchema = z.looseObject({
  openapi: z.string().describe('The OpenAPI version the document declares.'),
  info: z.looseObject({
    title: z.string().describe('The API\'s title.'),
    version: z.string().describe('The API\'s version.'),
  }).describe('What the document describes.'),
  paths: z.record(z.string(), z.unknown()).describe('One path item per path the API serves.'),
}).describe('The OpenAPI 3.1 document of this API.');

/** A parsed `GET /api/openapi.json` answer. */
export type OpenApiDocumentResponse = z.output<typeof OpenApiDocumentResponseSchema>;

/** The answer of `GET /api/docs`: the Swagger UI page, as HTML. */
export const SwaggerUiPageResponseSchema = z.string()
  .describe('The Swagger UI page, which renders /api/openapi.json.');

/** The `swagger-ui-dist` files the page loads, and so the only names `GET /api/docs/{asset}` serves. */
export const SWAGGER_UI_ASSET_NAMES = ['swagger-ui.css', 'swagger-ui-bundle.js'] as const;

/** One of {@link SWAGGER_UI_ASSET_NAMES}. */
export type SwaggerUiAssetName = (typeof SWAGGER_UI_ASSET_NAMES)[number];

/** The path of `GET /api/docs/{asset}`: the name of one file the page loads. */
export const SwaggerUiAssetParamsSchema = z.object({
  asset: z.enum(SWAGGER_UI_ASSET_NAMES).describe('The file\'s name in swagger-ui-dist.'),
});

/** The answer of `GET /api/docs/{asset}`: the file's text, as `swagger-ui-dist` ships it. */
export const SwaggerUiAssetResponseSchema = z.string()
  .describe('The file\'s text: a stylesheet or a script.');
