package com.acme.loan;

import org.camunda.bpm.spring.boot.starter.annotation.EnableProcessApplication;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;

/**
 * Loan origination process application. Deployment is driven by
 * {@code META-INF/processes.xml} because of {@link EnableProcessApplication}.
 */
@SpringBootApplication
@EnableProcessApplication("loan-origination")
public class LoanApplication {

  public static void main(String... args) {
    SpringApplication.run(LoanApplication.class, args);
  }
}
