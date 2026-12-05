"""``python -m integration_migration <xml_dir> <out_dir> [--camunda c8|c7|8.9|8.10 ...] [--mask-emails]``

Exit codes: 0 ok | 1 error | 2 review (unresolved fields, listed in run-summary.json) | 3 nothing to convert.
"""
import argparse
import sys

from . import run


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="integration_migration", description=__doc__.split("\n\n")[0],
                                 epilog=__doc__.split("\n\n", 1)[1])
    ap.add_argument("xml_dir", help="the pipeline's <output>/xml folder")
    ap.add_argument("out_dir", help="folder to write into")
    ap.add_argument("--camunda", action="append", choices=["c8", "c7", "8.9", "8.10"],
                    help="target (repeatable). Default: c8 (8.10 and 8.9) and c7 (7.24)")
    ap.add_argument("--mask-emails", action="store_true", help="mask e-mail addresses in outputs (a***@host)")
    ap.add_argument("--source-dir", help="the pipeline's source folder (export metadata); default: 'source' beside xml_dir")
    a = ap.parse_args(argv)
    r = run(a.xml_dir, a.out_dir, camunda_targets=a.camunda, mask_emails=a.mask_emails, source_dir=a.source_dir)
    print("%s: %d file(s); %s" % (r["status"], len(r["files"]), r["summary"].get("per_category", {})), file=sys.stderr)
    for i in r["issues"]:
        print("%s [%s] %s: %s" % (i["severity"], i["kind"], i["where"], i["reason"]), file=sys.stderr)
    return r["exit_code"]


if __name__ == "__main__":
    sys.exit(main())
