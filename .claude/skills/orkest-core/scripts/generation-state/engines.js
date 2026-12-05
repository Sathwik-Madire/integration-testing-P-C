'use strict';
/**
 * Engine, stage, tool-requirement, and model-folder registry for the Generation State Engine.
 */
const fs = require('fs');
const path = require('path');

const PATHS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', '..', '..', 'configuration', 'paths.json'), 'utf-8'));
const C7_MODEL_ROOT_PARTS = PATHS.c7ModelRoot.split('/');

const PERSISTENCE_STAGES = [
  { id: 'db-design', kind: 'document' },
  { id: 'db-implementation', kind: 'code' },
  { id: 'frontend-ui', kind: 'code' },
];

const SECURITY_STAGE = { id: 'security', kind: 'code' };
const BUILD_TAIL = [...PERSISTENCE_STAGES, SECURITY_STAGE];
const BUILD_GATES = { security: { script: ['.claude', 'skills', 'camunda-security-review', 'scripts', 'security_gate.py'] } };
const BUILD_AFTER_DERIVED = { security: 'validation' };

const CAMUNDA_STAGES = [
  { id: 'implementation-plan', kind: 'document' },
  { id: 'bpmn', kind: 'document' },
  { id: 'backend-plan', kind: 'document' },
  { id: 'backend-implementation', kind: 'code' },
  ...BUILD_TAIL,
];

const TEMPORAL_STAGES = [
  { id: 'implementation-plan', kind: 'document' },
  { id: 'workflow-spec', kind: 'document' },
  { id: 'worker-plan', kind: 'document' },
  { id: 'worker-implementation', kind: 'code' },
  ...BUILD_TAIL,
];

const KOGITO_STAGES = CAMUNDA_STAGES;
const CAMUNDA_INTERVIEW = ['implementation-plan', 'backend-plan', 'db-design'];

const CAMUNDA7_STAGES = CAMUNDA_STAGES;
const PEGA_CAMUNDA7_STAGES = [{ id: 'mapping', kind: 'document' }, ...CAMUNDA_STAGES.slice(1)];
const KOGITO_RUNTIMES = ['quarkus', 'spring-boot'];

const CAMUNDA_TABLE = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'camunda-e2e-pipeline', 'scripts', 'camunda-versions.json'), 'utf-8'));
const CAMUNDA7_TABLE = CAMUNDA_TABLE.camunda7;

const MIGRATION_STAGES = [
  { id: 'inventory-graph', kind: 'code' },
  { id: 'assessment', kind: 'document' },
  { id: 'models', kind: 'document' },
  { id: 'forms', kind: 'document' },
  { id: 'code-plan', kind: 'document' },
  { id: 'code-migration', kind: 'code' },
  { id: 'test-migration', kind: 'code' },
  { id: 'readiness', kind: 'code' },
];
const MIGRATION_VERSIONS = CAMUNDA_TABLE.versions.filter((v) => v.migration).map((v) => v.id);
const LLM_PROVIDERS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'llm-providers.json'), 'utf-8')).providers;

const TOOLS = {
  java: { id: 'java', label: 'Java', detect: { kind: 'command', command: 'java', args: ['-version'], minVersion: '21' }, fix: 'Install Java 21 or newer (for example from adoptium.net), then check again.' },
  maven: { id: 'maven', label: 'Maven', detect: { kind: 'command', command: 'mvn', args: ['-v'], pathVariable: 'ORKEST_MVN' }, fix: 'Install Maven from maven.apache.org, or set ORKEST_MVN to its full path.' },
  temporal: { id: 'temporal', label: 'Temporal CLI', detect: { kind: 'command', command: 'temporal', args: ['--version'] }, fix: 'Install the Temporal CLI (temporal.io/setup/install-temporal-cli), then check again.' },
  'camunda-8-run': { id: 'camunda-8-run', label: 'Camunda 8 Run', detect: { kind: 'camunda-run', family: 'c8' }, fix: 'Download Camunda 8 Run from camunda.com and unpack it in C:\\camunda or your Downloads folder, then check again.' },
  'camunda-7-run': { id: 'camunda-7-run', label: 'Camunda 7 Run', detect: { kind: 'camunda-run', family: 'c7' }, fix: 'Download Camunda 7 Run (camunda-bpm-run) from camunda.com and unpack it in C:\\camunda or your Downloads folder, then check again.' },
};
const needs = (tool, level, why) => ({ ...TOOLS[tool], level, why });
const JAVA_BUILD = [
  needs('java', 'required', 'The application and its tests are Java.'),
  needs('maven', 'required', 'Maven builds and tests the application.'),
];

const CAMUNDA_MODELS = { bpmn: { root: [PATHS.resourcesDir] } };
const CAMUNDA7_MODEL_ROOT = C7_MODEL_ROOT_PARTS;
const CAMUNDA7_MODELS = { bpmn: { root: CAMUNDA7_MODEL_ROOT, exts: ['.bpmn', '.dmn', '.form'] } };
const KOGITO_MODELS = { bpmn: { root: CAMUNDA7_MODEL_ROOT, exts: ['.bpmn', '.bpmn2', '.dmn', '.drl', '.wid'], legacyWhenEmpty: true } };

