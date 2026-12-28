import type { RegistryAnswer } from '../checks/registry.js';
import type { InputSource, TaglessInput } from '../input.js';
import type { Finding, StepRecord } from '../records.js';
import type { Runner } from '../runner.js';

import { askRegistry, readRegistry } from '../checks/registry.js';
import { gap, ok, unanswered, warning } from '../checks/reply.js';
import { dockerCommand } from '../commands.js';
import { BASE_VERSION, baseImage, validateInputWithoutTag } from '../input.js';

import { refusedInput } from './refused-input.js';

/** What the step reads: the app's parsed `package.json` and the operator's environment, but no tag. */
export type BuildBaseSource = Omit<InputSource, 'tag'>;

const BASE_REPO = 'https://github.com/open-tomato/service.git';
const BASE_FOLDER = 'images/service-base';
const RELEASE_TAG = `@open-tomato/service-base@${BASE_VERSION}`;

function record(status: StepRecord['status'], summary: string, findings: readonly Finding[], images: readonly string[] = []): StepRecord {
  return { step: 'build-base', status, summary, findings, images };
}

/** Why the registry left open whether it holds the base, or `undefined` when it gave an answer. */
function whyUnasked(answer: RegistryAnswer): string | undefined {
  switch (answer.state) {
    case 'cut-short': return answer.reason;
    case 'refused': return 'it refused this machine';
    case 'not-https': return 'it does not speak https';
    case 'unusable': return 'it gave no usable answer';
    default: return undefined;
  }
}

async function buildUnlessHeld(run: Runner, input: TaglessInput): Promise<StepRecord> {
  const image = baseImage(input);
  const answer = readRegistry(await askRegistry(run, image));
  const inRegistry = 'base-in-registry';
  if (answer.state === 'held') {
    return record(
      'skipped',
      `the registry already holds service-base ${BASE_VERSION}, so it was not built`,
      [ok(inRegistry, 'the registry holds the base image')],
      [image],
    );
  }

  const unasked = whyUnasked(answer);
  const because = unasked === undefined
    ? 'the registry does not hold it yet'
    : `the registry could not be asked for it: ${unasked}`;
  const lookup = unasked === undefined
    ? ok(inRegistry, 'the registry does not hold the base image yet')
    : warning(
      inRegistry,
      `whether the registry holds the base image could not be checked: ${unasked}`,
      `run "docker manifest inspect ${image}" on this machine and repair what it reports, unless you deploy without a registry`,
    );

  // No token goes in: the repo is public.
  const build = dockerCommand([
    'buildx',
    'build',
    '--builder',
    'default',
    '--tag',
    image,
    `${BASE_REPO}#${RELEASE_TAG}:${BASE_FOLDER}`,
  ], { sshHost: input.sshHost });
  const result = await run(build, { stream: true });
  if (result.exitCode === 0) {
    return record('done', `built service-base ${BASE_VERSION} on the host, since ${because}`, [lookup], [image]);
  }

  const reason = unanswered({ command: build, result }) ?? 'the build failed';
  return record(
    'failed',
    `service-base could not be built from its release tag ${RELEASE_TAG}: ${reason}`,
    [
      lookup,
      gap(
        'base-build',
        `the base image was to be built, since ${because}, but ${reason}`,
        `read the build's output, and make sure that "git ls-remote ${BASE_REPO} refs/tags/${RELEASE_TAG}" lists the tag, that "docker buildx version" answers on this machine and that "ssh ${input.sshHost}" logs in without a prompt`,
      ),
    ],
  );
}

/**
 * Builds the base image on the host, from this package's own release of it,
 * unless the registry already holds that version.
 *
 * @param run - Runs the commands. The build's output is streamed.
 * @param source - The app's parsed `package.json` and the operator's
 * environment. A tag in it is not read, since the base does not depend on one.
 * @returns The step's record: `skipped` when the registry holds the version,
 * `done` when it was built, which also happens when the registry cannot be
 * asked, and `failed` when an input value cannot be used, and then no command
 * has run, or when the build failed. It never rejects.
 */
export async function buildBase(run: Runner, source: BuildBaseSource): Promise<StepRecord> {
  const checked = validateInputWithoutTag(source);
  if (!checked.ok) return refusedInput('build-base', checked.problems, 'the base was not built');

  try {
    return await buildUnlessHeld(run, checked.input);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    const reason = 'the step ended in an unexpected error';
    return record('failed', `service-base could not be built from its release tag ${RELEASE_TAG}: ${reason}`, [gap(
      'base-build',
      reason,
      'run the step again, and report it at https://github.com/open-tomato/service/issues when it stays',
    )]);
  }
}
