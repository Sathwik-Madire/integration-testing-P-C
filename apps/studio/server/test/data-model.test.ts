import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { parseDdl } from '../src/data-model.js';
import { readDataModel } from '../src/data-model.js';
import { Runner } from '../src/runner.js';
import { claudeSettings, fakeSpawn, makeEnv, type TestEnv, TEST_HOST } from './helpers.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-model-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function put(rel: string, content: string) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const MIG = 'backend/src/main/resources/db/migration';
const table = (model: ReturnType<typeof readDataModel>, name: string) => model.tables.find((t) => t.name === name)!;

describe('parseDdl', () => {
  it('reads columns, inline and table-level keys, foreign keys, unique and indexes', () => {
    const { tables } = parseDdl(`
      -- the customers
      CREATE TABLE customers (
        id UUID PRIMARY KEY,
        email VARCHAR(200) NOT NULL UNIQUE,
        note TEXT /* free text */
      );
      CREATE TABLE orders (
        id BIGINT NOT NULL,
        customer_id UUID NOT NULL REFERENCES customers (id),
        total NUMERIC(12, 2) NOT NULL DEFAULT 0,
        PRIMARY KEY (id)
      );
      CREATE UNIQUE INDEX idx_orders_customer ON orders (customer_id, id);
    `);
    expect(tables.map((t) => t.name)).toEqual(['customers', 'orders']);
    const customers = tables[0];
    expect(customers.columns).toEqual([
      { name: 'id', type: 'UUID', primaryKey: true, nullable: false },
      { name: 'email', type: 'VARCHAR(200)', primaryKey: false, nullable: false },
      { name: 'note', type: 'TEXT', primaryKey: false, nullable: true },
    ]);
    const orders = tables[1];
    expect(orders.columns.find((c) => c.name === 'id')).toMatchObject({ primaryKey: true, nullable: false });
    expect(orders.columns.find((c) => c.name === 'customer_id')).toMatchObject({ references: { table: 'customers', column: 'id' }, nullable: false });
    expect(orders.columns.find((c) => c.name === 'total')?.type).toBe('NUMERIC(12, 2)');
    expect(orders.indexes).toEqual(['unique idx_orders_customer (customer_id, id)']);
    expect(orders.partial).toBeUndefined();
  });

  it('reads quoted, backtick, bracket and schema-qualified identifiers', () => {
    const { tables } = parseDdl('CREATE TABLE IF NOT EXISTS "public"."Order Items" ("Item Id" int, `qty` int, [unit price] decimal(5,2));');
    expect(tables[0].name).toBe('Order Items');
    expect(tables[0].columns.map((c) => c.name)).toEqual(['Item Id', 'qty', 'unit price']);
    expect(tables[0].partial).toBeUndefined();
  });

  it('reads composite primary and foreign keys, naming the target key when it is left out', () => {
    const { tables } = parseDdl(`
      CREATE TABLE a (x INT, y INT, PRIMARY KEY (x, y));
      CREATE TABLE b (
        id INT PRIMARY KEY, ax INT, ay INT,
        CONSTRAINT fk_b_a FOREIGN KEY (ax, ay) REFERENCES a
      );
    `);
    expect(tables[0].columns.map((c) => c.primaryKey)).toEqual([true, true]);
    const b = tables[1];
    expect(b.columns.find((c) => c.name === 'ax')?.references).toEqual({ table: 'a', column: 'x' });
    expect(b.columns.find((c) => c.name === 'ay')?.references).toEqual({ table: 'a', column: 'y' });
  });

  it('applies ALTER TABLE in order and DROP TABLE', () => {
    const { tables } = parseDdl(`
      CREATE TABLE p (id INT PRIMARY KEY);
      CREATE TABLE c (id INT PRIMARY KEY, p_id INT);
      ALTER TABLE c ADD COLUMN created_at TIMESTAMP WITH TIME ZONE NOT NULL;
      ALTER TABLE c ADD CONSTRAINT fk_c_p FOREIGN KEY (p_id) REFERENCES p (id);
      ALTER TABLE ONLY c ADD PRIMARY KEY (id);
      ALTER TABLE c DROP COLUMN created_at;
      CREATE TABLE gone (id INT);
      DROP TABLE gone;
    `);
    expect(tables.map((t) => t.name)).toEqual(['p', 'c']);
    expect(tables[1].columns.map((c) => c.name)).toEqual(['id', 'p_id']);
    expect(tables[1].columns[1].references).toEqual({ table: 'p', column: 'id' });
  });

  it('keeps the table, flags it partial and ignores what it does not know', () => {
    const { tables } = parseDdl(`
      CREATE OR REPLACE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;
      GRANT ALL ON x TO y;
      CREATE TABLE weird (id INT, ???, name TEXT);
      CREATE TABLE copy AS SELECT * FROM weird;
      CREATE TABLE cut (id INT, name VARCHAR(
    `);
    expect(tables.map((t) => t.name)).toEqual(['weird', 'copy', 'cut']);
    expect(tables.every((t) => t.partial === true)).toBe(true);
    expect(tables[0].columns.map((c) => c.name)).toEqual(['id', 'name']);
  });

  it('does not split a statement on a semicolon inside a string', () => {
    const { tables } = parseDdl("CREATE TABLE t (id INT, label TEXT DEFAULT 'a;b'); CREATE TABLE u (id INT);");
    expect(tables.map((t) => t.name)).toEqual(['t', 'u']);
    expect(tables[0].partial).toBeUndefined();
  });
});

