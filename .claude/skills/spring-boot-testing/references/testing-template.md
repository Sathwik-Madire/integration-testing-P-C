# Testcontainers Template

A shared PostgreSQL container so test classes do not each start their own. `@ServiceConnection` maps `spring.datasource.*` automatically; no `@DynamicPropertySource` is needed. The image tag comes from the project's database design (the Postgres version the project runs), not from this file.

```java
package <base-package>;

import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.testcontainers.service.connection.ServiceConnection;
import org.springframework.context.annotation.Bean;
import org.testcontainers.containers.PostgreSQLContainer;

@TestConfiguration(proxyBeanMethods = false)
public class TestcontainersConfig {

    @Bean
    @ServiceConnection
    PostgreSQLContainer<?> postgres() {
        return new PostgreSQLContainer<>("postgres:<tag from the database design>");
    }
}
```

Imports of `PostgreSQLContainer` differ between Testcontainers major versions; take the package from the version the Spring Boot parent manages.

## Data layer (`@DataJpaTest`)

```java
@DataJpaTest
@AutoConfigureTestDatabase(replace = AutoConfigureTestDatabase.Replace.NONE)   // keep PostgreSQL, never H2
@Import(TestcontainersConfig.class)
class CustomerOrderRepositoryTest {

    @Autowired CustomerOrderRepository repo;

    @Test
    void findsOrdersByProcessInstanceKey() {
        repo.save(new CustomerOrder("2251799813685249", "NEW"));

        assertThat(repo.findByProcessInstanceKey("2251799813685249"))
            .singleElement()
            .satisfies(o -> assertThat(o.getStatus()).isEqualTo("NEW"));
    }
}
```

Flyway runs against the container first, so the test also proves the migrations apply on an empty database. For a full-context test use `@SpringBootTest` with `@Import(TestcontainersConfig.class)`; on Spring Boot 4 the `@AutoConfigureTestDatabase` package moved, so check its documentation.
