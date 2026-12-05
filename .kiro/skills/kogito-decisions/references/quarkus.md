# Decisions on Quarkus

Verified on Kogito 10.2.0 and Quarkus 3.27.2 through the upstream `process-decisions-quarkus` and `process-business-rules-quarkus` examples (both build and pass).

## Dependencies

None beyond the scaffold. `org.jbpm:jbpm-with-drools-quarkus` already bundles the DMN, rules and prediction generators: the build log of the scaffold lists the decisions and rules generators, and the upstream decision examples declare no extra decision dependency.

## Tests

The upstream tests are REST tests using `@QuarkusTest` and RestAssured (`io.rest-assured:rest-assured`, test scope, already in the scaffold):

```java
@QuarkusTest
public class TrafficProcessIT {
    @Test
    public void speedViolation() {
        given().body(request).contentType(ContentType.JSON)
            .when().post("/traffic")
            .then().statusCode(201)
            .body("suspended", is("No"))
            .body("driver.validLicense", is(true));
    }
}
```

`POST /<processId>` answers `201` in this example. The class is named `*IT`, so it runs under `mvn verify`, not `mvn test`.
