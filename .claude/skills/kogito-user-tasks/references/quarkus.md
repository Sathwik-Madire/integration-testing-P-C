# User tasks on Quarkus

Verified on Kogito 10.2.0 and Quarkus 3.27.2. The BPMN and the REST API are identical to Spring Boot; only the Java side differs.

## Dependencies

No extra dependency is needed: `jbpm-with-drools-quarkus` serves the `/usertasks/instance` API. Durable user task storage: `org.jbpm:jbpm-addons-quarkus-usertask-storage-jpa` (verified; needs a datasource, see `kogito-persistence`). Optional and not run here: `org.jbpm:jbpm-addons-quarkus-task-management` (task management endpoints).

## Java API in tests

Inject the process by its id and the `UserTasks` registry with CDI. This follows the upstream `process-usertasks-quarkus` example, which builds and passes on 10.2.0:

```java
@QuarkusTest
public class ApprovalsProcessTest {

    @Named("approvals")
    @Inject
    Process<? extends Model> approvalsProcess;

    @Inject
    UserTasks userTasks;

    // identity: IdentityProviders.of("admin", singletonList("managers"))
    // work items by identity: processInstance.workItems(SecurityPolicy.of(identity))
    // user task instances by identity: userTasks.instances().findByIdentity(identity)
}
```

Complete a work item with `processInstance.completeWorkItem(workItem.getId(), results, policy)`, where `results` holds the output variables (`approved`). Imports: `org.kie.kogito.auth.IdentityProvider`, `IdentityProviders`, `SecurityPolicy`, `org.kie.kogito.usertask.UserTasks`, `UserTaskInstance`, `org.kie.kogito.usertask.impl.lifecycle.DefaultUserTaskLifeCycle` (status constants such as `RESERVED`).

## Notes

- Persistence: `kie-addons-quarkus-persistence-rocksdb` exists and the upstream user task example uses it. Its sources provide a process instances factory; whether it also makes `/usertasks/instance` durable was not tested.
