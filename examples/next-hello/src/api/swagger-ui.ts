import type { SwaggerUiAssetName } from './contracts/docs.js';

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The path the page fetches the API document from. */
export const OPENAPI_DOCUMENT_PATH = '/api/openapi.json';

/** The path the page loads its files from, one `/<name>` below it. */
export const SWAGGER_UI_ASSET_PATH = '/api/docs';

/** The content type each file the page loads is answered with. */
export const SWAGGER_UI_CONTENT_TYPES: Readonly<Record<SwaggerUiAssetName, string>> = {
  'swagger-ui.css': 'text/css; charset=utf-8',
  'swagger-ui-bundle.js': 'text/javascript; charset=utf-8',
};

/**
 * The directory `swagger-ui-dist` is installed in, read from the working
 * directory: `next start`, `next dev` and the tests all run in the example's
 * directory, whose `node_modules` holds the package.
 */
export function swaggerUiDir(cwd: string = process.cwd()): string {
  return join(cwd, 'node_modules', 'swagger-ui-dist');
}

/**
 * Reads one of the files the page loads from `swagger-ui-dist`.
 *
 * @param name - The file's name, one of `SWAGGER_UI_ASSET_NAMES`, which the
 *   route parses the request's name against, so no path a caller sends is read.
 * @param dir - The package's directory; {@link swaggerUiDir} when absent.
 * @returns The file's text.
 * @throws The file system's error when the package is not installed.
 */
export function readSwaggerUiAsset(name: SwaggerUiAssetName, dir: string = swaggerUiDir()): Promise<string> {
  return readFile(join(dir, name), 'utf8');
}

/**
 * The Swagger UI page: `swagger-ui-dist`'s stylesheet and bundle, loaded
 * from {@link SWAGGER_UI_ASSET_PATH}, rendering the document at
 * {@link OPENAPI_DOCUMENT_PATH}. Every value in it is a constant, so no
 * request input reaches the HTML.
 *
 * @param title - The page's title.
 */
export function swaggerUiPage(title: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    `<link rel="stylesheet" href="${SWAGGER_UI_ASSET_PATH}/swagger-ui.css">`,
    '</head>',
    '<body>',
    '<div id="swagger-ui"></div>',
    `<script src="${SWAGGER_UI_ASSET_PATH}/swagger-ui-bundle.js"></script>`,
    '<script>',
    `window.ui = SwaggerUIBundle({ url: '${OPENAPI_DOCUMENT_PATH}', dom_id: '#swagger-ui', deepLinking: true });`,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
