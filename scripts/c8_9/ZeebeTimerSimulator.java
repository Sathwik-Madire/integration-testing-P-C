// Simulates the timer start events of a BPMN file exactly as Zeebe 8.x schedules them, using Zeebe's own classes
// (zeebe-bpmn-model RepeatingInterval / Interval) and the Camunda FEEL engine with a fixed clock.
// Run through simulate_timers_c8_9.py (it supplies the jars of the chosen Camunda version).
//
//   java -cp <libs> ZeebeTimerSimulator.java FILE.bpmn --deploy-at 2026-03-01T00:00:00Z [--count 400]
//
// Engine semantics mirrored (zeebe engine TimerTriggerProcessor / RepeatingInterval, 8.9):
//   * deployment at D: a FEEL timeCycle expression is evaluated with now() = D; due0 = timer.getDueDate(D)
//     (a start in the past makes due0 = D: fires on deployment);
//   * after the timer triggers at due_k (simulated exactly at due_k): the expression is re-evaluated with
//     now() = due_k and the next due date is nextOccurrenceAfter(due_k, due_k, repetitions).getDueDate(due_k).
// Output: one JSON object per timer start event: id, expression, evaluated cycle, zone, occurrences [{instant, local}].
// Exit codes: 0 ok | 1 a timer could not be evaluated or parsed | 2 bad arguments
import io.camunda.zeebe.model.bpmn.Bpmn;
import io.camunda.zeebe.model.bpmn.BpmnModelInstance;
import io.camunda.zeebe.model.bpmn.instance.StartEvent;
import io.camunda.zeebe.model.bpmn.instance.TimeCycle;
import io.camunda.zeebe.model.bpmn.instance.TimerEventDefinition;
import io.camunda.zeebe.model.bpmn.util.time.RepeatingInterval;
import org.camunda.feel.FeelEngineClock;
import org.camunda.feel.api.EvaluationResult;
import org.camunda.feel.api.FeelEngineApi;
import org.camunda.feel.api.FeelEngineBuilder;
import com.fasterxml.jackson.databind.ObjectMapper;

import java.io.File;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.*;

public class ZeebeTimerSimulator {
  static Instant clockNow;

  public static void main(String[] args) throws Exception {
    if (args.length < 3 || !args[1].equals("--deploy-at")) {
      System.err.println("usage: ZeebeTimerSimulator FILE.bpmn --deploy-at <ISO instant> [--count N]");
      System.exit(2);
    }
    Instant deployAt = Instant.parse(args[2]);
    int count = args.length > 4 && args[3].equals("--count") ? Integer.parseInt(args[4]) : 400;
    FeelEngineClock clock = new FeelEngineClock() {
      @Override
      public ZonedDateTime getCurrentTime() {
        return ZonedDateTime.ofInstant(clockNow, ZoneId.systemDefault());
      }
    };
    FeelEngineApi feel = FeelEngineBuilder.forJava().withClock(clock).build();
    BpmnModelInstance m = Bpmn.readModelFromFile(new File(args[0]));
    List<Map<String, Object>> out = new ArrayList<>();
    int errors = 0;
    for (StartEvent se : m.getModelElementsByType(StartEvent.class)) {
      for (TimerEventDefinition td : se.getChildElementsByType(TimerEventDefinition.class)) {
        TimeCycle tc = td.getTimeCycle();
        if (tc == null) continue;
        String text = tc.getTextContent().trim();
        Map<String, Object> r = new LinkedHashMap<>();
        r.put("id", se.getId());
        r.put("expression", text);
        try {
          clockNow = deployAt;
          RepeatingInterval ri = evaluate(feel, text);
          r.put("cycle_at_deploy", ri.getInterval().getStart().map(Object::toString).orElse(null) + "/" + ri.getInterval());
          ZoneId zone = ri.getInterval().getStart().map(ZonedDateTime::getZone).orElse(ZoneId.systemDefault());
          r.put("zone", zone.getId());
          long due = ri.getDueDate(deployAt.toEpochMilli());
          List<Map<String, String>> occ = new ArrayList<>();
          for (int k = 0; k < count; k++) {
            Instant at = Instant.ofEpochMilli(due);
            occ.add(Map.of("instant", at.toString(), "local", ZonedDateTime.ofInstant(at, zone).toLocalDateTime().toString(),
                "weekday", ZonedDateTime.ofInstant(at, zone).getDayOfWeek().toString()));
            clockNow = at;  // the engine re-evaluates the timer expression when it reschedules
            RepeatingInterval again = evaluate(feel, text);
            RepeatingInterval next = again.nextOccurrenceAfter(due, due, RepeatingInterval.INFINITE);
            due = next.getDueDate(due);
          }
          r.put("occurrences", occ);
        } catch (Exception e) {
          errors++;
          r.put("error", e.getClass().getSimpleName() + ": " + e.getMessage());
        }
        out.add(r);
      }
    }
    System.out.println(new ObjectMapper().writerWithDefaultPrettyPrinter().writeValueAsString(out));
    System.exit(errors == 0 ? 0 : 1);
  }

  static RepeatingInterval evaluate(FeelEngineApi feel, String text) {
    String cycle = text;
    if (text.startsWith("=")) {
      EvaluationResult r = feel.evaluateExpression(text.substring(1), Map.of());
      if (r.isFailure()) throw new IllegalArgumentException("FEEL: " + r.failure().message());
      cycle = String.valueOf(r.result());
    }
    return RepeatingInterval.parse(cycle);
  }
}
