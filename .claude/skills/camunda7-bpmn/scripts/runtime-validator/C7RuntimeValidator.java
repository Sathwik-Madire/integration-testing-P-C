// Runs generated Camunda 7 BPMN on a real embedded Camunda 7.24 engine (H2 in memory, Connect plugin, Groovy,
// camunda-platform-7-mail) against local stubs, and reports what every service task actually did.
// Start it through .claude/skills/camunda7-bpmn/scripts/validate_bpmn_camunda7.py, which resolves the classpath (pom.xml next to this file),
// points URLs / MAIL_CONFIG / credentials at the stubs and checks the report.
//
//   java -cp <classpath> C7RuntimeValidator.java --bpmn F --report OUT.json --http-port N --smtp-port N [--vars V.json]
//
// Per service task: start a process instance before the task (startBeforeActivity), execute its job
// (asyncBefore) or fetch-and-complete its external task, and record success or the error chain, the process
// variables afterwards, and the HTTP requests / SMTP messages the task produced.
// HTTP stub: 200 + JSON; path ending in /fail -> 500; /slow -> answers after 3 s; /redirect -> 302 to /landed;
// .../chat/completions -> an OpenAI-style answer whose content is a JSON object with one "sample-<field>" value
// per field of the request's response_format schema.
// Also: XSD validation of the file (schema_valid), and for a failed job: retry state, re-execution until the
// retries are exhausted, and the incident the engine raises (retry).
// Exit codes: 0 report written (check it) | 2 bad arguments | 3 deployment failed (report written)
import com.sun.net.httpserver.HttpServer;
import org.camunda.bpm.engine.ProcessEngine;
import org.camunda.bpm.engine.ProcessEngineConfiguration;
import org.camunda.bpm.engine.externaltask.LockedExternalTask;
import org.camunda.bpm.engine.history.HistoricVariableInstance;
import org.camunda.bpm.engine.impl.cfg.ProcessEngineConfigurationImpl;
import org.camunda.bpm.engine.impl.cfg.ProcessEnginePlugin;
import org.camunda.bpm.engine.repository.Deployment;
import org.camunda.bpm.engine.repository.ProcessDefinition;
import org.camunda.bpm.engine.runtime.Job;
import org.camunda.bpm.engine.runtime.ProcessInstance;
import org.camunda.bpm.model.bpmn.BpmnModelInstance;
import org.camunda.bpm.model.bpmn.instance.ServiceTask;
import org.camunda.connect.plugin.impl.ConnectProcessEnginePlugin;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.*;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.CopyOnWriteArrayList;

public class C7RuntimeValidator {
  static final List<Map<String, Object>> HTTP = new CopyOnWriteArrayList<>();
  static final List<Map<String, Object>> SMTP = new CopyOnWriteArrayList<>();
  static final ObjectMapper JSON = new ObjectMapper();

