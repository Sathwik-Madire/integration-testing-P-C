# Dispatcher pattern (one job type, several BPMN elements)

When: the converter collapsed several elements to ONE job type and kept what differed in a retained header (`c7Expression`) or an input-mapped variable (finding `job-type-collision`; case D in SKILL.md). Typical source: several `camunda:expression="${shippingService.reserve(orderId)}"` / `${shippingService.cancel(orderId)}` tasks, or one delegate class with different `camunda:field` values.

Rules:
1. Exactly ONE `@JobWorker(type = "<shared type>")` for the job type. Never one worker per element: Zeebe would register duplicate workers for the same type and jobs go to either of them.
2. Route on `job.getCustomHeaders().get("<header>")` (header routing) or on an input-mapped variable read with `@Variable(name = "<field>")` (field routing).
3. Build the route table from EVERY distinct header value found in `projects/<slug>/resources/*.bpmn` (parse the XML namespace-aware; record the list in the Javadoc).
4. Missing header/variable or unknown route -> explicit failure `CamundaError.jobError(msg, null, 0)` (incident with a readable message). Never fall through to a default branch.
5. Each route calls the same service/bean method the C7 expression called; the service stays free of Camunda types.
6. Result variable: if the header `resultVariable` differs per element, return it under that name (`job.getCustomHeaders().get("resultVariable")`), else the fixed name.

Example (header routing):
```java
@Component
public class ShippingDispatcherWorker {

  public interface ShippingService { String reserve(String orderId); String cancel(String orderId); }

  private final Map<String, Function<String, String>> routes;

  public ShippingDispatcherWorker(ShippingService s) {
    this.routes = Map.of(
        "${shippingService.reserve(orderId)}", s::reserve,
        "${shippingService.cancel(orderId)}", s::cancel);
  }

  @JobWorker(type = "shippingService")
  public Map<String, Object> dispatch(ActivatedJob job, @Variable(name = "orderId") String orderId) {
    String key = job.getCustomHeaders().get("c7Expression");
    if (key == null) {
      throw CamundaError.jobError("Missing header c7Expression on element " + job.getElementId(), null, 0);
    }
    Function<String, String> route = routes.get(key);
    if (route == null) {
      throw CamundaError.jobError("Unknown route '" + key + "' on element " + job.getElementId(), null, 0);
    }
    return Map.of("shippingResult", route.apply(orderId));
  }
}
```
Imports: `io.camunda.client.annotation.{JobWorker,Variable}`, `io.camunda.client.api.response.ActivatedJob`, `io.camunda.client.exception.CamundaError`, `java.util.{Map,function.Function}`.

Field routing (one delegate class whose `camunda:field` values the converter turned into input mappings): one worker, `@Variable(name = "notificationType")`, branch on its value; unknown value -> `jobError(..., 0)`.

Check: `grep -rn '@JobWorker(type = "<shared type>"' projects/<slug>/app/src/main` returns exactly one hit; unit-test one case per route plus missing header and unknown route.
