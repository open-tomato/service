import type { Reply } from '../checks/reply.js';
import type { DeployInput, InputSource } from '../input.js';
import type { Finding, StepRecord } from '../records.js';
import type { Runner } from '../runner.js';

import { askRegistry, readRegistry, whyUnasked } from '../checks/registry.js';
import { gap, ok, unanswered, warning } from '../checks/reply.js';
import { hostDockerCommand } from '../host-commands.js';
import { appImage, BASE_VERSION, baseImage, validateInput } from '../input.js';

import { runAgain } from './fixes.js';
import { refusedInput } from './refused-input.js';

/** What the step has done so far. */
interface Progress {
  readonly findings: Finding[];
  readonly pushed: string[];
}

/** Why a push failed, and what the operator does about it. */
interface Failure {
  readonly reason: string;
  readonly fix: string;
}

/** The status as a number of its own: a digest, a port or a tag can hold these digits too. */
const TOO_LARGE = /(?<![\w:./@%-])413(?![\w:./-])|(?:request entity|payload|content) too large/i;
/** A layer's upload that was cut off. The `Post` that only opens an upload sends no layer. */
const UPLOAD_CUT = /\b(?:Put|Patch) "?https?:\S*\/blobs\/uploads\/.*(?:\bEOF\b|connection reset|broken pipe)/;
const DENIED = /\bunauthorized: |(?<!permission )\bdenied(?:: |, |$)|no basic auth credentials|: 401 Unauthorized|: 403 Forbidden/m;
/** All that Docker's client says when the connection to the host's Docker ends. */
const ANSWER_CUT = /^unexpected EOF$/m;

function record(status: StepRecord['status'], summary: string, { findings, pushed }: Progress): StepRecord {
  return { step: 'publish', status, summary, findings, images: pushed };
}

/** Reads why a push failed. Quotes no output: an upload's URL can hold a token. */
function readFailure(reply: Reply, image: string, { registry, sshHost }: DeployInput): Failure {
  const { stderr } = reply.result;
  const onHost = sshHost === undefined;
  const logsIn = `that "ssh ${sshHost}" logs in without a prompt`;
  const dockerAnswers = 'that "docker version" answers on this machine';
  // There is no publish to run on the host itself, only a whole deploy.
  const again = onHost
    ? 'start the deploy again'
    : 'publish again';
  const raiseLimit = `raise the upload size limit of the proxy in front of ${registry} above the size of the largest layer, which can be several hundred megabytes (in nginx: client_max_body_size)`;

  const reason = unanswered(reply);
  if (reason) {
    return {
      reason,
      fix: onHost
        ? `make sure ${dockerAnswers}, and ${again}`
        : `make sure ${dockerAnswers} and ${logsIn}, and ${again}`,
    };
  }
  if (TOO_LARGE.test(stderr)) return { reason: 'a layer is too large for the registry or the proxy in front of it', fix: `${raiseLimit}, and ${again}` };
  if (UPLOAD_CUT.test(stderr)) {
    return {
      reason: 'the upload of a layer was cut off, as a proxy with a size limit does',
      fix: `${raiseLimit}, and ${again}; if the limit is high enough, look at that proxy's time limits and at the network between the host and the registry`,
    };
  }
  if (DENIED.test(stderr)) {
    return {
      reason: 'the registry refused the login',
      fix: `run "docker login ${registry}" on this machine, with an account that can push ${image}, and ${again}`,
    };
  }
  if (ANSWER_CUT.test(stderr)) {
    return {
      reason: 'the connection was lost before the push ended',
      fix: onHost
        ? `make sure ${dockerAnswers} and that Docker was not restarted during the push, and ${again}; if it was not, ${raiseLimit}`
        : `make sure ${logsIn} and stays connected, and ${again}; if it does, ${raiseLimit}`,
    };
  }
  return {
    reason: 'the push failed',
    fix: `repair what the push printed, and make sure that the host holds the image, which the build steps put there${onHost
      ? ` and that the host reaches ${registry}`
      : `, that the host reaches ${registry} and ${logsIn}`}`,
  };
}

/** Pushes one image from the host and notes how it went. Gives the failed step's record, or `undefined` when it was pushed. */
async function push(run: Runner, input: DeployInput, name: string, image: string, progress: Progress): Promise<StepRecord | undefined> {
  const command = hostDockerCommand(input.sshHost, ['push', image]);
  const result = await run(command, { stream: true });
  if (result.exitCode === 0) {
    progress.findings.push(ok(name, `${image} was pushed`));
    progress.pushed.push(image);
    return undefined;
  }

  const { reason, fix } = readFailure({ command, result }, image, input);
  const summary = `${image} could not be pushed: ${reason}`;
  progress.findings.push(gap(name, summary, fix));
  return record('failed', summary, progress);
}

/** Notes whether the registry holds the base, and tells whether it surely does. */
async function holdsBase(run: Runner, image: string, { findings }: Progress): Promise<boolean> {
  const name = 'base-in-registry';
  const answer = readRegistry(await askRegistry(run, image));
  const unasked = whyUnasked(answer);
  if (unasked !== undefined) {
    findings.push(warning(
      name,
      `whether the registry holds the base image could not be checked, so it is pushed: ${unasked}`,
      `run "docker manifest inspect ${image}" on this machine and repair what it reports`,
    ));
    return false;
  }

  const held = answer.state === 'held';
  findings.push(ok(name, held
    ? 'the registry already holds the base image, so it is not pushed'
    : 'the registry does not hold the base image yet'));
  return held;
}

async function pushImages(run: Runner, input: DeployInput, progress: Progress): Promise<StepRecord> {
  const base = baseImage(input);
  const app = `${input.appId} ${input.tag}`;

  // The host may have no copy of a base that was not built, so a push of it would fail.
  const held = await holdsBase(run, base, progress);
  const failed = (held
    ? undefined
    : await push(run, input, 'base-push', base, progress))
    ?? await push(run, input, 'app-push', appImage(input), progress);
  if (failed) return failed;

  return record('done', held
    ? `pushed ${app}; the registry already holds service-base ${BASE_VERSION}`
    : `pushed service-base ${BASE_VERSION} and ${app}`, progress);
}

/**
 * Pushes the base image and then the app's from the host to the registry. The
 * base is left out when the registry already holds it.
 *
 * @param run - Runs the commands. The output of a push is streamed.
 * @param source - The tag, the app's parsed `package.json` and the operator's
 * environment.
 * @returns The step's record, whose `images` are the ones pushed: `done`, or
 * `failed` when an input value cannot be used, and then no command has run, or
 * at the first push that failed, which the summary names. It never rejects.
 */
export async function publish(run: Runner, source: InputSource): Promise<StepRecord> {
  const checked = validateInput(source);
  if (!checked.ok) return refusedInput('publish', checked.problems, 'nothing was pushed');

  const { input } = checked;
  const progress: Progress = { findings: [], pushed: [] };
  try {
    return await pushImages(run, input, progress);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    const reason = 'the step ended in an unexpected error';
    progress.findings.push(gap(
      'publish',
      reason,
      runAgain(input.sshHost),
    ));
    return record('failed', `${input.appId} could not be published at ${input.tag}: ${reason}`, progress);
  }
}
