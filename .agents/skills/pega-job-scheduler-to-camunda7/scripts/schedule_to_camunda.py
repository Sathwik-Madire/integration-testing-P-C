#!/usr/bin/env python3
"""Convert a Pega Job Scheduler recurrence into Camunda 7.24 timer definitions.

Pega recurrence kinds -> Camunda output:
  daily            one time per day               --time 09:30
  multi-daily      several times per day          --times 08:00,12:30,17:45
  weekly           chosen weekdays                --days MON,WED --time 09:30
  monthly          day of month                   --day-of-month 1 --time 02:00
  yearly           month + day                    --month 3 --day-of-month 31 --time 00:00
  interval         every N minutes/hours/days     --every 15m   (also 2h, 1d)

Emits JSON on stdout: Camunda 7.24 cron expressions (6 fields with seconds, '?' in
day-of-month or day-of-week; the engine parses them with Spring's CronExpression, the
output key stays "cron_quartz" for compatibility), ISO 8601 cycle where one exists, a
BPMN timer-start-event snippet and warnings that MUST be reviewed. Manual:
https://docs.camunda.org/manual/7.24/reference/bpmn20/events/timer-events/

Examples:
  schedule_to_camunda.py --kind daily --time 07:00 --timezone Europe/London --run-on one-node
  schedule_to_camunda.py --kind weekly --days MON,FRI --time 18:30
  schedule_to_camunda.py --kind interval --every 15m --process-id nightly-recon

Exit codes: 0 ok | 2 invalid arguments (message lists valid values)
Standard library only. Python 3.9+.
"""
import argparse
import json
import re
import sys

DAYS = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"]
KINDS = ["daily", "multi-daily", "weekly", "monthly", "yearly", "interval"]


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(2)


def parse_time(s):
    m = re.fullmatch(r"([01]?\d|2[0-3]):([0-5]\d)", s.strip())
    if not m:
        fail(f"time must be HH:MM (24h). Received: {s!r}")
    return int(m.group(1)), int(m.group(2))


def parse_every(s):
    m = re.fullmatch(r"(\d+)([mhd])", s.strip().lower())
    if not m or int(m.group(1)) == 0:
        fail(f"--every must look like 15m, 2h or 1d. Received: {s!r}")
    n, u = int(m.group(1)), m.group(2)
    return n, u


def cron(sec, minute, hour, dom, month, dow):
    # Spring cron: use '?' in exactly one of day-of-month / day-of-week
    if dow != "*" and dom == "*":
        dom = "?"
    elif dom != "*":
        dow = "?" if dow == "*" else dow
    else:
        dow = "?"
    return f"{sec} {minute} {hour} {dom} {month} {dow}"


