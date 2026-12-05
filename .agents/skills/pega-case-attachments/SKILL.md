---
name: pega-case-attachments
description: Adds Pega's default Case Attachments capability (Files, Notes, URLs, Correspondence, Rule-Attachment-Category RBAC, antivirus scan, and React UI panel) to every generated Camunda 7 or Camunda 8 Pega-migration application by default. Loaded in Stages 3-7 of pega-camunda7 and pega-camunda8.
license: Proprietary
compatibility: Java 21 + Spring Boot 3.4 + PostgreSQL (Flyway) + React + TypeScript + Tailwind. Supports both Camunda 7.24 and Camunda 8.9.
---

# Pega Case Attachments -> Camunda 7 / Camunda 8 (Default in Every Pega Migration)

Pega Platform provides a built-in **Case Attachments** utility on every case (`Data-WorkAttach-File`, `Data-WorkAttach-Note`, `Data-WorkAttach-URL`, `Data-WorkAttach-ECM`, `Link-Attachment`, `Rule-Attachment-Category`, and `Rule-Obj-Corr` audit copies). Because Pega cases carry attachments by default—even when a flow does not model an explicit attachment task—every Pega-origin application (`pega-camunda7` and `pega-camunda8`) **must include Case Attachments by default** across the database, backend API, and React Case Workspace UI.

## What to generate by stage

### Stages 5 & 6 — Database (`new-database`)
- Add a Flyway migration based on `assets/sql/V__case_attachments.sql`:
  - `attachment_categories` (seeded with `General` and `Correspondence`, plus any `Rule-Attachment-Category` rules from the Pega export/graph).
  - `case_attachments` (`id`, `case_id`, `process_instance_key`, `engine_type` = `CAMUNDA_7` | `CAMUNDA_8`, `attachment_type` = `FILE` | `NOTE` | `URL` | `CORRESPONDENCE`, `category_code`, `title`, `file_name`, `mime_type`, `size_bytes`, `storage_key`, `external_url`, `note_body`, `c8_document_id`, `uploaded_by`, `created_at`, `updated_at`, `deleted_at`).
- Never store raw binary streams in PostgreSQL or Camunda process variables; store only `storage_key` / `attachmentId` metadata.

### Stages 3 & 4 — Backend API & Storage (`new-api` / `camunda7-development`)
- Expose the engine-agnostic REST contract in the generated Spring Boot backend:
  - `GET /api/attachment-categories` & `POST /api/attachment-categories`
  - `GET /api/cases/{caseId}/attachments?type=&category=&q=`
  - `POST /api/cases/{caseId}/attachments/file` (multipart `file`, optional `title`, `categoryCode`, `processInstanceKey`, `engineType`)
  - `POST /api/cases/{caseId}/attachments/note`
  - `POST /api/cases/{caseId}/attachments/url`
  - `POST /api/cases/{caseId}/attachments/correspondence`
  - `GET /api/attachments/{id}/download?inline=true|false`
  - `DELETE /api/attachments/{id}` (soft-delete)
  - *(Camunda 8 only, optional)* `POST /api/attachments/{id}/sync-c8-document` to push a stored file to Camunda 8 `/v2/documents` when a C8 connector needs a Document Reference.
- **Binary storage:** Use a `BlobStorageService` abstraction (`s3` for AWS S3 / MinIO in production; `local` disk directory in dev). Declare any S3/storage env vars by NAME in `<slug>-required-env.json` per `.claude/standards/required-env.md`.
- **Antivirus scan:** Scan uploaded files before storing via `.claude/skills/orkest-core/scripts/av_scan.py` (honoring `ORKEST_AV=auto|required|off`; block infected uploads with HTTP `422`).
- **Category RBAC:** Enforce `allowedTypes`, `viewRoles`, `createRoles`, and `deleteRoles` from `attachment_categories`.
- **Correspondence archiving:** When a mail/correspondence worker sends an email (`Rule-Obj-Corr`), archive a copy via `POST /api/cases/{caseId}/attachments/correspondence` (or the backend service directly).

### Stage 7 — React Case Workspace UI (`new-react-app`)
- Copy and adapt `assets/react/CaseAttachmentsPanel.tsx`, `assets/react/attachmentsApi.ts`, and `assets/react/surveyjsAttachmentAdapter.ts` into the generated React app (`src/components/attachments/`).
- **Default Case Workspace placement:** Render `<CaseAttachmentsPanel caseId={caseId} processInstanceKey={processInstanceKey} engineType="CAMUNDA_8" /* or "CAMUNDA_7" */ />` on the **Case Workspace screen** (e.g., as an **Attachments** tab or collapsible side panel alongside the stage chevrons and active task form—respecting `new-react-app/references/case-workspace.md` one-login and theme-token rules).
- **SurveyJS forms (`pega-questionnaire-to-surveyjs`):** If the project has SurveyJS forms with `file` questions (`Attachment`, `Attachments`, `pxAttachContent`), call `attachSurveyJsHandlers(model, { caseId, processInstanceKey, engineType })` inside `QuestionnaireForm` so uploads persist to `/api/cases/{caseId}/attachments/file` and store only lightweight `attachmentId` values in process variables.

## Rules
- **Engine isolation:** Pass `engineType: "CAMUNDA_8"` in `pega-camunda8` builds and `engineType: "CAMUNDA_7"` in `pega-camunda7` builds; never include Camunda 8 `/v2/documents` sync code in a Camunda 7 project.
- **Theme tokens:** Style `CaseAttachmentsPanel` using the generated app's theme tokens (or `BRD/<slug>/organization/frontend/` tokens if supplied), never hardcoded brand colors.
- **Test-first:** Include backend MockMvc tests for upload/note/URL/download/soft-delete/category-RBAC and frontend Vitest tests for `CaseAttachmentsPanel` / `attachmentsApi`.