  public static void main(String[] args) throws Exception {
    Map<String, String> a = new HashMap<>();
    for (int i = 0; i + 1 < args.length; i += 2) a.put(args[i], args[i + 1]);
    if (!a.containsKey("--bpmn") || !a.containsKey("--report") || !a.containsKey("--http-port") || !a.containsKey("--smtp-port")) {
      System.err.println("usage: C7RuntimeValidator --bpmn F --report OUT.json --http-port N --smtp-port N [--vars V.json]");
      System.exit(2);
    }
    @SuppressWarnings("unchecked")
    Map<String, Object> vars = a.containsKey("--vars") ? JSON.readValue(new File(a.get("--vars")), Map.class) : new HashMap<>();
    startHttpStub(Integer.parseInt(a.get("--http-port")));
    startSmtpStub(Integer.parseInt(a.get("--smtp-port")));

    ProcessEngineConfigurationImpl cfg = (ProcessEngineConfigurationImpl) ProcessEngineConfiguration
        .createStandaloneInMemProcessEngineConfiguration()
        .setJdbcUrl("jdbc:h2:mem:c7validator;DB_CLOSE_DELAY=-1")
        .setJobExecutorActivate(false)
        .setHistory(ProcessEngineConfiguration.HISTORY_FULL);
    List<ProcessEnginePlugin> plugins = new ArrayList<>();
    plugins.add(new ConnectProcessEnginePlugin());
    cfg.setProcessEnginePlugins(plugins);
    ProcessEngine engine = cfg.buildProcessEngine();

    Map<String, Object> report = new LinkedHashMap<>();
    report.put("engine", ProcessEngine.class.getPackage().getImplementationVersion());
    report.put("connect_http_client", locate("org.camunda.connect.httpclient.impl.RequestConfigOption"));
    List<Map<String, Object>> tasks = new ArrayList<>();
    report.put("tasks", tasks);
    try {  // BPMN 2.0 + Camunda extension XSD validation, independent of what the engine's parser tolerates
      org.camunda.bpm.model.bpmn.Bpmn.validateModel(
          org.camunda.bpm.model.bpmn.Bpmn.readModelFromStream(Files.newInputStream(Path.of(a.get("--bpmn")))));
      report.put("schema_valid", true);
    } catch (Exception e) {
      report.put("schema_valid", false);
      report.put("schema_error", chain(e));
    }
    // Compile every Groovy script of the file (input and output mappings), including scripts a run never reaches
    // (e.g. output mappings of a request that fails).
    List<String> scriptErrors = new ArrayList<>();
    int scripts = 0;
    BpmnModelInstance parsed = org.camunda.bpm.model.bpmn.Bpmn.readModelFromStream(Files.newInputStream(Path.of(a.get("--bpmn"))));
    for (org.camunda.bpm.model.bpmn.instance.camunda.CamundaScript cs :
        parsed.getModelElementsByType(org.camunda.bpm.model.bpmn.instance.camunda.CamundaScript.class)) {
      if (!"groovy".equalsIgnoreCase(cs.getCamundaScriptFormat())) continue;
      scripts++;
      try {
        new groovy.lang.GroovyShell().parse(cs.getTextContent());
      } catch (Exception e) {
        org.camunda.bpm.model.xml.instance.ModelElementInstance p = cs.getParentElement();
        while (p != null && !(p instanceof ServiceTask)) p = p.getParentElement();
        String where = (p == null ? "?" : ((ServiceTask) p).getId()) + "/" + cs.getParentElement().getAttributeValue("name");
        scriptErrors.add(where + ": " + String.valueOf(e.getMessage()).replaceAll("\\s+", " "));
      }
    }
    report.put("groovy_scripts_compiled", scripts);
    report.put("groovy_script_errors", scriptErrors);
    String defId;
    BpmnModelInstance model;
    try {
      Deployment d = engine.getRepositoryService().createDeployment()
          .addInputStream("validate.bpmn", Files.newInputStream(Path.of(a.get("--bpmn")))).deploy();
      ProcessDefinition pd = engine.getRepositoryService().createProcessDefinitionQuery().deploymentId(d.getId()).singleResult();
      defId = pd.getId();
      model = engine.getRepositoryService().getBpmnModelInstance(defId);
      report.put("deployed", true);
    } catch (Exception e) {
      report.put("deployed", false);
      report.put("deploy_error", chain(e));
      write(a.get("--report"), report);
      engine.close();
      System.exit(3);
      return;
    }
    for (ServiceTask st : model.getModelElementsByType(ServiceTask.class)) {
      Map<String, Object> r = new LinkedHashMap<>();
      r.put("id", st.getId());
      r.put("name", st.getName());
      int h0 = HTTP.size(), s0 = SMTP.size();
      String pid = null;
      try {
        ProcessInstance pi = engine.getRuntimeService().createProcessInstanceById(defId)
            .startBeforeActivity(st.getId()).setVariables(vars).execute();
        pid = pi.getId();
        if ("external".equals(st.getCamundaType())) {
          r.put("kind", "external");
          List<LockedExternalTask> locked = engine.getExternalTaskService().fetchAndLock(1, "validator")
              .topic(st.getCamundaTopic(), 60000L).enableCustomObjectDeserialization().execute();
          if (locked.isEmpty()) throw new IllegalStateException("no external task for topic " + st.getCamundaTopic());
          LockedExternalTask lt = locked.get(0);
          r.put("topic", lt.getTopicName());
          r.put("worker_inputs", printable(lt.getVariables()));
          engine.getExternalTaskService().complete(lt.getId(), "validator");
        } else {
          r.put("kind", "job");
          Job job = engine.getManagementService().createJobQuery().processInstanceId(pid).singleResult();
          if (job == null) throw new IllegalStateException("no asynchronous job before " + st.getId() + " (camunda:asyncBefore missing?)");
          engine.getManagementService().executeJob(job.getId());
        }
        r.put("ok", true);
      } catch (Exception e) {
        r.put("ok", false);
        r.put("error", chain(e));
        if (pid != null && "job".equals(r.get("kind"))) r.put("retry", exhaustRetries(engine, pid));
      }
      if (pid != null) {
        Map<String, Object> out = new TreeMap<>();
        for (HistoricVariableInstance v : engine.getHistoryService().createHistoricVariableInstanceQuery().processInstanceId(pid).list())
          if (!vars.containsKey(v.getName()) || !Objects.equals(printable(vars.get(v.getName())), printable(v.getValue())))
            out.put(v.getName(), printable(v.getValue()));  // new or changed by the task
        r.put("variables_set", out);
        if (engine.getRuntimeService().createProcessInstanceQuery().processInstanceId(pid).count() > 0)
          engine.getRuntimeService().deleteProcessInstance(pid, "validated");
      }
      r.put("http", new ArrayList<>(HTTP.subList(h0, HTTP.size())));
      r.put("smtp", new ArrayList<>(SMTP.subList(s0, SMTP.size())));
      tasks.add(r);
    }
    write(a.get("--report"), report);
    engine.close();
    System.exit(0);
  }

