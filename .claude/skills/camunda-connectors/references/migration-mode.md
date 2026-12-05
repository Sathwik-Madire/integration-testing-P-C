# Connectors in a Camunda 7 to 8 migration

Loaded only when a Camunda 7 `camunda:connector` is converted (`/migrate-c7-to-c8`, Stage 2; `.claude/skills/c7-bpmn-conversion`). Greenfield builds never use it.

A C7 `camunda:connector` with `connectorId="http-connector"` becomes the OOTB REST connector only when the call is a plain HTTP request; otherwise it becomes a job worker (`.claude/standards/migration.md` section 3, finding category `connector`). When applying a template to a converted model:

- Apply it to the **existing** element id. `apply` keeps the id and the DI but replaces the element's `zeebe:taskDefinition`, `zeebe:ioMapping` and `zeebe:taskHeaders`, so carry every C7 input and output parameter over as `--set` values or a follow-up mapping, and record it in `projects/<slug>/migration/<slug>-migration-bindings.json`.
- Map the C7 `camunda:inputOutput` parameters (`url`, `method`, `headers`, `payload`) to the template properties (`url`, `method`, `headers`, `body`) and translate JUEL with `juel-to-feel`.
- Never paste credentials from the Camunda 7 project into `--set`: use `{{secrets.NAME}}` and record the secret name as an open item.
- Check that `<bpmn:documentation>` of the element is still there after `apply`.
