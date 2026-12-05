# CPT CI setup patterns

Run CPT suites in CI as a quality gate and publish test artifacts.

## Baseline requirements

- Java toolchain compatible with project build
- Maven cache enabled where possible
- Docker available to the test job (CPT/Testcontainers requirement)
- JUnit XML artifact upload from `**/target/surefire-reports/*.xml` (glob covers multi-module layouts)

## Pipeline steps (any CI system)

1. Set up the JDK the project targets (the major from its row, or the one `pom.xml` targets) with the Maven cache on.
2. Run `mvn test` on a runner with Docker.
3. Always upload `**/target/surefire-reports/*.xml` as the test artifact, also when the run fails.

## Optional split: process vs integration profile

- Keep `mvn test` on every change for fast feedback.
- Run integration profile jobs (`mvn verify -P integration-test`) on protected branches or scheduled runs.
- Store required cluster credentials in CI secrets, never in repo files.

## Common CI failure causes

- Docker unavailable on runner
- Missing test resources in `@TestDeployment`
- Branch-specific test data assumptions not mirrored in CI environment

When failures are recurrent, feed them back into `run-and-diagnose.md` and harden the suite.