  /** After a failed first attempt: record the retry state the engine set (camunda:failedJobRetryTimeCycle), then
   *  execute the job again until no retries are left, and record the incident the engine raises. */
  static Map<String, Object> exhaustRetries(ProcessEngine engine, String pid) {
    Map<String, Object> rt = new LinkedHashMap<>();
    List<Integer> retries = new ArrayList<>();
    int attempts = 1;
    for (int i = 0; i < 10; i++) {
      Job job = engine.getManagementService().createJobQuery().processInstanceId(pid).singleResult();
      if (job == null) break;
      retries.add(job.getRetries());
      if (i == 0 && job.getDuedate() != null)
        rt.put("next_attempt_in_seconds", Math.round((job.getDuedate().getTime() - System.currentTimeMillis()) / 1000.0));
      if (job.getRetries() <= 0) break;
      attempts++;
      try {
        engine.getManagementService().executeJob(job.getId());
      } catch (Exception e) {
        // expected: the same failure again
      }
    }
    rt.put("attempts", attempts);
    rt.put("retries_left_after_each_failure", retries);
    List<Map<String, Object>> inc = new ArrayList<>();
    for (org.camunda.bpm.engine.runtime.Incident i : engine.getRuntimeService().createIncidentQuery().processInstanceId(pid).list())
      inc.add(Map.of("type", i.getIncidentType(), "activity", String.valueOf(i.getActivityId()),
          "message", String.valueOf(i.getIncidentMessage())));
    rt.put("incidents", inc);
    return rt;
  }

  static String locate(String cls) {
    try {
      return Class.forName(cls).getProtectionDomain().getCodeSource().getLocation().getPath().replaceAll(".*/", "");
    } catch (Exception e) {
      return "not found: " + e;
    }
  }

  static Object printable(Object v) {
    if (v == null || v instanceof String || v instanceof Number || v instanceof Boolean) return v;
    if (v instanceof Map<?, ?> m) {
      Map<String, Object> o = new TreeMap<>();
      m.forEach((k, x) -> o.put(String.valueOf(k), printable(x)));
      return o;
    }
    if (v instanceof Collection<?> c) {
      List<Object> o = new ArrayList<>();
      c.forEach(x -> o.add(printable(x)));
      return o;
    }
    return String.valueOf(v);
  }

  static List<String> chain(Throwable e) {
    List<String> out = new ArrayList<>();
    for (Throwable t = e; t != null && out.size() < 8; t = t.getCause()) out.add(t.getClass().getSimpleName() + ": " + t.getMessage());
    return out;
  }

  static void write(String path, Object report) throws IOException {
    JSON.writerWithDefaultPrettyPrinter().writeValue(new File(path), report);
  }