def build(args):
    warnings, crons_c7, iso = [], [], None
    if args.kind in ("daily", "weekly", "monthly", "yearly"):
        if not args.time:
            fail(f"--kind {args.kind} needs --time HH:MM")
        times = [parse_time(args.time)]
    elif args.kind == "multi-daily":
        if not args.times:
            fail("--kind multi-daily needs --times HH:MM,HH:MM,...")
        times = [parse_time(t) for t in args.times.split(",")]
    else:
        times = []

    dow, dom, month = "*", "*", "*"
    if args.kind == "weekly":
        if not args.days:
            fail("--kind weekly needs --days, e.g. MON,WED")
        ds = [d.strip().upper() for d in args.days.split(",")]
        bad = [d for d in ds if d not in DAYS]
        if bad:
            fail(f"unknown day(s) {bad}. Valid: {','.join(DAYS)}")
        dow = ",".join(ds)
    if args.kind in ("monthly", "yearly"):
        if args.day_of_month is None:
            fail(f"--kind {args.kind} needs --day-of-month 1-31")
        if not 1 <= args.day_of_month <= 31:
            fail("--day-of-month must be 1-31")
        dom = str(args.day_of_month)
        if args.day_of_month > 28:
            warnings.append("Day 29-31 is skipped in shorter months by cron. Pega 'last day of month' semantics "
                            "need an explicit rule (e.g. cron day-of-month 'L' = last day, accepted by 7.24.0: '0 0 2 L * ?'; or run daily and test the date).")
    if args.kind == "yearly":
        if args.month is None or not 1 <= args.month <= 12:
            fail("--kind yearly needs --month 1-12")
        month = str(args.month)

    if args.kind == "interval":
        n, u = parse_every(args.every or "")
        unit = {"m": "M", "h": "H", "d": "D"}[u]
        iso = f"R/P{n}D" if u == "d" else f"R/PT{n}{unit}"
        if u == "m":
            c = f"0 */{n} * * * *" if n < 60 else None
        elif u == "h":
            c = f"0 0 */{n} * * *" if n < 24 else None
        else:
            c = f"0 0 0 */{n} * *" if n < 31 else None
        if c:
            crons_c7.append(cron(*c.split(" ")))
        warnings.append("An ISO 8601 cycle counts from deployment or from the previous firing, not from wall-clock "
                        "boundaries; prefer the cron form if firing at fixed clock times matters.")
        if c and ((u == "m" and 60 % n) or (u == "h" and 24 % n) or (u == "d" and n > 1)):
            warnings.append(f"The cron form '*/{n}' restarts at the start of each hour/day/month, so the gap across that boundary is "
                            "shorter than the interval; use the ISO cycle if an exact gap matters.")
    else:
        for h, m in times:
            crons_c7.append(cron("0", m, h, dom, month, dow))
        if args.kind == "daily":
            iso = "R/P1D"
            warnings.append("The ISO form R/P1D repeats every 24h from deployment time, not at a fixed clock time; use the cron form.")

    if args.run_on == "all-nodes":
        warnings.append("Pega 'all nodes' runs the job once PER NODE. A BPMN timer fires once per cluster. If per-node "
                        "execution is genuinely required (cache warm-up, node cleanup) use a Kubernetes DaemonSet/CronJob "
                        "or a sidecar, not a process timer. Most business jobs do NOT need this.")
    if args.timezone:
        warnings.append(f"Time zone {args.timezone}: a Camunda 7.24 timer cron has no zone field (a 7th part is rejected) and fires in the "
                        "JVM default time zone of the engine (verified on 7.24.0). Run the engine with that zone, or use an external scheduler "
                        "(Kubernetes CronJob supports timeZone) that calls "
                        "POST /engine-rest/process-definition/key/{key}/start.")
    else:
        warnings.append("No time zone given. Pega schedules run in the node's zone; confirm the intended zone before go-live.")
    if len(crons_c7) > 1:
        warnings.append("Several run times: use one timer start event per time, or a single event with a combined cron "
                        "when the minute is identical (e.g. hours field '8,12,17').")
    warnings.append("Timers fire late under load, never early (manual). Redeploying the process replaces the previous version's timer job (verified on 7.24.0). "
                    "The job executor must be active on at least one node.")

    pid = args.process_id
    cyc = crons_c7[0] if crons_c7 else iso
    snippet = (
        f'<bpmn:startEvent id="StartEvent_{pid}" name="{args.name or pid} schedule">\n'
        f'  <bpmn:outgoing>Flow_1</bpmn:outgoing>\n'
        f'  <bpmn:timerEventDefinition id="TimerEventDefinition_{pid}">\n'
        f'    <bpmn:timeCycle xsi:type="bpmn:tFormalExpression">{cyc}</bpmn:timeCycle>\n'
        f'  </bpmn:timerEventDefinition>\n'
        f'</bpmn:startEvent>'
    )
    return {
        "input": {k: v for k, v in vars(args).items() if v is not None},
        "camunda7": {"cron_quartz": crons_c7, "iso8601_cycle": iso},
        "bpmn_timer_start_event": snippet,
        "next_steps": [
            "Add the snippet to a process whose service task(s) replace the Pega activity. Set camunda:historyTimeToLive on the process: "
            "7.24 rejects the deployment (ENGINE-12018) when it is missing and no engine default is configured.",
            "Create an External Task worker (topic) for the activity logic.",
            "Run the parity test: compare first 3 firing times with the Pega schedule.",
        ],
        "warnings": warnings,
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], epilog=__doc__.split("\n\n", 1)[1],
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--spec", help="schedulers.json written by parser_integration.py (use with --name)")
    ap.add_argument("--name", help="scheduler name inside --spec, or display name for the start event")
    ap.add_argument("--kind", choices=KINDS, help="Pega recurrence kind")
    ap.add_argument("--time", help="HH:MM for daily/weekly/monthly/yearly")
    ap.add_argument("--times", help="comma-separated HH:MM list for multi-daily")
    ap.add_argument("--days", help="comma-separated weekdays MON..SUN for weekly")
    ap.add_argument("--day-of-month", type=int, help="1-31 for monthly/yearly")
    ap.add_argument("--month", type=int, help="1-12 for yearly")
    ap.add_argument("--every", help="interval such as 15m, 2h, 1d")
    ap.add_argument("--timezone", help="IANA zone the Pega schedule was meant for, e.g. Europe/London")
    ap.add_argument("--run-on", choices=["one-node", "all-nodes"], default="one-node",
                    help="Pega node association (default one-node)")
    ap.add_argument("--process-id", default="scheduled-job", help="BPMN id fragment (default scheduled-job)")
    args = ap.parse_args(argv)
    if args.spec:
        try:
            specs = json.load(open(args.spec, encoding="utf-8"))
        except (OSError, ValueError) as e:
            fail("cannot read --spec: %s" % e)
        names = [x["name"] for x in specs]
        pick = [x for x in specs if x["name"] == args.name] if args.name else specs
        if not pick:
            fail("scheduler %r not in spec. Available: %s" % (args.name, ", ".join(names)))
        results = []
        for x in pick:
            a = x["args"]
            if "kind" not in a:
                results.append({"name": x["name"], "error": "no recurrence kind decoded", "unresolved": x.get("unresolved", [])})
                continue
            ns = argparse.Namespace(kind=a["kind"], time=a.get("time"), times=a.get("times"), days=a.get("days"),
                                    day_of_month=a.get("day_of_month"), month=a.get("month"), every=a.get("every"),
                                    timezone=a.get("time_zone"), run_on=a.get("run_on", "one-node"),
                                    process_id=re.sub(r"[^a-z0-9]+", "-", x["name"].lower()).strip("-"), name=x["name"])
            try:
                r = build(ns)
            except SystemExit:
                results.append({"name": x["name"], "error": "decoded values were insufficient", "args": a,
                                "unresolved": x.get("unresolved", [])})
                continue
            r["pega_activity"] = x.get("activity")
            r["unresolved"] = x.get("unresolved", [])
            results.append(r)
        print(json.dumps(results if args.name is None else results[0], indent=2))
        return 0
    if not args.kind:
        fail("--kind is required unless --spec is given")
    print(json.dumps(build(args), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
