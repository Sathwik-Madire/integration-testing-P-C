# Testing Examples

Replace the class, variable and error names with the approved BPMN and backend plan identifiers.

## Job worker unit test (no Spring, no cluster)

```java
class ReviewWorkerTest {

    private final ReviewService service = mock(ReviewService.class);
    private final ReviewWorker worker = new ReviewWorker(service);   // the @JobWorker class under test

    @Test
    void returnsExactlyTheOutputVariablesOfTheBpmn() {
        when(service.review("A-1")).thenReturn(new ReviewResult(true));

        Map<String, Object> out = worker.handle("A-1");              // typed @Variable arguments

        assertThat(out).containsOnlyKeys("approved").containsEntry("approved", true);
    }

    @Test
    void secondRunWithTheSameInputGivesTheSameOutcome() {          // a job can be retried
        when(service.review("A-1")).thenReturn(new ReviewResult(true));

        assertThat(worker.handle("A-1")).isEqualTo(worker.handle("A-1"));
    }
}
```

## Controller slice test

The generated `ProcessController` takes the shared `WebClient` bean; the slice mocks it, so the test proves validation and the error body without an engine.

```java
@WebMvcTest(ProcessController.class)
class ProcessControllerTest {

    @Autowired MockMvc mvc;
    @MockBean WebClient camundaRestClient;   // Boot 4: @MockitoBean (package moved: check the Spring Boot 4 docs)

    @Test
    void rejectsAProcessIdWithIllegalCharacters() throws Exception {
        mvc.perform(post("/api/process/start")
                .contentType(MediaType.APPLICATION_JSON)
                .content("""
                    {"processDefinitionId": "bad id!", "variables": {}}
                    """))
            .andExpect(status().isBadRequest())
            .andExpect(jsonPath("$.detail").value("The request is not valid."));

        verifyNoInteractions(camundaRestClient);
    }
}
```

On Spring Boot 4 an `@WebMvcTest` already provides MockMvc; a `@SpringBootTest` needs `@AutoConfigureMockMvc`.
