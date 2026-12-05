package org.acme.web; // TEMPLATE: set your package (see references/cors.md)

import java.util.Arrays;
import java.util.List;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.Ordered;
import org.springframework.web.cors.CorsConfiguration;
import org.springframework.web.cors.UrlBasedCorsConfigurationSource;
import org.springframework.web.filter.CorsFilter;

/**
 * CORS for a frontend served from another origin (e.g. a dev server on :5173).
 *
 * WHY A SERVLET FILTER (not WebMvcConfigurer#addCorsMappings): /engine-rest is served by Jersey, not Spring MVC, so MVC CORS
 * mappings never see it. A filter also lets the preflight be answered BEFORE the engine-rest Basic-auth filter
 * (browsers send preflight OPTIONS without credentials; if auth runs first the preflight fails with 401).
 *
 * WHY "/**" ON THE SOURCE: the lookup path is relative to the servlet mapping. Jersey is mapped at /engine-rest/*, so for
 * /engine-rest/task the lookup path is just "/task" and a "/engine-rest/**" pattern silently never matches (-> 403 "Invalid CORS
 * request"). Register "/**" and limit the URLs with the filter registration instead.
 *
 * Origins are an explicit allow-list (never "*"). Credentials mode is off: the frontend sends Authorization / X-Api-Key itself.
 */
@Configuration
public class CorsConfig {

  @Bean
  FilterRegistrationBean<CorsFilter> corsFilter(@Value("${app.cors.allowed-origins:}") String origins) {
    List<String> allowed = Arrays.stream(origins.split(",")).map(String::trim).filter(s -> !s.isEmpty()).toList();
    CorsConfiguration cfg = new CorsConfiguration();
    cfg.setAllowedOrigins(allowed); // empty list = CORS effectively off (same-origin only)
    cfg.setAllowedMethods(List.of("GET", "POST", "PUT", "DELETE", "OPTIONS"));
    cfg.setAllowedHeaders(List.of("Authorization", "Content-Type", "X-Api-Key"));
    // Needed by the observability headers (references/observability.md); without it the browser hides them from JS.
    cfg.setExposedHeaders(List.of("X-Trace-Id", "X-Process-Definition-Key", "X-Process-Instance-Id", "X-Process-Active-Activities"));
    cfg.setAllowCredentials(false);
    cfg.setMaxAge(3600L);
    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/**", cfg);
    FilterRegistrationBean<CorsFilter> reg = new FilterRegistrationBean<>(new CorsFilter(source));
    reg.addUrlPatterns("/api/*", "/engine-rest/*"); // TEMPLATE: your API prefix(es)
    reg.setName("app-cors");
    reg.setOrder(Ordered.HIGHEST_PRECEDENCE); // before the engine-rest ProcessEngineAuthenticationFilter
    return reg;
  }
}
