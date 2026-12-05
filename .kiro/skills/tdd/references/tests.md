# Good and bad tests in a Camunda project

Assertion rules for Spring tests (no shallow `isNotNull`, AssertJ, no pass-through mocks) are in `spring-boot-testing` (`BE-TEST-03`, `BE-TEST-04`); this file adds the judgement behind them.

## A good test

- States one behaviour in its name (`completesWithChargeIdWhenPaymentSucceeds`), not a method name.
- Calls the public seam and asserts what a caller or the process sees: the returned output variables, the BPMN error code, the HTTP status and body, the rendered payload. Several assertions are fine when they describe that one outcome (status, body fields, error code); a test that asserts several unrelated behaviours is two tests.
- Survives a refactor that keeps behaviour.
- Uses an independent literal as the expected value.

```java
@Test
void completesWithChargeIdWhenPaymentSucceeds() {
    when(payments.charge("order-7", new BigDecimal("15.00"))).thenReturn("ch-1");

    Map<String, Object> out = worker.charge("order-7", new BigDecimal("15.00"));

    assertThat(out).containsEntry("chargeId", "ch-1").hasSize(1);
}

@Test
void secondRunWithSameInputGivesSameOutput() {          // a retried job
    when(payments.charge("order-7", new BigDecimal("15.00"))).thenReturn("ch-1");

    assertThat(worker.charge("order-7", new BigDecimal("15.00")))
        .isEqualTo(worker.charge("order-7", new BigDecimal("15.00")));
}
```

## A bad test

| Smell | Why it is bad | Better |
|---|---|---|
| Asserts call counts or order of internal collaborators | Breaks on refactor, proves nothing about the result | Assert the result; verify an interaction only when it is the requirement |
| Expected value recomputed the way the code computes it | Passes by construction | A known literal |
| Reads the database to check a service saved something | Bypasses the seam | Read it back through the public method |
| Passes the moment it is written | It may test nothing | Break the code and see it fail, or rewrite |
| Test name describes how (`callsRepositorySave`) | Hides the behaviour | Name the outcome |
| Test asserts a variable name or task type that is not in the approved BPMN | Invented requirement | Take the identifier from the BPMN or `workerBindings[]` |
