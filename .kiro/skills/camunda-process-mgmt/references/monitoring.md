# Production monitoring loop

Cluster commands take `--profile=<profile>`, the profile confirmed with the user (SKILL.md, Deploying Resources).

Use this lightweight loop for ongoing process health checks:

1. **Scan active incidents** — the command returns a flat JSON list; group or filter by `errorType` / `elementId` in your tooling or shell:

   ```bash
   c8ctl search inc --state=ACTIVE --json --fields=key,errorType,errorMessage,elementId,processInstanceKey --profile=<profile>
   ```

2. **Measure whether incidents are recurring** by inspecting the flat list for repeated `elementId` + similar `errorMessage` values across multiple instances. Recurrence signals a process/model/worker defect, not a one-off runtime glitch.
3. **Correlate with variables and instance state** on at least one failing example:

   ```bash
   c8ctl get pi <instanceKey> --profile=<profile>
   c8ctl search variables --processInstanceKey=<instanceKey> --fullValue --profile=<profile>
   c8ctl get inc <incidentKey> --json --profile=<profile>
   ```

4. **Apply the smallest root-cause fix**, then resolve one incident and confirm new instances no longer fail in the same way. Repeat from step 1 until the flat list shows no active incidents of that type.

For SLA and throughput trends (not just incident triage), pair this runbook with your metrics tooling (Operate/Optimize dashboards) and feed findings back into BPMN changes or worker reliability work.
