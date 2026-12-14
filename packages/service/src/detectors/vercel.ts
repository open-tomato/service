/** The Vercel detector: identity fields from the variables Vercel sets on every deployment. */
import type { IdentityDetector, IdentityFields } from '../identity.js';

/**
 * Reads Vercel's system variables: `VERCEL_GIT_COMMIT_SHA` as `revision`, `VERCEL_DEPLOYMENT_ID`
 * as `deployId` and `VERCEL_ENV` as `environment`. It answers `undefined` when none is set.
 *
 * @param env - The environment reader `resolveIdentity` was given.
 * @returns The fields it found, or `undefined`.
 *
 * @example
 * ```ts
 * import { vercel } from '@open-tomato/service/detectors';
 *
 * const config = { identity: { detectors: [vercel] } };
 * ```
 */
export const vercel: IdentityDetector = (env) => {
  const fields: { -readonly [K in keyof IdentityFields]?: string } = {};
  const revision = env('VERCEL_GIT_COMMIT_SHA');
  const deployId = env('VERCEL_DEPLOYMENT_ID');
  const environment = env('VERCEL_ENV');
  if (revision !== undefined) fields.revision = revision;
  if (deployId !== undefined) fields.deployId = deployId;
  if (environment !== undefined) fields.environment = environment;
  return Object.keys(fields).length === 0
    ? undefined
    : fields;
};
