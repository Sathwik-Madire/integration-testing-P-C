package com.acme.loan;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.io.InputStream;
import org.camunda.bpm.dmn.engine.DmnDecision;
import org.camunda.bpm.dmn.engine.DmnDecisionRuleResult;
import org.camunda.bpm.dmn.engine.DmnDecisionTableResult;
import org.camunda.bpm.dmn.engine.DmnEngine;
import org.camunda.bpm.dmn.engine.DmnEngineConfiguration;
import org.camunda.bpm.engine.variable.VariableMap;
import org.camunda.bpm.engine.variable.Variables;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/** Unit test of loan-risk.dmn with a standalone DMN engine (no process engine). */
class LoanRiskDecisionTest {

  private static DmnEngine dmnEngine;
  private static DmnDecision decision;

  @BeforeAll
  static void parseDecision() throws IOException {
    dmnEngine = DmnEngineConfiguration.createDefaultDmnEngineConfiguration().buildEngine();
    try (InputStream dmn = LoanRiskDecisionTest.class.getResourceAsStream("/loan-risk.dmn")) {
      decision = dmnEngine.parseDecision("loan-risk", dmn);
    }
  }

  private static DmnDecisionRuleResult evaluate(boolean fraud, int score, long amount) {
    VariableMap variables = Variables.createVariables()
        .putValue("fraudSuspected", fraud)
        .putValue("creditScore", score)
        .putValue("loanAmount", amount);
    DmnDecisionTableResult result = dmnEngine.evaluateDecisionTable(decision, variables);
    return result.getSingleResult();
  }

  @Test
  void goodScoreSmallAmountIsLowRisk() {
    DmnDecisionRuleResult rule = evaluate(false, 720, 25_000L);
    String riskLevel = rule.getEntry("riskLevel");
    Double maxRate = rule.getEntry("maxInterestRate");
    assertThat(riskLevel).isEqualTo("LOW");
    assertThat(maxRate).isEqualTo(4.2);
  }

  @Test
  void fairScoreLargeAmountIsHighRisk() {
    String riskLevel = evaluate(false, 600, 80_000L).getEntry("riskLevel");
    assertThat(riskLevel).isEqualTo("HIGH");
  }

  @Test
  void fairScoreSmallAmountIsMediumRisk() {
    DmnDecisionRuleResult rule = evaluate(false, 650, 20_000L);
    String riskLevel = rule.getEntry("riskLevel");
    assertThat(riskLevel).isEqualTo("MEDIUM");
  }

  @Test
  void fraudAlwaysWins() {
    String riskLevel = evaluate(true, 820, 5_000L).getEntry("riskLevel");
    assertThat(riskLevel).isEqualTo("HIGH");
  }
}
