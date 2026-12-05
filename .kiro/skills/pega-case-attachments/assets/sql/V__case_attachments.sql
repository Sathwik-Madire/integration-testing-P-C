-- Migrated Pega Rule-Attachment-Category definitions
CREATE TABLE IF NOT EXISTS attachment_categories (
    code               VARCHAR(128) PRIMARY KEY,
    display_name       VARCHAR(255) NOT NULL,
    description        TEXT,
    allowed_types      VARCHAR(128) NOT NULL DEFAULT 'FILE,NOTE,URL,CORRESPONDENCE',
    view_roles         VARCHAR(512) NOT NULL DEFAULT '',
    create_roles       VARCHAR(512) NOT NULL DEFAULT '',
    delete_roles       VARCHAR(512) NOT NULL DEFAULT '',
    created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Migrated Pega Link-Attachment + Data-WorkAttach-* records (engine-agnostic for C7 & C8)
CREATE TABLE IF NOT EXISTS case_attachments (
    id                   UUID         PRIMARY KEY,
    case_id              VARCHAR(128) NOT NULL,
    process_instance_key VARCHAR(128),
    engine_type          VARCHAR(16)  NOT NULL,
    attachment_type      VARCHAR(32)  NOT NULL,
    category_code        VARCHAR(128) NOT NULL REFERENCES attachment_categories(code),
    title                VARCHAR(512) NOT NULL,
    file_name            VARCHAR(512),
    mime_type            VARCHAR(255),
    size_bytes           BIGINT,
    storage_key          VARCHAR(1024),
    external_url         VARCHAR(2048),
    note_body            TEXT,
    c8_document_id       VARCHAR(255),
    c8_document_endpoint VARCHAR(1024),
    uploaded_by          VARCHAR(255) NOT NULL,
    created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    deleted_at           TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_case_attachments_case_active
    ON case_attachments (case_id, created_at DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_case_attachments_proc_inst
    ON case_attachments (process_instance_key)
    WHERE deleted_at IS NULL AND process_instance_key IS NOT NULL;

INSERT INTO attachment_categories (code, display_name, description, allowed_types, view_roles, create_roles, delete_roles)
VALUES
    ('General', 'General', 'Default case attachment category', 'FILE,NOTE,URL,CORRESPONDENCE', '', '', ''),
    ('Correspondence', 'Correspondence', 'Archived outbound/inbound case correspondence', 'CORRESPONDENCE,FILE', '', '', '')
ON CONFLICT (code) DO NOTHING;
