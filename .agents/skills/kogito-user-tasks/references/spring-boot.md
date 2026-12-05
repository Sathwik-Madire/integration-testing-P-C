# User tasks on Spring Boot

Verified on Kogito 10.2.0 and Spring Boot 3.5.10. The BPMN and the REST API are identical to Quarkus (the list, 403 for a stranger, `complete` with data and the timer escalation were all run on both); only the Java side differs.

## Dependencies

No extra dependency is needed: `jbpm-spring-boot-starter` serves the `/usertasks/instance` API. Durable user task storage: `org.jbpm:jbpm-addons-springboot-usertask-storage-jpa` (verified; needs a datasource and the scanning settings in `kogito-persistence`). Optional and not run here: `org.jbpm:jbpm-addons-springboot-task-management`. There is no RocksDB add-on for Spring Boot at 10.2.0.

## Java API in tests

Autowire the process by its id and the `UserTasks` registry. This follows the upstream `process-usertasks-springboot` example, which builds and passes on 10.2.0:

```java
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, classes = OrdersApplication.class)
public class ApprovalsProcessTest {

    @Autowired
    @Qualifier("approvals")
    Process<? extends Model> approvalsProcess;

    @Autowired
    UserTasks userTasks;

    // identity: IdentityProviders.of("admin", singletonList("managers"))
    // work items by identity: processInstance.workItems(SecurityPolicy.of(identity))
    // user task instances by identity: userTasks.instances().findByIdentity(identity)
}
```

The upstream test also adds `@DirtiesContext(classMode = ClassMode.AFTER_EACH_TEST_METHOD)` so each test method starts with a fresh in-memory task store.

## Notes

- Component scanning must include the BPMN `drools:packageName` (`new-kogito-app`), or the generated `Process` bean is not found.