describe('readDataModel: no database', () => {
  it('says none and lists the process variables from the backend plan table', () => {
    put('docs/p-backend-plan-v1.md', [
      '# Plan', '',
      '| Process element | Task type | Worker / class | Reads | Writes | Errors |',
      '|---|---|---|---|---|---|',
      '| Assign ticket | assign-ticket | AssignTicketWorker | ticket, category | assignmentStatus (ASSIGNED), assignedTeam | none |',
      '| Log triage / Log assignment | log | AuditLogWorker | header auditEvents; ticket, assignmentStatus | none | none |',
    ].join('\n'));
    const model = readDataModel(dir, 'p');
    expect(model.source).toBe('none');
    expect(model.tables).toEqual([]);
    expect(model.variables).toEqual([
      { name: 'ticket', writtenBy: [], readBy: ['Assign ticket', 'Log triage', 'Log assignment'] },
      { name: 'category', writtenBy: [], readBy: ['Assign ticket'] },
      { name: 'assignmentStatus', writtenBy: ['Assign ticket'], readBy: ['Log triage', 'Log assignment'] },
      { name: 'assignedTeam', writtenBy: ['Assign ticket'], readBy: [] },
    ]);
  });

  it('has no variables when there is no plan or no such table', () => {
    expect(readDataModel(dir, 'p').variables).toEqual([]);
    put('docs/p-backend-plan-v1.md', '| a | b |\n|---|---|\n| 1 | 2 |');
    expect(readDataModel(dir, 'p').variables).toEqual([]);
  });
});

describe('readDataModel: design document', () => {
  const doc = [
    '# Database design', '', 'Some words.', '',
    '```sql', 'CREATE TABLE tickets (id UUID PRIMARY KEY, title TEXT NOT NULL);', '```', '',
    '```sql', 'CREATE TABLE ticket_events (id UUID PRIMARY KEY, ticket_id UUID REFERENCES tickets(id));', '```',
    '```json', '{"not":"sql"}', '```',
  ].join('\n');

  it('reads the fenced sql blocks of the newest design document', () => {
    put('docs/p-db-design-v1.md', '```sql\nCREATE TABLE old (id INT);\n```');
    put('docs/p-db-design-v2.md', doc);
    const model = readDataModel(dir, 'p');
    expect(model.source).toBe('design');
    expect(model.tables.map((t) => t.name)).toEqual(['tickets', 'ticket_events']);
    expect(table(model, 'ticket_events').columns[1].references).toEqual({ table: 'tickets', column: 'id' });
    expect(table(model, 'tickets').file).toBe('docs/p-db-design-v2.md');
  });

  it('falls back to the draft kept with the pipeline state', () => {
    put('.agents/artifacts/db-design/p-db-design-v1.md', doc);
    expect(readDataModel(dir, 'p').tables).toHaveLength(2);
  });

  it('says design (no tables) is none when the document holds no sql', () => {
    put('docs/p-db-design-v1.md', '# Design\nTables are described in words only.');
    expect(readDataModel(dir, 'p').source).toBe('none');
  });
});

