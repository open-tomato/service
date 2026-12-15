import { answerError } from '../../../src/api/envelope.js';
import { DEFAULT_TITLE } from '../../../src/api/openapi.js';
import { swaggerUiPage } from '../../../src/api/swagger-ui.js';

/** The page is answered on each request, so the build never runs this route. */
export const dynamic = 'force-dynamic';

/** The content type of the page. */
const HTML_CONTENT_TYPE = 'text/html; charset=utf-8';

/**
 * `GET /api/docs`: the Swagger UI page, which loads `swagger-ui-dist`'s
 * stylesheet and bundle from `GET /api/docs/{asset}` and renders the
 * document at `GET /api/openapi.json`. The page is HTML, so it is answered
 * bare; a failure is answered by the envelope's error helper.
 *
 * It touches no dependency, so it does not start the runtime.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    return new Response(swaggerUiPage(DEFAULT_TITLE), { headers: { 'content-type': HTML_CONTENT_TYPE } });
  } catch (error) {
    return answerError(error, request);
  }
}