  // ---------------------------------------------------------------- HTTP stub
  static void startHttpStub(int port) throws IOException {
    HttpServer s = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
    s.createContext("/", ex -> {
      byte[] in = ex.getRequestBody().readAllBytes();
      String body = new String(in, StandardCharsets.UTF_8);
      Map<String, Object> rec = new LinkedHashMap<>();
      rec.put("method", ex.getRequestMethod());
      rec.put("uri", ex.getRequestURI().toString());
      Map<String, String> h = new TreeMap<>();
      ex.getRequestHeaders().forEach((k, v) -> h.put(k.toLowerCase(), String.join(",", v)));
      h.keySet().removeAll(List.of("host", "connection", "user-agent", "accept-encoding", "content-length"));
      rec.put("headers", h);
      rec.put("body", body);
      HTTP.add(rec);
      int status = 200;
      String resp = "{\"ok\":true,\"echo\":" + JSON.writeValueAsString(ex.getRequestURI().getPath()) + "}";
      if (ex.getRequestURI().getPath().endsWith("/slow")) {  // longer than a 1 s timeout
        try { Thread.sleep(3000); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); }
      } else if (ex.getRequestURI().getPath().endsWith("/redirect")) {
        ex.getResponseHeaders().add("Location", "/landed");
        ex.sendResponseHeaders(302, -1);
        ex.close();
        return;
      }
      if (ex.getRequestURI().getPath().endsWith("/fail")) {
        status = 500;
        resp = "{\"error\":\"stub failure\"}";
      } else if (ex.getRequestURI().getPath().endsWith("/chat/completions")) {
        resp = chatAnswer(body);
      }
      byte[] out = resp.getBytes(StandardCharsets.UTF_8);
      ex.getResponseHeaders().add("Content-Type", "application/json");
      ex.sendResponseHeaders(status, out.length);
      ex.getResponseBody().write(out);
      ex.close();
    });
    s.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());  // a slow answer must not block later requests
    s.start();
  }

  @SuppressWarnings("unchecked")
  static String chatAnswer(String requestBody) throws IOException {
    Map<String, Object> answer = new LinkedHashMap<>();
    try {
      Map<String, Object> req = JSON.readValue(requestBody, Map.class);
      Map<String, Object> schema = (Map<String, Object>) ((Map<String, Object>) ((Map<String, Object>) req.get("response_format"))
          .get("json_schema")).get("schema");
      Map<String, Object> props = (Map<String, Object>) schema.get("properties");
      for (String f : props.keySet()) answer.put(f, "sample-" + f);
    } catch (Exception e) {
      answer.put("text", "sample answer");
    }
    Map<String, Object> msg = Map.of("role", "assistant", "content", JSON.writeValueAsString(answer));
    return JSON.writeValueAsString(Map.of("id", "stub", "object", "chat.completion",
        "choices", List.of(Map.of("index", 0, "message", msg, "finish_reason", "stop"))));
  }

  // ---------------------------------------------------------------- SMTP stub (enough of RFC 5321 for Jakarta Mail)
  static void startSmtpStub(int port) throws IOException {
    ServerSocket ss = new ServerSocket(port, 50, java.net.InetAddress.getByName("127.0.0.1"));
    Thread t = new Thread(() -> {
      while (true) {
        try (Socket c = ss.accept()) {
          BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8));
          Writer out = new OutputStreamWriter(c.getOutputStream(), StandardCharsets.UTF_8);
          Map<String, Object> rec = new LinkedHashMap<>();
          List<String> rcpt = new ArrayList<>();
          say(out, "220 stub ESMTP");
          String line;
          while ((line = in.readLine()) != null) {
            String u = line.toUpperCase(Locale.ROOT);
            if (u.startsWith("EHLO")) { out.write("250-stub\r\n250 8BITMIME\r\n"); out.flush(); }
            else if (u.startsWith("HELO")) say(out, "250 stub");
            else if (u.startsWith("MAIL FROM")) { rec.put("from", line.substring(10).trim()); say(out, "250 OK"); }
            else if (u.startsWith("RCPT TO")) { rcpt.add(line.substring(8).trim()); say(out, "250 OK"); }
            else if (u.equals("DATA")) {
              say(out, "354 end with .");
              StringBuilder data = new StringBuilder();
              while ((line = in.readLine()) != null && !line.equals(".")) data.append(line.startsWith("..") ? line.substring(1) : line).append("\n");
              rec.put("to", new ArrayList<>(rcpt));
              rec.put("data", data.toString());
              SMTP.add(new LinkedHashMap<>(rec));
              say(out, "250 OK queued");
            } else if (u.equals("QUIT")) { say(out, "221 bye"); break; }
            else if (u.equals("RSET") || u.equals("NOOP")) say(out, "250 OK");
            else say(out, "502 not implemented");
          }
        } catch (IOException e) {
          // next connection
        }
      }
    });
    t.setDaemon(true);
    t.start();
  }

  static void say(Writer out, String s) throws IOException {
    out.write(s + "\r\n");
    out.flush();
  }
}
