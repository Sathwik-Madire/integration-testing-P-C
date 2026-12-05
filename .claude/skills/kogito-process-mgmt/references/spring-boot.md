# Operating a Spring Boot Kogito app

Verified on Kogito 10.2.0 and Spring Boot 3.5.10. URLs assume port `8090`.

| What | Command or URL |
|---|---|
| Run | `mvn clean compile spring-boot:run` |
| Package and run | `mvn -B clean package -DskipTests`, then `java -jar target/<artifactId>-<version>.jar` |
| Health | `GET /actuator/health` (`{"status":"UP"}`) |
| OpenAPI document | `GET /v3/api-docs` |
| Swagger UI | `/swagger-ui/index.html` |
| Process management | `GET /management/processes/` (**trailing slash required**; without it the answer is `404`) |

Examples:

```
curl -s -X POST http://localhost:8090/orders -H 'Content-Type: application/json' -d '{"order":{"id":"A1","amount":50}}'
curl -s http://localhost:8090/orders
curl -s -X DELETE http://localhost:8090/orders/<id>
curl -s http://localhost:8090/management/processes/orders/nodes
```

The app does not start while the project has no BPMN process (`new-kogito-app`).

Stop the app: find the PID listening on the port (`netstat -ano | findstr :8090` on Windows) and stop that process only.
