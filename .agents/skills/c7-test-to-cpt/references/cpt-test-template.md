# CPT process test template

Same shape `.claude/skills/c7-test-to-cpt/scripts/gen_cpt_tests.py` writes. Use it for a hand-ported C7 test; the placeholders are `<pkg>`, `<file>`, `<processId>`.

```java
package <pkg>;

import static io.camunda.process.test.api.CamundaAssert.assertThat;
import static io.camunda.process.test.api.assertions.UserTaskSelectors.byElementId;

import io.camunda.client.CamundaClient;
import io.camunda.client.api.response.ProcessInstanceEvent;
import io.camunda.process.test.api.CamundaProcessTestContext;
import io.camunda.process.test.api.CamundaSpringProcessTest;
import io.camunda.process.test.api.TestDeployment;
import java.time.Duration;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;

@SpringBootTest
@CamundaSpringProcessTest
@TestDeployment(resources = {"camunda/<file>.bpmn"})   // classpath-relative, no "classpath:"
class <ProcessPascal>ProcessTest {

  @Autowired private CamundaClient client;
  @Autowired private CamundaProcessTestContext context;

  @Test
  void happyPath() {
    ProcessInstanceEvent pi = client.newCreateInstanceCommand()
        .bpmnProcessId("<processId>").latestVersion().variables(Map.of("amount", 100)).send().join();
    assertThat(pi).hasActiveElements("Task_Review");                  // C7: isWaitingAt
    context.completeUserTask(byElementId("Task_Review"), Map.of("approved", true));
    assertThat(pi).isCompleted();                                     // C7: isEnded
    assertThat(pi).hasCompletedElements("End_Approved");              // C7: hasPassed
    assertThat(pi).hasVariable("approved", true);
  }

  @Test
  void slaTimerFires() {
    ProcessInstanceEvent pi = client.newCreateInstanceCommand()
        .bpmnProcessId("<processId>").latestVersion().variables(Map.of("amount", 20000)).send().join();
    context.increaseTime(Duration.ofHours(73));                       // C7: execute(job())
    assertThat(pi).hasCompletedElements("End_ReviewExpired");
  }
}
```

Element ids above are examples: replace them with ids from `projects/<slug>/resources/*.bpmn`.
