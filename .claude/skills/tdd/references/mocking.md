# What to fake in a Camunda project test

The annotation and base-class mechanics (`@MockBean` or `@MockitoBean` by Spring Boot version, Testcontainers) are in `spring-boot-testing`. This file says what to fake.

Fake only what is outside the unit under test:

| Test | Fake | Keep real |
|---|---|---|
| Worker handler | The service or port the worker calls | The handler itself, its variable parsing, its error mapping |
| Service | Repository only when no database test is the point, HTTP clients (WireMock), the clock | The service and the domain objects |
| Controller slice | The service and the Camunda client facade | Request binding, validation, error mapping |
| Repository or migration | Nothing: Testcontainers PostgreSQL | Everything |
| Process scenario | Connector tasks and the systems behind workers (`camunda-process-test`) | The application's own workers |
| Frontend hook | The backend REST API (the fetch layer) | The hook and the components |

Rules:

- Do not fake a class you own just to isolate a test when a real one is cheap: a real mapper or value object beats a stub. A collaborator that is a layer boundary of the table (service behind a worker, service behind a controller) is the exception, and there a fake is right.
- A fake must keep the contract: return the shape the real one returns, including its failure (a thrown exception, an empty result). A fake that only echoes its input proves nothing.
- Verify an interaction (`verify(...)`) only when the interaction is the requirement, for example "the order is saved once per job even when the job is retried". Otherwise assert the returned result.

Design for fakeability at a boundary: pass the dependency in (constructor injection) instead of creating it inside, and give each external operation its own method so a fake returns one shape.

```java
// Injectable: the test passes a fake PaymentPort
class ChargeWorker {
    private final PaymentPort payments;
    ChargeWorker(PaymentPort payments) { this.payments = payments; }

    @JobWorker(type = "charge-card")
    Map<String, Object> charge(@Variable String orderId, @Variable BigDecimal total) {
        return Map.of("chargeId", payments.charge(orderId, total));
    }
}
```

```typescript
// Frontend: one function per backend call, so a test replaces one function with one shape
export const api = {
  listTasks: () => request<TaskPage>('/api/tasks'),
  completeTask: (key: string, variables: TaskVariables) => request<void>(`/api/tasks/${key}/complete`, { method: 'POST', body: variables }),
};
```