const CAMUNDA_ENGINE = {
  connectorProfile: 'camunda8',
  bootstrap: true,
  versionShape: 'minor',
  capabilities: ['hub', 'connectors', 'c8run', 'versions'],
  options: { agentic: { minVersion: '8.8' } },
  requirements: [...JAVA_BUILD, needs('camunda-8-run', 'recommended', 'It runs the process live and runs its process tests.')],
  stages: CAMUNDA_STAGES,
  models: CAMUNDA_MODELS,
  interview: CAMUNDA_INTERVIEW,
  completionGates: BUILD_GATES,
  afterDerived: BUILD_AFTER_DERIVED,
  versions: CAMUNDA_TABLE.versions.map((v) => v.id),
  defaultVersion: CAMUNDA_TABLE.default,
};

const ENGINES = {
  camunda: CAMUNDA_ENGINE,
  migration: {
    connectorProfile: 'camunda8',
    versionShape: 'minor',
    requirements: [...JAVA_BUILD, needs('camunda-8-run', 'recommended', 'The process tests and the runtime check run against it (no Docker); start it before the test stage.')],
    stages: MIGRATION_STAGES,
    interview: ['assessment', 'code-plan'],
    versions: MIGRATION_VERSIONS,
    defaultVersion: MIGRATION_VERSIONS.includes(CAMUNDA_TABLE.default) ? CAMUNDA_TABLE.default : MIGRATION_VERSIONS[MIGRATION_VERSIONS.length - 1],
    skippable: ['forms', 'test-migration'],
    skillReceipts: ['assessment', 'models', 'forms', 'code-plan', 'code-migration', 'test-migration'],
    completionGates: { 'inventory-graph': { script: ['.claude', 'skills', 'migrate-pipeline', 'scripts', 'graph_gate.py'] }, readiness: { script: ['.claude', 'skills', 'migrate-pipeline', 'scripts', 'readiness.py'] } },
    lateStages: ['inventory-graph'],
    capabilities: [],
    requiresEngine: 'camunda',
  },
  temporal: {
    connectorProfile: 'temporal',
    options: { agentic: {} },
    bootstrap: true,
    requirements: [needs('temporal', 'required', 'It runs the local Temporal server the workflows run on.')],
    stages: TEMPORAL_STAGES,
    interview: ['implementation-plan', 'worker-plan', 'db-design'],
    completionGates: BUILD_GATES,
    afterDerived: BUILD_AFTER_DERIVED,
    capabilities: [],
  },
  kogito: {
    connectorProfile: 'kogito',
    requirements: JAVA_BUILD,
    stages: KOGITO_STAGES,
    models: KOGITO_MODELS,
    interview: CAMUNDA_INTERVIEW,
    completionGates: BUILD_GATES,
    afterDerived: BUILD_AFTER_DERIVED,
    runtimes: KOGITO_RUNTIMES,
    capabilities: [],
  },
  'pega-camunda8': {
    ...CAMUNDA_ENGINE,
    startsFrom: 'pega',
    builtOn: 'camunda',
    bootstrap: false,
    versions: CAMUNDA_TABLE.pegaTargetVersions || CAMUNDA_ENGINE.versions,
    defaultVersion: (CAMUNDA_TABLE.pegaTargetVersions || [CAMUNDA_TABLE.default])[0],
  },
  camunda7: {
    connectorProfile: 'camunda7',
    bootstrap: true,
    versionShape: 'full',
    requirements: [...JAVA_BUILD, needs('camunda-7-run', 'recommended', 'It runs the process live and runs its checks against it.')],
    stages: CAMUNDA7_STAGES,
    models: CAMUNDA7_MODELS,
    interview: CAMUNDA_INTERVIEW,
    completionGates: BUILD_GATES,
    afterDerived: BUILD_AFTER_DERIVED,
    versions: CAMUNDA7_TABLE.versions.map((v) => v.id),
    defaultVersion: CAMUNDA7_TABLE.default,
    capabilities: ['c7-connectors'],
  },
  'pega-camunda7': {
    startsFrom: 'pega',
    connectorProfile: 'camunda7',
    builtOn: 'camunda7',
    versionShape: 'full',
    requirements: [...JAVA_BUILD, needs('camunda-7-run', 'recommended', 'It runs the process live and runs its checks against it.')],
    stages: PEGA_CAMUNDA7_STAGES,
    models: CAMUNDA7_MODELS,
    interview: ['mapping', 'backend-plan', 'db-design'],
    completionGates: BUILD_GATES,
    afterDerived: BUILD_AFTER_DERIVED,
    versions: CAMUNDA7_TABLE.versions.map((v) => v.id),
    defaultVersion: CAMUNDA7_TABLE.default,
    capabilities: ['c7-connectors'],
  },
};

module.exports = {
  PATHS,
  C7_MODEL_ROOT_PARTS,
  PERSISTENCE_STAGES,
  SECURITY_STAGE,
  BUILD_TAIL,
  BUILD_GATES,
  BUILD_AFTER_DERIVED,
  CAMUNDA_STAGES,
  TEMPORAL_STAGES,
  KOGITO_STAGES,
  CAMUNDA_INTERVIEW,
  CAMUNDA7_STAGES,
  PEGA_CAMUNDA7_STAGES,
  KOGITO_RUNTIMES,
  CAMUNDA_TABLE,
  CAMUNDA7_TABLE,
  MIGRATION_STAGES,
  MIGRATION_VERSIONS,
  LLM_PROVIDERS,
  TOOLS,
  CAMUNDA_MODELS,
  CAMUNDA7_MODELS,
  KOGITO_MODELS,
  ENGINES,
};
