import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { SWAGGER_UI_ASSET_NAMES } from './contracts/docs.js';
import {
  OPENAPI_DOCUMENT_PATH,
  readSwaggerUiAsset,
  SWAGGER_UI_ASSET_PATH,
  SWAGGER_UI_CONTENT_TYPES,
  swaggerUiDir,
  swaggerUiPage,
} from './swagger-ui.js';

/** The example's directory, from this file, so any runner's working directory reads the same package. */
const EXAMPLE_DIR = fileURLToPath(new URL('../..', import.meta.url));

/** The installed `swagger-ui-dist`. */
const INSTALLED = swaggerUiDir(EXAMPLE_DIR);

/** Temporary directories a test made, removed after it. */
const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('swaggerUiPage', () => {
  it('loads each listed file from the asset path, and renders the document path', () => {
    const page = swaggerUiPage('next-hello');

    expect(page).toMatch(/^<!doctype html>/);
    expect(page).toContain('<title>next-hello</title>');
    for (const name of SWAGGER_UI_ASSET_NAMES) {
      expect(page).toContain(`"${SWAGGER_UI_ASSET_PATH}/${name}"`);
    }
    expect(page).toContain(`url: '${OPENAPI_DOCUMENT_PATH}'`);
    expect(page).toContain('SwaggerUIBundle(');
  });

  it('loads nothing from another host', () => {
    expect(swaggerUiPage('next-hello')).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
  });
});

describe('the Swagger UI files', () => {
  it('gives every listed file a content type', () => {
    expect(Object.keys(SWAGGER_UI_CONTENT_TYPES).sort()).toEqual([...SWAGGER_UI_ASSET_NAMES].sort());
  });

  it('reads swagger-ui-dist under the working directory\'s node_modules', () => {
    expect(swaggerUiDir('/srv/app')).toBe(join('/srv/app', 'node_modules', 'swagger-ui-dist'));
  });

  it.each(SWAGGER_UI_ASSET_NAMES.map((name) => [name]))('reads %s from the installed package', async (name) => {
    const text = await readSwaggerUiAsset(name, INSTALLED);

    expect(text.length).toBeGreaterThan(0);
  });

  it('defines SwaggerUIBundle in the bundle the page calls', async () => {
    expect(await readSwaggerUiAsset('swagger-ui-bundle.js', INSTALLED)).toContain('SwaggerUIBundle');
  });

  it('rejects when the package is not installed', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'swagger-ui-test-'));
    made.push(empty);

    await expect(readSwaggerUiAsset('swagger-ui.css', swaggerUiDir(empty))).rejects.toThrow(/ENOENT/);
  });
});