describe('readDataModel: migrations', () => {
  it('reads Flyway migrations in version order, not file order', () => {
    put(`${MIG}/V10__later.sql`, 'ALTER TABLE tickets ADD COLUMN closed_at TIMESTAMP;');
    put(`${MIG}/V2__index.sql`, 'CREATE INDEX idx_t_title ON tickets (title);');
    put(`${MIG}/V1__create.sql`, 'CREATE TABLE tickets (id UUID PRIMARY KEY, title TEXT);\nCREATE TABLE notes (id INT PRIMARY KEY, ticket_id UUID, FOREIGN KEY (ticket_id) REFERENCES tickets (id));');
    const model = readDataModel(dir, 'p');
    expect(model.source).toBe('migrations');
    expect(model.migrations).toEqual([
      { file: `${MIG}/V1__create.sql`, order: 1, tables: ['tickets', 'notes'] },
      { file: `${MIG}/V2__index.sql`, order: 2, tables: [] },
      { file: `${MIG}/V10__later.sql`, order: 3, tables: [] },
    ]);
    expect(table(model, 'tickets').columns.map((c) => c.name)).toEqual(['id', 'title', 'closed_at']);
    expect(table(model, 'tickets').indexes).toEqual(['idx_t_title (title)']);
    expect(table(model, 'tickets').file).toBe(`${MIG}/V1__create.sql`);
    expect(table(model, 'notes').columns[1].references).toEqual({ table: 'tickets', column: 'id' });
  });

  it('finds db/migration, migrations and Prisma migrations, and reads schema.prisma models', () => {
    put('db/migration/V1__a.sql', 'CREATE TABLE a (id INT PRIMARY KEY);');
    put('migrations/002_b.sql', 'CREATE TABLE b (id INT PRIMARY KEY);');
    put('prisma/migrations/20240101000000_init/migration.sql', 'CREATE TABLE "c" ("id" TEXT NOT NULL, CONSTRAINT "c_pkey" PRIMARY KEY ("id"));');
    put('prisma/schema.prisma', [
      'model User {', '  id Int @id @default(autoincrement())', '  email String @unique', '  posts Post[]', '}',
      'model Post {', '  id Int @id', '  title String?', '  authorId Int', '  author User @relation(fields: [authorId], references: [id])', '  @@map("posts")', '  @@index([authorId])', '}',
    ].join('\n'));
    const model = readDataModel(dir, 'p');
    expect(model.migrations.map((m) => m.file)).toEqual(['db/migration/V1__a.sql', 'migrations/002_b.sql', 'prisma/migrations/20240101000000_init/migration.sql']);
    expect(model.tables.map((t) => t.name).sort()).toEqual(['User', 'a', 'b', 'c', 'posts']);
    const posts = table(model, 'posts');
    expect(posts.columns.map((c) => c.name)).toEqual(['id', 'title', 'authorId']);
    expect(posts.columns[1].nullable).toBe(true);
    expect(posts.columns[2].references).toEqual({ table: 'User', column: 'id' });
    expect(posts.indexes).toEqual(['(authorId)']);
    expect(table(model, 'c').columns[0]).toMatchObject({ primaryKey: true, nullable: false });
  });

  it('ignores ignored folders and files over 1 MB, and says it left something out', () => {
    put('backend/target/classes/db/migration/V1__x.sql', 'CREATE TABLE ghost (id INT);');
    put(`${MIG}/V1__big.sql`, `CREATE TABLE big (id INT);\n-- ${'x'.repeat(1024 * 1024 + 10)}`);
    put(`${MIG}/V2__ok.sql`, 'CREATE TABLE ok (id INT);');
    const model = readDataModel(dir, 'p');
    expect(model.tables.map((t) => t.name)).toEqual(['ok']);
    expect(model.truncated).toBe(true);
  });

  it('keeps at most 200 tables and 100 migrations', () => {
    for (let i = 1; i <= 105; i += 1) put(`${MIG}/V${i}__t.sql`, `CREATE TABLE t${i} (id INT);`);
    const model = readDataModel(dir, 'p');
    expect(model.migrations).toHaveLength(100);
    expect(model.truncated).toBe(true);
    fs.rmSync(path.join(dir, 'backend'), { recursive: true });
    put(`${MIG}/V1__many.sql`, Array.from({ length: 250 }, (_, i) => `CREATE TABLE m${i} (id INT);`).join('\n'));
    const many = readDataModel(dir, 'p');
    expect(many.tables).toHaveLength(200);
    expect(many.truncated).toBe(true);
  });

  it('compares design and migrations for gaps, whatever the case or plural', () => {
    put('docs/p-db-design-v1.md', '```sql\nCREATE TABLE tickets (id INT);\nCREATE TABLE audit_events (id INT);\nCREATE TABLE agents (id INT);\n```');
    put(`${MIG}/V1__a.sql`, 'CREATE TABLE Ticket (id INT);\nCREATE TABLE extra_things (id INT);\nCREATE TABLE agents (id INT);');
    const model = readDataModel(dir, 'p');
    expect(model.source).toBe('migrations');
    expect(model.gaps).toEqual({ designedNotBuilt: ['audit_events'], builtNotDesigned: ['extra_things'] });
  });

  it('serves the designed tables on request even when migrations exist', () => {
    put('docs/p-db-design-v1.md', '```sql\nCREATE TABLE tickets (id INT);\n```');
    put(`${MIG}/V1__a.sql`, 'CREATE TABLE other (id INT);');
    const model = readDataModel(dir, 'p', 'design');
    expect(model.source).toBe('design');
    expect(model.tables.map((t) => t.name)).toEqual(['tickets']);
  });

  it('finds repository and entity classes by table name', () => {
    put(`${MIG}/V1__a.sql`, 'CREATE TABLE tickets (id INT);\nCREATE TABLE audit_events (id INT);\nCREATE TABLE nothing (id INT);');
    put('backend/src/main/java/x/TicketRepository.java', 'class TicketRepository {}');
    put('backend/src/main/java/x/Ticket.java', 'class Ticket {}');
    put('backend/src/main/java/x/AuditEventEntity.kt', 'class AuditEventEntity');
    put('backend/src/main/java/x/Unrelated.java', 'class Unrelated {}');
    const model = readDataModel(dir, 'p');
    expect(model.classes.map((c) => `${c.table}:${c.file.split('/').pop()}`).sort()).toEqual([
      'audit_events:AuditEventEntity.kt', 'tickets:Ticket.java', 'tickets:TicketRepository.java',
    ]);
  });
});

