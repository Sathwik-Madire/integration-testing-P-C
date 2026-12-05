# Governance rules: 3. Operational Integrity

Part of the governance rule set (ids and priorities: `rules.json` of the plugin; workflow: [SKILL.md](../SKILL.md)).


| Rule | Priority | Description | Check | Fix |
|---|---|---|---|---|
| Mandatory Boundary Error | Critical | Every Service Task must have an attached Boundary Error Event. For an AI Agent sub-process the boundary may route to a recovery path (the next model provider) instead of an Error End Event. | Every service task has an error boundary event. Host: a `FAILED_MODEL_CALL` boundary whose path never reaches an end event. | Attach an Error Boundary Event → route to an Error End Event. For an AI Agent sub-process route `FAILED_MODEL_CALL` to the step that switches to the next provider. |
| Timeout Guardrail | High | Service/User Tasks must have a Timer Boundary Event to prevent process stalling. An AI Agent sub-process is bounded by its own call limits instead. | Every service and user task has a timer boundary event. Host (v1 and v2): `provider.<type>.timeouts.timeout` and `data.limits.maxModelCalls` are set. On a v1 host whose `zeebe:modelerTemplateVersion` is below 7, or below 13 for Vertex AI, the template has no timeout field and only `maxModelCalls` is required. | Attach a Timer Boundary Event (e.g. `PT1H`). On an AI Agent host set the provider timeout (e.g. `PT60S`) and `maxModelCalls`. |
| Safe Loop Counter | Critical | Sequential loops must have a max iteration variable or exit condition. | Every loop has a counter variable (`loopCounterVariables`: loopCount, waitCycles, providerIdx) written in the loop, used in a gateway condition, and a way out. | Add `multiInstanceLoopCharacteristics` with a completion condition, or a `loopCount` variable checked at the loop exit. |
| Message Correlation Key | High | Catching Message Events must have a defined Correlation Key (Subscription). | Every message receive task or catch event has a `zeebe:subscription correlationKey` (on the message or the event). | Add `<zeebe:subscription correlationKey="=orderId" />` inside the message event definition. |
| User Task Candidate Groups | High | User Tasks must not be assigned to individuals; they must use Candidate Groups. | Every user task has `candidateGroups` and no `assignee`. | Set Candidate Groups (e.g. `ops-team`) instead of a hardcoded assignee. |
