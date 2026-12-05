// Validate Camunda .form files against the official form-js JSON schema.
// Usage: node validate-form.cjs [--deps <dir with node_modules>] <file.form> [...]   (FORM_VALIDATOR_DEPS=<dir> does the same)
// Run it, do not read it. Needs ajv, ajv-errors, @bpmn-io/form-json-schema (resolved from --deps, then FORM_VALIDATOR_DEPS, default cwd).
// Exit codes: 0 all files valid, 1 at least one invalid or unreadable, 2 missing dependency or no file argument.
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const depsAt = args.indexOf('--deps');
const depsArg = depsAt >= 0 ? args.splice(depsAt, 2)[1] : undefined;
const base = path.resolve(depsArg || process.env.FORM_VALIDATOR_DEPS || process.cwd());
const load = (m) => require(require.resolve(m, { paths: [base] }));
let Ajv, addErrors, schema;
try {
  Ajv = load('ajv');
  addErrors = load('ajv-errors');
  schema = JSON.parse(fs.readFileSync(require.resolve('@bpmn-io/form-json-schema/resources/schema.json', { paths: [base] }), 'utf8'));
} catch (e) {
  console.error(`Missing dependency (${e.message.split('\n')[0]}). Install ajv, ajv-errors and @bpmn-io/form-json-schema into a folder and pass it with --deps.`);
  process.exit(2);
}
const files = args;
if (!files.length) { console.error('Usage: node validate-form.cjs [--deps <dir>] <path-to-form.form> [...]'); process.exit(2); }
const ajv = new Ajv({ allErrors: true, strict: false });
addErrors(ajv);
const validate = ajv.compile(schema);
let failed = 0;
for (const file of files) {
  let form;
  try { form = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { console.error(`FAILED ${file}: cannot read/parse: ${e.message}`); failed++; continue; }
  if (validate(form)) console.log(`Valid: ${file}`);
  else { console.error(`FAILED ${file}:\n${JSON.stringify(validate.errors, null, 2)}`); failed++; }
}
process.exit(failed ? 1 : 0);
