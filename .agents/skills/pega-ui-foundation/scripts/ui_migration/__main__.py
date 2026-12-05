"""python -m ui_migration <xml_dir> <out_dir> [--camunda 7|8|both] [--features a,b] [--include-users] [--scope app|all]
[--process-key Class=id] [--node-modules DIR] [--allow-review]

<xml_dir> is the decoded rule XML of the pipeline (<output>/xml). A Pega archive is not accepted: decode it once with
extract_application.py and pass its xml folder. Exit codes: 0 converted | 1 error | 2 human review required | 3 nothing to convert.
Without --allow-review no converted file is written while anything needs review (the original design principle).
"""

if not __package__:  # started as `python .../scripts/ui_migration ...` (the folder), not as `python -m ui_migration`: make the folder's parent importable first
    import os as _os
    import runpy as _runpy
    import sys as _sys

    _here = _os.path.dirname(_os.path.abspath(__file__))
    _sys.path[:] = [p for p in _sys.path if _os.path.abspath(p or ".") != _here]  # the package folder itself must not shadow other modules
    _sys.path.insert(0, _os.path.dirname(_here))
    _runpy.run_module("ui_migration", run_name="__main__", alter_sys=True)
    _sys.exit(0)
import argparse
import os
import sys
import zipfile

from . import EXIT_MEANING, FEATURES, run


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog='python -m ui_migration', description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('source', help="the pipeline's xml folder (<output>/xml)")
    ap.add_argument('out_dir')
    ap.add_argument('--camunda', default='both', choices=['7', '8', 'both'])
    ap.add_argument('--features', default=','.join(FEATURES))
    ap.add_argument('--node-modules', default=os.environ.get('PEGA_UI_NODE_MODULES'))
    ap.add_argument('--include-users', action='store_true')
    ap.add_argument('--scope', default='app', choices=['app', 'all'])
    ap.add_argument('--process-key', action='append', default=[], help='PegaCaseClass=bpmnProcessId')
    ap.add_argument('--allow-review', action='store_true', help='write converted files even when review is required (exit code unchanged)')
    a = ap.parse_args(argv)

    if os.path.isfile(a.source) or (os.path.isdir(a.source) and not os.path.isdir(os.path.join(a.source, 'other'))):
        kind = 'a zip' if os.path.isfile(a.source) and zipfile.is_zipfile(a.source) else 'not a decoded xml folder'
        print('FAILED: %s is %s. This tool reads the decoded rule XML (<output>/xml); decode the export once with '
              'extract_application.py and pass its xml folder.' % (a.source, kind), file=sys.stderr)
        return 2
    try:
        r = run(a.source, a.out_dir, camunda=a.camunda, features=a.features, allow_review=a.allow_review, include_users=a.include_users,
                scope=a.scope, process_keys=a.process_key, node_modules=a.node_modules)
    except ValueError as ex:
        print('FAILED: %s' % ex, file=sys.stderr)
        return 1
    for feat, s in r['summary'].items():
        print('== %s\n   %s' % (feat, s['result']))
    print('\nreport: %s' % r['report'])
    print('EXIT %d - %s' % (r['exit_code'], EXIT_MEANING[r['exit_code']]))
    return r['exit_code']


if __name__ == '__main__':
    raise SystemExit(main())
