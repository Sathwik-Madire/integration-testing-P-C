# API layer templates: dependencies, config, WebClient, error handler

## Contents

- [pom.xml — required dependencies](#pomxml--required-dependencies)
- [application.yaml additions](#applicationyaml-additions)
- [CorsConfig.java — allow all React dev + prod origins](#corsconfigjava--allow-all-react-dev--prod-origins)
- [CamundaWebClient.java — shared WebClient bean](#camundawebclientjava--shared-webclient-bean)
- [UpstreamException.java and ApiErrorHandler.java — report a Camunda error without forwarding it](#upstreamexceptionjava-and-apierrorhandlerjava--report-a-camunda-error-without-forwarding-it)
- [SecurityHeadersFilter.java - response headers for every API answer](#securityheadersfilterjava---response-headers-for-every-api-answer)

### `pom.xml` — required dependencies

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-web</artifactId>
</dependency>
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-webflux</artifactId>
</dependency>
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-validation</artifactId>
</dependency>
<dependency>
  <groupId>com.fasterxml.jackson.core</groupId>
  <artifactId>jackson-databind</artifactId>
</dependency>
```

---

### `application.yaml` additions

```yaml
# Take both values from the project's existing configuration and `.claude/docs/env-c8run.md`; never copy an example.
server:
  port: <backend port>

camunda-rest:
  base-url: <REST API address of .claude/docs/env-c8run.md, without the trailing slash>
```

---

### `CorsConfig.java` — allow all React dev + prod origins

```java
package <project-name>.config;

import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.config.annotation.CorsRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration
public class CorsConfig implements WebMvcConfigurer {

    @Override
    public void addCorsMappings(CorsRegistry registry) {
        registry.addMapping("/api/**")
            .allowedOriginPatterns("http://localhost:*")   // any local development origin; narrow it to the frontend's own origin when it is known
            .allowedMethods("GET", "POST", "OPTIONS")   // only what the controllers map; add a method here when you add one
            .allowedHeaders("Content-Type", "Accept")
            .allowCredentials(false)
            .maxAge(3600);
    }
}
```

---

### `CamundaWebClient.java` — shared WebClient bean

Create one shared WebClient bean instead of building it in every controller. This prevents duplicate base-URL config and makes content-type consistent.

Do not name the bean `camundaClient`; that name can conflict with Camunda auto-configuration. Use `camundaRestClient` instead.

```java
package <project-name>.config;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.reactive.function.client.WebClient;

@Configuration
public class CamundaWebClient {

    @Bean
    public WebClient camundaRestClient(@Value("${camunda-rest.base-url}") String baseUrl) {
        return WebClient.builder()
            .baseUrl(baseUrl)
            .defaultHeader("Content-Type", "application/json")
            .defaultHeader("Accept", "application/json")
            .build();
    }
}
```

---

### `UpstreamException.java` and `ApiErrorHandler.java` — report a Camunda error without forwarding it

```java
package <project-name>.api;

/** The process engine answered with an error. Carries the status only: never the engine's response text. */
public class UpstreamException extends RuntimeException {

    private final int status;

    public UpstreamException(int status) {
        super("Process engine error");
        this.status = status;
    }

    public int status() {
        return status;
    }
}
```

```java
package <project-name>.api;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.reactive.function.client.ClientResponse;
import reactor.core.publisher.Mono;

public final class ApiErrorHandler {

    private static final Logger log = LoggerFactory.getLogger(ApiErrorHandler.class);

    private ApiErrorHandler() {}

    /**
     * Use in .onStatus(): turns a Camunda 4xx/5xx into an UpstreamException (so WebClient never
     * returns 200 for a failure). The engine's response text is logged here, on the server, and
     * never copied into the exception, so it cannot reach the browser.
     *
     * CRITICAL: .onStatus() takes Function<ClientResponse, Mono<? extends Throwable>> -
     * ONE argument, not two. The two-arg form (HttpStatusCode, ClientResponse) does NOT
     * compile with Spring WebFlux. Always use single ClientResponse arg.
     */
    public static Mono<? extends Throwable> extractError(ClientResponse response) {
        int status = response.statusCode().value();
        return response.bodyToMono(String.class)
            .defaultIfEmpty("")
            .doOnNext(detail -> log.warn("Camunda answered {}: {}", status, detail))
            .then(Mono.error(new UpstreamException(status)));
    }
}
```

---

### `SecurityHeadersFilter.java` - response headers for every API answer

The API returns JSON only, so the strictest policy applies. No login is involved (developer-only baseline, see the note in SKILL.md).

```java
package <project-name>.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;

@Component
public class SecurityHeadersFilter extends OncePerRequestFilter {

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Referrer-Policy", "no-referrer");
        response.setHeader("X-Frame-Options", "DENY");
        response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
        chain.doFilter(request, response);
    }
}
```
