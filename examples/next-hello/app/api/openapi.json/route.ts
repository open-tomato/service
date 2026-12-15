import { answerError } from '../../../src/api/envelope.js';
import { API_VERSION, buildOpenApiDocument } from '../../../src/api/openapi.js';

/** The document is built on each request, so the build never runs this route. */
export const dynamic = 'force-dynamic';

/**
 * `GET /api/openapi.json`: the API's OpenAPI 3.1 document, built from the
 * static operations list at the example's own version. It answers the
 * document bare, not in the success envelope, since Swagger UI and every
 * other OpenAPI reader expect the document itself; a failure, such as two
 * operations at one method and path, is answered by the envelope's error
 * helper.
 *
 * It touches no dependency, so it does not start the runtime: the document
 * is served while Postgres is down.
 *
 * @param request - The request, read by the error helper for its method, path and trace id.
 * @throws The error itself when the service's `errors.throwOnError` escalates it.
 */
export async function GET(request: Request): Promise<Response> {
  try {
    return Response.json(buildOpenApiDocument({ version: API_VERSION }));
  } catch (error) {
    return answerError(error, request);
  }
}
