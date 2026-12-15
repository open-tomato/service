import type { BuildOpenApiOptions } from '../src/api/openapi.js';

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { API_VERSION, buildOpenApiDocument } from '../src/api/openapi.js';
import { createServiceLogger, workflowLogger } from '../src/service/logger.js';

/** Where the document is written: `.docs/openapi.json`, beside `scripts/`. */
export const OPENAPI_OUTPUT = join(import.meta.dirname, '..', '.docs', 'openapi.json');

/** Spaces of indentation in the written JSON. */
const JSON_INDENT = 2;

/**
 * Builds the OpenAPI document and writes it to `outputPath`, creating its
 * directory, as indented JSON ending in a newline.
 *
 * @param outputPath - The file to write; {@link OPENAPI_OUTPUT} when absent.
 * @param options - The document's options; the example's version when absent.
 * @returns The path written.
 */
export async function exportOpenApi(
  outputPath: string = OPENAPI_OUTPUT,
  options: BuildOpenApiOptions = { version: API_VERSION },
): Promise<string> {
  const document = buildOpenApiDocument(options);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(document, null, JSON_INDENT)}\n`);
  return outputPath;
}

if (import.meta.main) {
  const logger = workflowLogger(createServiceLogger(), 'docs', 'openapi');
  const written = await exportOpenApi();
  logger.info({ path: written }, 'openapi document written');
}
