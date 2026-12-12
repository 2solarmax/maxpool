"""Update the Claude settings and the rc-gate route switch for the Maxbar Pool/Direct toggle.

Settings (`env` in ~/.claude/settings.json) decide which new Claude processes use the
gate proxy. The route switch (~/.config/rc-gate-route, `pool` or `direct`, the same file
`maxpool route` writes) is re-read by the gate on every request, so it moves chats that
are already running. Both are written together; if the second write fails the first is
put back and the helper exits non-zero, so the two never disagree silently.
"""

import json
import os
from pathlib import Path
import sys
import tempfile


def write_atomic(path, text, permissions):
    """Write a sibling temp file with the given mode, then rename over `path`."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name + '.')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as file:
            file.write(text)
        os.chmod(temporary, permissions)
        os.replace(temporary, path)
    except BaseException:
        if os.path.exists(temporary):
            os.unlink(temporary)
        raise


def route_file():
    explicit = os.environ.get('RC_GATE_ROUTE_FILE')
    return Path(explicit) if explicit else Path.home() / '.config' / 'rc-gate-route'


def settings_text(raw, mode, proxy, ca):
    settings = json.loads(raw)
    env = settings.setdefault('env', {})
    if mode == 'pool':
        env['HTTPS_PROXY'] = proxy
        env['NODE_EXTRA_CA_CERTS'] = ca
        env['MAXBAR_CLAUDE_POOL_PROFILE'] = 'all'
    else:
        env.pop('HTTPS_PROXY', None)
        env.pop('NODE_EXTRA_CA_CERTS', None)
        env.pop('MAXBAR_CLAUDE_POOL_PROFILE', None)
    return json.dumps(settings, indent=2, ensure_ascii=False) + ('\n' if raw.endswith('\n') else '')


def restore_route(path, previous):
    try:
        if previous is None:
            path.unlink(missing_ok=True)
        else:
            write_atomic(path, previous, 0o600)
    except OSError as error:
        # Said out loud: Maxbar shows this output, and the two files now disagree.
        print(f'could not restore {path} after the settings write failed: {error}', file=sys.stderr)


def main(argv):
    path, mode, proxy, ca = argv[1:5]
    if mode not in ('pool', 'direct'):
        sys.exit('mode must be pool or direct')
    path = Path(path)
    if path.exists():
        raw = path.read_text(encoding='utf-8')
        permissions = os.stat(path).st_mode & 0o777
    else:
        raw, permissions = '{}\n', 0o600
    updated = settings_text(raw, mode, proxy, ca)  # parse first: a bad file changes nothing

    route = route_file()
    try:
        previous = route.read_text(encoding='utf-8')
    except FileNotFoundError:
        previous = None   # restoring means removing it again
    # Any other read error propagates before anything is written: a route file that exists
    # but cannot be read must never be deleted by a rollback.
    write_atomic(route, mode + '\n', 0o600)
    try:
        write_atomic(path, updated, permissions)
    except BaseException:
        restore_route(route, previous)
        raise


if __name__ == '__main__':
    main(sys.argv)
