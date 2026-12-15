import { NotFoundError } from '@open-tomato/service';

import { SwaggerUiAssetParamsSchema } from '../../../../src/api/contracts/docs.js';
import { answerError } from '../../../../src/api/envelope.js';
import { readSwaggerUiAsset, SWAGGER_UI_CONTENT_TYPES } from '../../../../src/api/swagger-ui.js';

/** The file is read on each request, so the build never runs this route. */
export const dynamic = 'force-dynamic';

/** How long a browser may keep a file: a day, as the files change only with the package's version. */
export const CACHE_CONTROL = 'public, max-age=86400';

/** The route's dynamic segments, as Next.js hands them over. */
export interface AssetRouteContext {
  readonly params: Promise<{ readonly asset: string }>;
}

/**
 * `GET /api/docs/{asset}`: one of the files the Swagger UI page loads, read
 * from the installed `swagger-ui-dist`. The name is parsed with the
 * operation's contract, `SwaggerUiAssetParamsSchema`, whose list is the only
 * set of names read, so no path a caller sends reaches the file system; any
 * other name is answered as a 404 in the failure envelope, its message not
 * echoing the name.
 *
 * It touches no dependency, so it does not start the runtime.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @param context - The route's dynamic segments.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request, context: AssetRouteContext): Promise<Response> {
  try {
    const parsed = SwaggerUiAssetParamsSchema.safeParse(await context.params);
    if (!parsed.success) {
      throw new NotFoundError('No such Swagger UI file');
    }
    const { asset } = parsed.data;
    return new Response(await readSwaggerUiAsset(asset), {
      headers: {
        'content-type': SWAGGER_UI_CONTENT_TYPES[asset],
        'cache-control': CACHE_CONTROL,
        'x-content-type-options': 'nosniff',
      },
    });
  } catch (error) {
    return answerError(error, request);
  }
}
