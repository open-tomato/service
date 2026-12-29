import type { DeployInput, InputSource } from '../input.js';
import type { Finding, StepRecord } from '../records.js';
import type { CommandResult, Runner } from '../runner.js';

import { gap, ok, unanswered } from '../checks/reply.js';
import { dockerCommand } from '../commands.js';
import { appImage, baseImage, validateInput } from '../input.js';

import { refusedInput } from './refused-input.js';

const FINDING = 'app-build';
const QUOTED_LINES = 30;
const QUOTED_CHARACTERS = 4000;
const REMOVED = '***';

function record(status: StepRecord['status'], summary: string, findings: readonly Finding[], images: readonly string[] = []): StepRecord {
  return { step: 'build', status, summary, findings, images };
}

/** `text` without the token, in each form that git or a URL gives it. */
function withoutToken(text: string, token: string | undefined): string {
  if (!token) return text;
  const forms = [token, token.trim()].flatMap((form) => [
    form,
    encodeURIComponent(form),
    // BuildKit logs in with this header value.
    Buffer.from(`x-access-token:${form}`).toString('base64'),
  ]);
  return forms
    .filter((form) => form !== '')
    // The longest first: a shorter one inside it would leave the rest behind.
    .sort((a, b) => b.length - a.length)
    .reduce((rest, form) => rest.replaceAll(form, REMOVED), text);
}

/** The end of what a failed build wrote, as the last part of a sentence. */
function quoteEnd({ stdout, stderr }: CommandResult, token: string | undefined): string {
  const written = stderr.trim() === ''
    ? stdout
    : stderr;
  // The token goes before the cut, which could otherwise leave half of it.
  const end = withoutToken(written, token)
    .trimEnd()
    .split('\n')
    .slice(-QUOTED_LINES)
    .join('\n')
    .slice(-QUOTED_CHARACTERS);
  return end === ''
    ? 'it wrote no output'
    : `its output ended in:\n${end}`;
}

async function buildApp(run: Runner, input: DeployInput, token: string | undefined): Promise<StepRecord> {
  const { appId, tag, repoUrl, sshHost } = input;
  const image = appImage(input);
  const base = baseImage(input);
  const secret = token
    ? ['--secret', 'id=GIT_AUTH_TOKEN']
    : [];
  const command = dockerCommand([
    'buildx',
    'build',
    '--builder',
    'default',
    ...secret,
    '--build-arg',
    `BASE_IMAGE=${base}`,
    '--build-arg',
    `APP_VERSION=${tag}`,
    '--tag',
    image,
    // The full ref: BuildKit takes a bare name for a branch first.
    `${repoUrl}#refs/tags/${tag}`,
  ], { sshHost, ...(token && { gitAuthToken: token }) });

  const result = await run(command, { stream: true });
  if (result.exitCode === 0) {
    return record('done', `built ${appId} at ${tag} on the host`, [ok(FINDING, 'the app image was built')], [image]);
  }

  const reason = unanswered({ command, result }) ?? 'the build failed';
  const access = token
    ? 'that the token in GIT_AUTH_TOKEN can read the repo'
    : 'that the repo can be read without a login (for a private repo, set GIT_AUTH_TOKEN)';
  return record('failed', `${appId} could not be built at ${tag}: ${reason}`, [gap(
    FINDING,
    `the app image was not built: ${reason}, and ${quoteEnd(result, token)}`,
    `repair what the output names; if it names nothing in the app, make sure that "git ls-remote ${repoUrl} refs/tags/${tag}" lists the tag, ${access}, that the host or the registry holds ${base}, that "docker buildx version" answers on this machine and that "ssh ${sshHost}" logs in without a prompt`,
  )]);
}

/**
 * Builds the app's image on the host, from the app's repo at the tag and on the
 * base image that this package pins.
 *
 * @param run - Runs the build. Its output is streamed.
 * @param source - The tag, the app's parsed `package.json` and the operator's
 * environment, which is also read for `GIT_AUTH_TOKEN`.
 * @returns The step's record: `done` with the image's name, or `failed` when an
 * input value cannot be used, and then no command has run, or when the build
 * failed, and then its finding quotes the end of the output without the token.
 * It never rejects.
 */
export async function build(run: Runner, source: InputSource): Promise<StepRecord> {
  const checked = validateInput(source);
  if (!checked.ok) return refusedInput('build', checked.problems, 'the app was not built');

  const { input } = checked;
  try {
    return await buildApp(run, input, source.env['GIT_AUTH_TOKEN']);
  } catch {
    // The error is not quoted: its message can hold an argument or an output.
    const reason = 'the step ended in an unexpected error';
    return record('failed', `${input.appId} could not be built at ${input.tag}: ${reason}`, [gap(
      FINDING,
      reason,
      'run the step again, and report it at https://github.com/open-tomato/service/issues when it stays',
    )]);
  }
}
