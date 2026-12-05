# Version-specific notes

## Contents

- [Instruction-based JSON by version](#instruction-based-json-by-version)
- [8.10 opt-in: LLM-judge and similarity assertions](#810-opt-in-llm-judge-and-similarity-assertions)
- [Repair tests after a BPMN change](#repair-tests-after-a-bpmn-change)
- [Missing HTML report](#missing-html-report)

## Instruction-based JSON by version

The `.test.json` format requires 8.9 or later; on 8.8 write Java tests. On an 8.10 cluster use CPT 8.10.x (Spring Boot 4.1.x), or `camunda-process-test-spring-boot-3` on Spring Boot 3.5.x. The dependency and version rules are in `setup.md`.

## 8.10 opt-in: LLM-judge and similarity assertions

Assert agent / LLM output quality with LLM-as-a-judge (`satisfiesJudge`) or embedding similarity (`similarTo`) only when an approved requirement states an output-quality criterion for an AI agent. Keep them as additional suites. They never replace the coverage segments and are not part of the coverage loop. The JSON form is in `authoring.md`; the Java form and the judge / embedding model configuration are in `test-context.md` (AI agent testing).

## Repair tests after a BPMN change

Hub's Test Studio uses the same JSON schema as CPT and flags test steps broken by a deleted, renamed or retyped element. For `.test.json` suites in this repo, do the same by hand: after an approved BPMN change, grep the suite for removed or renamed element IDs, update those instructions, re-run, and re-check coverage. Don't regenerate the whole suite. Test Studio's test mode doesn't support ad-hoc subprocesses (and so AI agent elements); keep the coverage segments for those.

## Missing HTML report

If the report generator throws `IllegalStateException: Report resources not found` and skips the HTML output, the tests still pass. Upgrade to the latest patch of the project's CPT line and re-run; if the report is still missing, walk the BPMN against the scenarios from source to confirm coverage and say so in the report.
