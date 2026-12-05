# Operating a Quarkus Kogito app

Verified on Kogito 10.2.0 and Quarkus 3.27.2. URLs assume port `8090`.

| What | Command or URL |
|---|---|
| Run with live reload | `mvn clean compile quarkus:dev` (debug port 5005) |
| Package and run | `mvn -B clean package -DskipTests`, then `java -jar target/quarkus-app/quarkus-run.jar` |
| Health | `GET /q/health` (lists the loaded processes, for example `"orders":"1.0"`) |
| OpenAPI document | `GET /q/openapi` |
| Swagger UI | `/q/swagger-ui/` |
| Dev UI (dev mode only) | `/q/dev-ui/` |
| Process management | `GET /management/processes` |

Examples:

```
curl -s -X POST http://localhost:8090/orders -H 'Content-Type: application/json' -d '{"order":{"id":"A1","amount":50}}'
curl -s http://localhost:8090/orders
curl -s -X DELETE http://localhost:8090/orders/<id>
curl -s http://localhost:8090/management/processes/orders/nodes
```

Stop the app: find the PID listening on the port (`netstat -ano | findstr :8090` on Windows) and stop that process only.
