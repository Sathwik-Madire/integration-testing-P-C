---
name: kogito-user-tasks
license: Proprietary
description: |
  Models and operates Kogito (Apache KIE) user tasks: assignment, claim, complete, skip, release, REST API, timeouts, restarts. Use when adding, assigning or completing a user task or listing a person's tasks. Not for the rest of the process (use kogito-bpmn) or a task UI (use new-react-app).
---

# Kogito User Tasks

A user task pauses the process and waits for a person. The engine creates a task instance, tracks its owner and state, and resumes the process when the task is completed with its output data.

## Prerequisites

- A Kogito project with its runtime chosen (`new-kogito-app`); load only the matching reference: [references/quarkus.md](references/quarkus.md) or [references/spring-boot.md](references/spring-boot.md).
- The process model rules in `.claude/standards/kogito-bpmn.md`, in particular that **user task node ids are unique across the whole project**.

## Cross-References

- `kogito-bpmn`: timers, forks and the process around the task. `kogito-testing`: tests with the `UserTasks` API. `kogito-persistence`: what survives a restart.

## Model the task

A user task has a `TaskName` input (the name the API reports), a `Skippable` input, a `GroupId` input for groups, a `potentialOwner` for users, the task's own data as inputs, and its answer as outputs. Verified: Workbench on Kogito 10.2.0, both runtimes.

```xml
<bpmn2:itemDefinition id="_approvals_review_TaskNameInputXItem" structureRef="Object"/>     <!-- top level, one per input/output -->
<bpmn2:itemDefinition id="_approvals_review_orderInputXItem" structureRef="org.acme.wb.Order"/>
<bpmn2:itemDefinition id="_approvals_review_SkippableInputXItem" structureRef="Object"/>
<bpmn2:itemDefinition id="_approvals_review_GroupIdInputXItem" structureRef="Object"/>
<bpmn2:itemDefinition id="_approvals_review_ActorIdOutputXItem" structureRef="String"/>
<bpmn2:itemDefinition id="_approvals_review_approvedOutputXItem" structureRef="Boolean"/>

<bpmn2:userTask id="_approvals_review" name="Review order">
  <bpmn2:ioSpecification>
    <bpmn2:dataInput id="_approvals_review_TaskNameInputX" drools:dtype="Object" itemSubjectRef="_approvals_review_TaskNameInputXItem" name="TaskName"/>
    <bpmn2:dataInput id="_approvals_review_orderInputX" drools:dtype="org.acme.wb.Order" itemSubjectRef="_approvals_review_orderInputXItem" name="order"/>
    <bpmn2:dataInput id="_approvals_review_SkippableInputX" drools:dtype="Object" itemSubjectRef="_approvals_review_SkippableInputXItem" name="Skippable"/>
    <bpmn2:dataInput id="_approvals_review_GroupIdInputX" drools:dtype="Object" itemSubjectRef="_approvals_review_GroupIdInputXItem" name="GroupId"/>
    <bpmn2:dataOutput id="_approvals_review_ActorIdOutputX" drools:dtype="String" itemSubjectRef="_approvals_review_ActorIdOutputXItem" name="ActorId"/>
    <bpmn2:dataOutput id="_approvals_review_approvedOutputX" drools:dtype="Boolean" itemSubjectRef="_approvals_review_approvedOutputXItem" name="approved"/>
    <bpmn2:inputSet>
      <bpmn2:dataInputRefs>_approvals_review_TaskNameInputX</bpmn2:dataInputRefs>
      <bpmn2:dataInputRefs>_approvals_review_orderInputX</bpmn2:dataInputRefs>
      <bpmn2:dataInputRefs>_approvals_review_SkippableInputX</bpmn2:dataInputRefs>
      <bpmn2:dataInputRefs>_approvals_review_GroupIdInputX</bpmn2:dataInputRefs>
    </bpmn2:inputSet>
    <bpmn2:outputSet>
      <bpmn2:dataOutputRefs>_approvals_review_ActorIdOutputX</bpmn2:dataOutputRefs>
      <bpmn2:dataOutputRefs>_approvals_review_approvedOutputX</bpmn2:dataOutputRefs>
    </bpmn2:outputSet>
  </bpmn2:ioSpecification>
  <bpmn2:dataInputAssociation>                       <!-- literal values use assignment/from/to -->
    <bpmn2:targetRef>_approvals_review_TaskNameInputX</bpmn2:targetRef>
    <bpmn2:assignment>
      <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[reviewOrder]]></bpmn2:from>
      <bpmn2:to xsi:type="bpmn2:tFormalExpression">_approvals_review_TaskNameInputX</bpmn2:to>
    </bpmn2:assignment>
  </bpmn2:dataInputAssociation>
  <bpmn2:dataInputAssociation>                       <!-- process variables use sourceRef/targetRef -->
    <bpmn2:sourceRef>order</bpmn2:sourceRef>
    <bpmn2:targetRef>_approvals_review_orderInputX</bpmn2:targetRef>
  </bpmn2:dataInputAssociation>
  <bpmn2:dataInputAssociation>
    <bpmn2:targetRef>_approvals_review_SkippableInputX</bpmn2:targetRef>
    <bpmn2:assignment>
      <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[true]]></bpmn2:from>
      <bpmn2:to xsi:type="bpmn2:tFormalExpression">_approvals_review_SkippableInputX</bpmn2:to>
    </bpmn2:assignment>
  </bpmn2:dataInputAssociation>
  <bpmn2:dataInputAssociation>
    <bpmn2:targetRef>_approvals_review_GroupIdInputX</bpmn2:targetRef>
    <bpmn2:assignment>
      <bpmn2:from xsi:type="bpmn2:tFormalExpression"><![CDATA[managers]]></bpmn2:from>
      <bpmn2:to xsi:type="bpmn2:tFormalExpression">_approvals_review_GroupIdInputX</bpmn2:to>
    </bpmn2:assignment>
  </bpmn2:dataInputAssociation>
  <bpmn2:dataOutputAssociation>
    <bpmn2:sourceRef>_approvals_review_ActorIdOutputX</bpmn2:sourceRef>
    <bpmn2:targetRef>approver</bpmn2:targetRef>
  </bpmn2:dataOutputAssociation>
  <bpmn2:dataOutputAssociation>
    <bpmn2:sourceRef>_approvals_review_approvedOutputX</bpmn2:sourceRef>
    <bpmn2:targetRef>approved</bpmn2:targetRef>
  </bpmn2:dataOutputAssociation>
  <bpmn2:potentialOwner>
    <bpmn2:resourceAssignmentExpression>
      <bpmn2:formalExpression>manager</bpmn2:formalExpression>
    </bpmn2:resourceAssignmentExpression>
  </bpmn2:potentialOwner>
</bpmn2:userTask>
```

