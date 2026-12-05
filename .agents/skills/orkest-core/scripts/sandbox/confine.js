'use strict';
/**
 * The confinement wrapper of the agent's sandbox: a small root-owned program the launcher runs the agent through. It loads a seccomp filter with the standard
 * libseccomp library (the same mechanism Docker's default profile and systemd's RestrictAddressFamilies use) and then starts the agent. The filter is inherited by
 * every process the agent starts and cannot be removed by it (no_new_privs is set).
 *
 * Why: the firewall (lockdown.js) only governs IP traffic. A virtual-socket (AF_VSOCK) connection goes from the distribution straight to the Windows host's own
 * services and is not IP, so the firewall never sees it. The filter makes the kernel refuse to create such a socket at all.
 *   - socket() and socketpair() with the AF_VSOCK family fail with "address family not supported".
 *   - io_uring is refused: it can open sockets without going through the socket() call that the filter watches.
 *   - Other CPU modes (32-bit, x32) are not added to the filter, so libseccomp's own default applies to them: the process that tries one is killed.
 * Ordinary sockets (IPv4, IPv6, Unix, netlink) are untouched, so the proxy, npm, Maven, pip and the agent's own program work as before.
 * It fails closed: when the library is missing the wrapper does not start the agent at all.
 */

/** The text of the wrapper (Python 3, as installed by the 'python' tool). Pure. */
function confineScript() {
  return [
    '#!/usr/bin/python3',
    '# Starts a program under a seccomp filter that refuses virtual sockets (AF_VSOCK, the route to the Windows host) and io_uring. Written by Orkest-AI (confine.js).',
    'import errno',
    'import os',
    'import sys',
    '',
    'try:',
    '    import seccomp',
    'except ImportError:',
    '    sys.stderr.write("orkest: the confinement library is missing, so the agent is not started\\n")',
    '    sys.exit(1)',
    '',
    'if len(sys.argv) < 2:',
    '    sys.stderr.write("orkest: no program to start\\n")',
    '    sys.exit(2)',
    '',
    'AF_VSOCK = 40',
    'rules = seccomp.SyscallFilter(seccomp.ALLOW)',
    'for call in ("socket", "socketpair"):',
    '    rules.add_rule(seccomp.ERRNO(errno.EAFNOSUPPORT), call, seccomp.Arg(0, seccomp.EQ, AF_VSOCK))',
    'for call in ("io_uring_setup", "io_uring_enter", "io_uring_register"):',
    '    rules.add_rule(seccomp.ERRNO(errno.EPERM), call)',
    'rules.load()',
    'os.execv(sys.argv[1], sys.argv[1:])',
    '',
  ].join('\n');
}

module.exports = { confineScript };
