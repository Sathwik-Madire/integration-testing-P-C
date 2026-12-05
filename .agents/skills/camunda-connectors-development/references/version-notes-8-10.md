# Camunda 8.10 notes for connector development

Apply these only when the target cluster is 8.10 (version from `.claude/skills/camunda-e2e-pipeline/scripts/camunda-versions.json`).

## Contents

- Several operations in one template (steps and presets)
- Secrets and intrinsic functions

## Several operations in one template (steps and presets)

An 8.10 element template can hold several predefined configurations:

- **`steps`** defines the menu users navigate when they apply the template.
- **`presets`** defines the property values each operation sets.
- Operation names, descriptions and keywords are matched by Modeler search, so each operation appears as its own search entry.

Use this in place of several near-identical templates, for example "Create ticket", "Update ticket" and "Close ticket" over one REST call. It works for Path A and hand-authored Path B templates. Keep the bindings each preset writes inside the worker's data contract. The keys are documented in the 8.10 docs under *Template metadata → Predefined configurations (steps and presets)*; check the exact JSON shape there (**camunda-docs**) before writing it. They are new in 8.10, so constrain `engines.camunda` on templates that use them so older clusters don't load them.

## Secrets and intrinsic functions

On 8.10 clusters `{{secrets.*}}` is the *legacy* (still supported) syntax; the engine's centralized `camunda.secrets.*` is separate and does not reach Hybrid connector runtimes yet. 8.10 also defaults the connector secret filter to `STRICT` and rejects intrinsic functions that are not declared in the element's input mappings, so declare them in the generated template's input bindings.
