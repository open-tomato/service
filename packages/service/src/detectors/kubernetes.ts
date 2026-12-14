/** The Kubernetes detector: the pod name as the instance id, inside a cluster only. */
import type { IdentityDetector } from '../identity.js';

/**
 * Answers `HOSTNAME` as `instanceId`, only when `KUBERNETES_SERVICE_HOST` is set, so a laptop or a
 * plain container whose `HOSTNAME` is not a pod name answers nothing.
 *
 * @param env - The environment reader `resolveIdentity` was given.
 * @returns `{ instanceId }` inside a cluster, else `undefined`.
 *
 * @example
 * ```ts
 * import { kubernetes } from '@open-tomato/service/detectors';
 *
 * const config = { identity: { detectors: [kubernetes] } };
 * ```
 */
export const kubernetes: IdentityDetector = (env) => {
  const serviceHost = env('KUBERNETES_SERVICE_HOST');
  if (serviceHost === undefined || serviceHost.trim() === '') return undefined;
  const hostname = env('HOSTNAME');
  return hostname === undefined
    ? undefined
    : { instanceId: hostname };
};
