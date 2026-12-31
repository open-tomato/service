/** The message of every body that could not be parsed, in place of the parser's own. */
const PARSE_FAILED_MESSAGE = 'The request body could not be parsed';

/** body-parser's `type` for a body its parser refused. */
const PARSE_FAILED_TYPE = 'entity.parse.failed';

/** What a copy leaves out: the raw body, and the errors behind the error, whose text can quote it. */
const LEFT_OUT: ReadonlySet<PropertyKey> = new Set(['body', 'cause', 'errors']);

/** An error as body-parser raises it once it has read the body: the raw body is on it. */
interface BodyParserError extends Error {
  readonly body: unknown;
  readonly type: string;
  readonly status: number;
  readonly statusCode: number;
  readonly expose: boolean;
}

/**
 * Whether an error has the fields body-parser sets after reading a body:
 * `body`, `type`, `status`, `statusCode` and `expose`. Told by its fields and
 * not by `instanceof`, so an error of another realm, such as a test runner's,
 * counts too.
 */
function isBodyParserError(error: unknown): error is BodyParserError {
  if (typeof error !== 'object' || error === null || !Object.hasOwn(error, 'body')) return false;
  const { message, type, status, statusCode, expose } = error as Partial<BodyParserError>;
  return typeof message === 'string'
    && typeof type === 'string'
    && typeof status === 'number'
    && typeof statusCode === 'number'
    && typeof expose === 'boolean';
}

/** A new `SyntaxError` for a body that did not parse, with body-parser's fields and none of its text. */
function parseFailure({ type, status, statusCode, expose }: BodyParserError): SyntaxError {
  return Object.assign(new SyntaxError(PARSE_FAILED_MESSAGE), { type, status, statusCode, expose });
}

/** A copy of an error, of the same class and with every own property but those {@link LEFT_OUT}. */
function copyWithoutBody(error: BodyParserError): Error {
  const kept = Object.fromEntries(
    Reflect.ownKeys(error)
      .filter(key => !LEFT_OUT.has(key))
      .map(key => [key, Object.getOwnPropertyDescriptor(error, key)]),
  ) as PropertyDescriptorMap;
  // `stack` is written as a value: an engine may keep it as an accessor that reads only the original.
  const stack = { value: error.stack, writable: true, configurable: true, enumerable: false };
  return Object.create(Object.getPrototypeOf(error) as object, { ...kept, stack }) as Error;
}

/**
 * The error to report in place of one a body parser raised, so that what the
 * caller sent stays out of the log, `errors.onError` and the response.
 *
 * - A body that did not parse becomes a new `SyntaxError` with a fixed message
 *   and the parser's `type`, `status`, `statusCode` and `expose`. The parser's
 *   own message and stack are dropped too, since they can quote the body. So is
 *   the text of a `SyntaxError` a parser's `verify` function let through.
 * - Any other error carrying the raw body, such as a form with too many
 *   parameters, becomes a copy of the same class without `body`,
 *   `cause` and `errors`.
 * - Anything else comes back as the same object.
 *
 * The error given is never written to.
 *
 * @param error - Anything thrown.
 * @returns The error to report.
 */
export function withoutRequestBody(error: unknown): unknown {
  if (!isBodyParserError(error)) return error;
  return error.type === PARSE_FAILED_TYPE || error instanceof SyntaxError
    ? parseFailure(error)
    : copyWithoutBody(error);
}