describe('readDataModel: links', () => {
  const plan = [
    '| Process element | Task type | Worker / class | Reads | Writes | Errors |', '|---|---|---|---|---|---|',
    '| Assign ticket | assign-ticket | AssignTicketWorker | tickets | auditEvent | none |',
    '| Log it | log | AuditLogWorker | none | tickets | none |',
  ].join('\n');
  const bpmn = '<?xml version="1.0"?><bpmn:definitions xmlns:bpmn="x"><bpmn:process id="P"><bpmn:serviceTask id="Task_Assign" name="Assign ticket"/><bpmn:serviceTask id="Task_Log" name="Log&amp;it"/></bpmn:process></bpmn:definitions>';

  it('links tables to the steps that read or write them by name and by the worker bindings', () => {
    put(`${MIG}/V1__a.sql`, 'CREATE TABLE tickets (id INT);\nCREATE TABLE audit_events (id INT);');
    put('docs/p-backend-plan-v1.md', plan);
    put('resources/p.bpmn', bpmn);
    put('requirements/p-design-bindings.json', JSON.stringify({ workerBindings: [{ owningClass: 'AuditLogWorker', bpmnElementId: 'Task_Log' }] }));
    const model = readDataModel(dir, 'p');
    expect(model.links).toEqual(expect.arrayContaining([
      { table: 'tickets', elementId: 'Task_Assign', elementName: 'Assign ticket', access: 'reads', inferred: false },
      { table: 'tickets', elementId: 'Task_Log', elementName: 'Log it', access: 'writes', inferred: false },
      { table: 'audit_events', elementId: 'Task_Assign', elementName: 'Assign ticket', access: 'writes', inferred: true },
    ]));
    expect(model.links).toHaveLength(3);
  });

  it('keeps the step name when the diagram has no such element', () => {
    put(`${MIG}/V1__a.sql`, 'CREATE TABLE tickets (id INT);');
    put('docs/p-backend-plan-v1.md', plan);
    const model = readDataModel(dir, 'p');
    expect(model.links.map((l) => [l.elementId, l.elementName, l.access])).toEqual([['', 'Assign ticket', 'reads'], ['', 'Log it', 'writes']]);
  });

  it('has no links without a plan, and survives broken bindings', () => {
    put(`${MIG}/V1__a.sql`, 'CREATE TABLE tickets (id INT);');
    put('requirements/p-design-bindings.json', '{not json');
    expect(readDataModel(dir, 'p').links).toEqual([]);
  });
});

