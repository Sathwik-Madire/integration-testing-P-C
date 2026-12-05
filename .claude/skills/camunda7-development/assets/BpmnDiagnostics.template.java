package org.acme.web; // TEMPLATE: set your package, process key and the "request" body type (see references/observability.md)

import com.acme.leave.domain.LeaveRequest;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.camunda.bpm.engine.RepositoryService;
import org.camunda.bpm.engine.RuntimeService;
import org.camunda.bpm.engine.repository.ProcessDefinition;
import org.camunda.bpm.model.bpmn.instance.ServiceTask;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.ApplicationContext;
import org.springframework.core.MethodParameter;
import org.springframework.http.MediaType;
import org.springframework.http.converter.HttpMessageConverter;
import org.springframework.http.server.ServerHttpRequest;
import org.springframework.http.server.ServerHttpResponse;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.servlet.mvc.method.annotation.ResponseBodyAdvice;

/**
 * Makes the API <-> BPMN connection visible in the browser.
 *
 * <ul>
 *   <li>Every /api response gets {@code X-Trace-Id} (also logged server side).</li>
 *   <li>Responses that carry a leave request add {@code X-Process-*} headers: definition key, instance id and
 *       the activities the token is currently waiting at - readable in Chrome DevTools > Network > Headers.</li>
 *   <li>{@code GET /api/diagnostics/bpmn} proves the wiring: deployed definition, and that every
 *       {@code camunda:delegateExpression} bean in the model resolves.</li>
 * </ul>
 */
@RestController
@RequestMapping("/api/diagnostics")
@RestControllerAdvice(basePackageClasses = BpmnDiagnostics.class)
public class BpmnDiagnostics implements ResponseBodyAdvice<Object> {
  private static final Logger log = LoggerFactory.getLogger("bpmn.trace");
  private static final String KEY = "your-process-key";

  private final RuntimeService runtime;
  private final RepositoryService repo;
  private final ApplicationContext ctx;

  public BpmnDiagnostics(RuntimeService runtime, RepositoryService repo, ApplicationContext ctx) {
    this.runtime = runtime;
    this.repo = repo;
    this.ctx = ctx;
  }

  @GetMapping("/bpmn")
  public Map<String, Object> bpmn() {
    Map<String, Object> out = new LinkedHashMap<>();
    ProcessDefinition def = repo.createProcessDefinitionQuery().processDefinitionKey(KEY).latestVersion().singleResult();
    out.put("engine", "up");
    if (def == null) {
      out.put("deployed", false);
      out.put("ok", false);
      return out;
    }
    out.put("deployed", true);
    out.put("definition", Map.of("key", def.getKey(), "version", def.getVersion(), "id", def.getId(), "deploymentId", def.getDeploymentId()));
    List<Map<String, Object>> beans = new ArrayList<>();
    boolean ok = true;
    for (ServiceTask t : repo.getBpmnModelInstance(def.getId()).getModelElementsByType(ServiceTask.class)) {
      String expr = t.getCamundaDelegateExpression();
      if (expr == null) continue;
      String bean = expr.replaceAll("^\\$\\{|}$", "");
      boolean found = ctx.containsBean(bean);
      ok &= found;
      beans.add(Map.of("task", t.getId(), "delegateExpression", expr, "beanResolved", found));
    }
    out.put("delegates", beans);
    out.put("activeInstances", runtime.createProcessInstanceQuery().processDefinitionKey(KEY).active().count());
    out.put("ok", ok);
    log.info("diagnostics definition={} v{} delegates={} ok={}", def.getKey(), def.getVersion(), beans.size(), ok);
    return out;
  }

  // ---- response headers ----
  @Override
  public boolean supports(MethodParameter returnType, Class<? extends HttpMessageConverter<?>> converterType) {
    return true;
  }

  @Override
  public Object beforeBodyWrite(Object body, MethodParameter rt, MediaType mt, Class<? extends HttpMessageConverter<?>> c,
      ServerHttpRequest req, ServerHttpResponse res) {
    String trace = UUID.randomUUID().toString().substring(0, 8);
    res.getHeaders().set("X-Trace-Id", trace);
    String pi = processInstanceId(body);
    if (pi != null) {
      List<String> active = runtime.createProcessInstanceQuery().processInstanceId(pi).active().count() > 0
          ? runtime.getActiveActivityIds(pi) : List.of();
      res.getHeaders().set("X-Process-Definition-Key", KEY);
      res.getHeaders().set("X-Process-Instance-Id", pi);
      res.getHeaders().set("X-Process-Active-Activities", active.isEmpty() ? "(ended)" : String.join(",", active));
      log.info("trace={} {} {} instance={} at={}", trace, req.getMethod(), req.getURI().getPath(), pi, active);
    } else {
      log.info("trace={} {} {}", trace, req.getMethod(), req.getURI().getPath());
    }
    return body;
  }

  private static String processInstanceId(Object body) {
    if (body instanceof LeaveRequest r) return r.processInstanceId;
    if (body instanceof Map<?, ?> m && m.get("request") instanceof LeaveRequest r) return r.processInstanceId;
    return null;
  }
}