### Assignment

| Input | Meaning |
|---|---|
| `potentialOwner` / `ActorId` | Authorized users, comma-separated. The generated code stores a `potentialOwner` as the `ActorId` parameter. |
| `GroupId` | Authorized groups, comma-separated |
| `BusinessAdministratorId`, `BusinessAdministratorGroupId` | Administrators and administrator groups (documented) |
| `ExcludedOwnerId` | Users who must not work on the task, for example `#{lastactor}` (documented) |

All accept expressions such as `#{actor}`. Verified here: a single `potentialOwner`, and a `GroupId` alone. The administrator and excluded-owner inputs are documented but were not run.

**Initial state follows the assignment.** One potential owner puts the task straight into `Reserved` for that user. A group with no user (or several owners) leaves it `Ready` until someone claims it.

## Lifecycle and transitions (observed)

| State | Transitions available to an authorized user |
|---|---|
| `Ready` (group task, unclaimed) | `claim`, `skip`, `fail`, `reassign` |
| `Reserved` (has an owner) | `release`, `complete`, `skip`, `fail`, `reassign` |

`complete` on a `Ready` task is rejected (HTTP 500). Claim first. After `claim`, other members of the group get 403 on the task. Every verified task set `Skippable` to `true` and `skip` was offered; what `Skippable=false` does was not tested.

## REST API

Identity is passed as query parameters `user` and `group`; a caller who is not authorized for the task gets 403. Verified on both runtimes.

| Purpose | Call |
|---|---|
| A person's tasks | `GET /usertasks/instance?user=<u>&group=<g>` (each item has `id`, `userTaskId`, `taskName`, `status`, `potentialUsers`, `potentialGroups`, `actualOwner`, `inputs`, `outputs`, `processInfo`) |
| One task | `GET /usertasks/instance/{taskId}?user=<u>&group=<g>` |
| Allowed transitions | `GET /usertasks/instance/{taskId}/transition?user=<u>&group=<g>` |
| Claim | `POST /usertasks/instance/{taskId}/transition?user=<u>&group=<g>` with `{"transitionId":"claim"}` |
| Complete with data | same URL, `{"transitionId":"complete","data":{"approved":true}}` |
| Other resources | `/usertasks/instance/{taskId}/inputs`, `/outputs`, `/comments`, `/attachments` |
| Tasks of one process instance | `GET /<processId>/{id}/tasks?user=<u>&group=<g>` |

Completing the task resumes the process; the output `approved` is mapped to the process variable. The process-level endpoints from the documentation (`POST /<processId>/{id}/<taskName>/{taskId}/phases/{phase}`) also exist.

Query-parameter identity proves nothing about the caller. For real users put the application behind authentication and use the upstream security examples (`process-usertasks-with-security-quarkus`, `-springboot`) as the starting point; these were not run here.

## Timeouts and escalation

Attach an interrupting timer boundary event to the task and route it to an escalation path (`kogito-bpmn` catalog). Observed: when the timer fired the task left the user's list and the escalation ran.

## Restarts

By default user task instances are held in memory. With only a process persistence add-on (`kogito-persistence`) a process instance survives a restart, but `GET /usertasks/instance` returns **no tasks** afterwards (verified with both the filesystem and the JDBC add-on), while the process-level `GET /<processId>/{id}/tasks` still lists the task.

For a durable task list add the user task storage add-on to the JDBC setup (it needs a database such as the PostgreSQL you already run):

| | Add-on |
|---|---|
| Quarkus | `org.jbpm:jbpm-addons-quarkus-usertask-storage-jpa` |
| Spring Boot | `org.jbpm:jbpm-addons-springboot-usertask-storage-jpa`, plus component scanning and repository scanning for `org.jbpm.usertask.jpa.springboot` (`kogito-persistence`, Spring reference) |

Verified on both runtimes against PostgreSQL 17: a task created before a restart was listed afterwards (Quarkus) and listed, claimed and completed afterwards with the process continuing (Spring Boot). The add-on creates the `jbpm_user_tasks*` tables through Flyway. Without the Spring scanning settings the add-on is silently ignored and `jbpm_user_tasks` stays empty.

## Verify

1. Checker and build (`kogito-bpmn`), then start the app and `POST /<processId>`.
2. List the task as an authorized user, confirm a stranger gets 403, complete with data, and confirm the process continued.
3. Cover claim, complete and the timeout path in `kogito-testing`.

## References

- [references/quarkus.md](references/quarkus.md) and [references/spring-boot.md](references/spring-boot.md): injection, tests, add-ons per runtime.