describe('GET /api/projects/:slug/data-model', () => {
  let env: TestEnv;
  beforeEach(() => {
    env = makeEnv();
    env.store.create('loan', 'Loan');
    fs.mkdirSync(path.join(env.cfg.projectsDir, 'loan'), { recursive: true });
  });
  afterEach(() => env.cleanup());
  const get = (url: string) => {
    const runner = new Runner(env.cfg, env.store, env.hub, fakeSpawn([]).impl, () => undefined, claudeSettings);
    return request(createApp({ cfg: env.cfg, store: env.store, hub: env.hub, runner, readSettings: claudeSettings })).get(url).set('Host', TEST_HOST);
  };

  it('answers an unknown project with 404', async () => {
    expect((await get('/api/projects/nope/data-model')).status).toBe(404);
    expect((await get('/api/projects/..%2F..%2Fetc/data-model')).status).toBe(404);
  });

  it('serves the model of a project with no database', async () => {
    const res = await get('/api/projects/loan/data-model');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ source: 'none', tables: [], links: [], migrations: [], classes: [], gaps: { designedNotBuilt: [], builtNotDesigned: [] }, variables: [], truncated: false });
  });

  it('serves tables from migrations, and the designed ones with ?source=design', async () => {
    const root = path.join(env.cfg.projectsDir, 'loan');
    fs.mkdirSync(path.join(root, MIG), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, MIG, 'V1__a.sql'), 'CREATE TABLE loans (id INT PRIMARY KEY);');
    fs.writeFileSync(path.join(root, 'docs', 'loan-db-design-v1.md'), '```sql\nCREATE TABLE applicants (id INT);\n```');
    const built = await get('/api/projects/loan/data-model');
    expect(built.body.source).toBe('migrations');
    expect(built.body.tables.map((t: { name: string }) => t.name)).toEqual(['loans']);
    const design = await get('/api/projects/loan/data-model?source=design');
    expect(design.body.tables.map((t: { name: string }) => t.name)).toEqual(['applicants']);
  });
});
