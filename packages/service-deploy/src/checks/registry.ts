import type { Runner } from '../runner.js';
import type { Reply } from './reply.js';

import { dockerCommand, QUICK_TIMEOUT_MS } from '../commands.js';

import { ask, cutShort } from './reply.js';

/**
 * What a registry says about an image. Every state but `held` and `unknown`
 * leaves open whether it holds the image.
 */
export type RegistryAnswer =
  | { readonly state: 'held' | 'unknown' | 'refused' | 'not-https' | 'unusable' }
  | { readonly state: 'cut-short'; readonly reason: string };

const NO_SUCH_MANIFEST = /^no such manifest: /m;
const REFUSED = /\b(?:unauthorized|denied): |no basic auth credentials/;
const NOT_HTTPS = /server gave HTTP response to HTTPS client/;

/**
 * Asks an image's registry for its manifest, from this machine and with this
 * machine's login. Downloads no layer.
 *
 * @param run - Runs the command.
 * @param image - The image's full name.
 * @returns The reply, for {@link readRegistry}.
 */
export function askRegistry(run: Runner, image: string): Promise<Reply> {
  // Without --debug, Docker reports some refusals as an unknown manifest.
  return ask(run, dockerCommand(['--debug', 'manifest', 'inspect', image], { timeoutMs: QUICK_TIMEOUT_MS }));
}

/** Reads the reply of {@link askRegistry}. Quotes no output. */
export function readRegistry(reply: Reply): RegistryAnswer {
  const { exitCode, stderr } = reply.result;
  if (exitCode === 0) return { state: 'held' };

  const reason = cutShort(reply, 'the registry');
  if (reason) return { state: 'cut-short', reason };
  // Docker also reports these two as an unknown manifest, so they are looked for first.
  if (REFUSED.test(stderr)) return { state: 'refused' };
  if (NOT_HTTPS.test(stderr)) return { state: 'not-https' };
  return NO_SUCH_MANIFEST.test(stderr)
    ? { state: 'unknown' }
    : { state: 'unusable' };
}

/** Why the registry left open whether it holds the image, or `undefined` when it gave an answer. */
export function whyUnasked(answer: RegistryAnswer): string | undefined {
  switch (answer.state) {
    case 'cut-short': return answer.reason;
    case 'refused': return 'it refused this machine';
    case 'not-https': return 'it does not speak https';
    case 'unusable': return 'it gave no usable answer';
    default: return undefined;
  }
}
