import type { HostAlias } from '../host-commands.js';

/**
 * The end of a failed build's fix, with the comma or the `and` that joins it to
 * the list before it: what has to answer before the host's Docker can build.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 */
export function buildxAnswers(sshHost: HostAlias): string {
  const buildx = 'that "docker buildx version" answers on this machine';
  return sshHost === undefined
    ? ` and ${buildx}`
    : `, ${buildx} and that "ssh ${sshHost}" logs in without a prompt`;
}

/**
 * The fix of a step that ended in an unexpected error. On the host no step has a
 * command of its own, so the whole deploy is started again.
 *
 * @param sshHost - The host's ssh alias, or `undefined` on the host.
 * @param what - What the operator runs again over ssh.
 */
export function runAgain(sshHost: HostAlias, what = 'step'): string {
  const again = sshHost === undefined
    ? 'start the deploy again'
    : `run the ${what} again`;
  return `${again}, and report it at https://github.com/open-tomato/service/issues when it stays`;
}
