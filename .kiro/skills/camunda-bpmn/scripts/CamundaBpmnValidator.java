// Validates generated BPMN with Camunda's own libraries. Run through validate_bpmn_camunda.py, which downloads
// the jars for the chosen Camunda version and builds the classpath:
//   java -cp "<libs>/*" CamundaBpmnValidator.java [--verbose] [--strict] [--vars VARS.json] FILE.bpmn...
//
// 1. Reads each file with the Zeebe BPMN model (XSD + zeebe extension schema) and runs
//    ZeebeDesignTimeValidators (the checks Zeebe applies on deployment: task definitions, io mappings, ...).
// 2. Parses and evaluates every FEEL expression of every service task (zeebe:input sources starting with '='
//    and task headers whose value starts with '=', e.g. resultExpression) with the Camunda FEEL engine, using
//    the sample variables from --vars (missing variables evaluate to null, as in Zeebe). Suppressed FEEL failures
//    (unknown function, type mismatch: the result silently becomes null) are FEEL WARNINGs; --strict makes them errors.
// Exit codes: 0 valid | 1 BPMN or FEEL errors | 2 bad arguments or unreadable file
import io.camunda.zeebe.model.bpmn.Bpmn;
import io.camunda.zeebe.model.bpmn.BpmnModelInstance;
import io.camunda.zeebe.model.bpmn.instance.ServiceTask;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeHeader;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeInput;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeIoMapping;
import io.camunda.zeebe.model.bpmn.instance.zeebe.ZeebeTaskHeaders;
import io.camunda.zeebe.model.bpmn.validation.zeebe.ZeebeDesignTimeValidators;
import org.camunda.bpm.model.xml.validation.ValidationResult;
import org.camunda.feel.api.EvaluationFailure;
import org.camunda.feel.api.EvaluationResult;
import org.camunda.feel.api.FeelEngineApi;
import org.camunda.feel.api.FeelEngineBuilder;
import com.fasterxml.jackson.databind.ObjectMapper;
import scala.jdk.javaapi.CollectionConverters;

import java.io.File;
import java.util.*;

public class CamundaBpmnValidator {
  public static void main(String[] args) throws Exception {
    boolean verbose = false, strict = false;
    Map<String, Object> vars = new HashMap<>();
    List<File> files = new ArrayList<>();
    for (int i = 0; i < args.length; i++) {
      if (args[i].equals("--verbose")) verbose = true;
      else if (args[i].equals("--strict")) strict = true;
      else if (args[i].equals("--vars") && i + 1 < args.length) {
        @SuppressWarnings("unchecked")
        Map<String, Object> m = new ObjectMapper().readValue(new File(args[++i]), Map.class);
        vars.putAll(m);
      } else files.add(new File(args[i]));
    }
    if (files.isEmpty()) {
      System.err.println("usage: CamundaBpmnValidator [--verbose] [--strict] [--vars VARS.json] FILE.bpmn...");
      System.exit(2);
    }
    FeelEngineApi feel = FeelEngineBuilder.forJava().build();
    int totalErrors = 0;
    for (File f : files) {
      if (!f.isFile()) { System.err.println("error: not a file: " + f); System.exit(2); }
      int errors = 0, warnings = 0, feelChecked = 0, missingVars = 0;
      BpmnModelInstance m;
      try {
        m = Bpmn.readModelFromFile(f);
      } catch (Exception e) {
        System.out.println(f + ": BPMN ERROR (schema): " + e.getMessage());
        totalErrors++;
        continue;
      }
      for (var e : m.validate(ZeebeDesignTimeValidators.VALIDATORS).getResults().entrySet())
        for (ValidationResult r : e.getValue()) {
          boolean err = r.getType().name().equals("ERROR");
          if (err) errors++; else warnings++;
          System.out.println(f.getName() + ": BPMN " + r.getType() + " " + r.getElement() + ": " + r.getMessage());
        }
      Collection<ServiceTask> tasks = m.getModelElementsByType(ServiceTask.class);
      for (ServiceTask t : tasks) {
        List<String[]> exprs = new ArrayList<>();
        ZeebeIoMapping io = t.getSingleExtensionElement(ZeebeIoMapping.class);
        if (io != null)
          for (ZeebeInput in : io.getInputs())
            if (in.getSource() != null && in.getSource().startsWith("="))
              exprs.add(new String[]{"input " + in.getTarget(), in.getSource().substring(1)});
        ZeebeTaskHeaders th = t.getSingleExtensionElement(ZeebeTaskHeaders.class);
        if (th != null)
          for (ZeebeHeader h : th.getHeaders())
            if (h.getValue() != null && h.getValue().startsWith("="))
              exprs.add(new String[]{"header " + h.getKey(), h.getValue().substring(1)});
        for (String[] e : exprs) {
          feelChecked++;
          EvaluationResult r = feel.evaluateExpression(e[1], vars);
          if (r.isFailure()) {
            errors++;
            System.out.println(f.getName() + ": FEEL ERROR " + t.getId() + " " + e[0] + ": " + r.failure().message());
            continue;
          }
          // Since FEEL 1.17 invalid operations (unknown function, type mismatch, missing variable) yield null and
          // are recorded as suppressed failures; Zeebe does the same at runtime, so report them.
          for (EvaluationFailure sf : CollectionConverters.asJava(r.suppressedFailures())) {
            String type = String.valueOf(sf.failureType());
            if (type.contains("NO_VARIABLE_FOUND") || type.contains("NO_CONTEXT_ENTRY_FOUND")) {
              missingVars++;  // expected when the sample variables do not cover every name
              if (verbose) System.out.println(f.getName() + ": FEEL note " + t.getId() + " " + e[0] + ": " + sf.failureMessage());
            } else {
              warnings++;
              if (strict) errors++;
              System.out.println(f.getName() + ": FEEL WARNING " + t.getId() + " " + e[0] + ": " + type + ": " + sf.failureMessage());
            }
          }
          if (verbose) {
            String v = String.valueOf(r.result());
            System.out.println(f.getName() + ": FEEL ok " + t.getId() + " " + e[0] + " -> "
                + (v.length() > 160 ? v.substring(0, 160) + "..." : v));
          }
        }
      }
      System.out.println(f.getName() + ": service_tasks=" + tasks.size() + " feel_checked=" + feelChecked
          + " errors=" + errors + " warnings=" + warnings + " unbound_variables=" + missingVars);
      totalErrors += errors;
    }
    System.exit(totalErrors == 0 ? 0 : 1);
  }
}
