'use strict';

const { is } = require('bpmnlint-utils');

const table = require('../rules.json').rules;
const DEFAULTS = require('./defaults.json');
const { ProcessModel } = require('./model');

const byId = Object.fromEntries(table.map((r) => [r.id, r]));

/**
 * Create the factory bpmnlint calls for a rule (`factory(config)` returns `{ check, meta }`).
 *
 * @param {string} id        GOV-NNN
 * @param {string[]} keys    the keys of governance-config.json this rule reads; the rule config object of .bpmnlintrc carries
 *                           them, a missing key falls back to the documented default (so a rule always runs)
 * @param {(m: ProcessModel, v: Function, cfg: object) => void} body
 *                           runs once per executable process; `v(element, message, fix)` records a violation
 */
function govRule(id, keys, body) {
  const meta = byId[id];
  if (!meta) throw new Error(`unknown governance rule ${id}`);

  const factory = function (config) {
    const cfg = {};
    for (const key of keys) {
      cfg[key] = config && config[key] !== undefined && config[key] !== null ? config[key] : DEFAULTS[key];
    }

    function check(node, reporter) {
      if (!is(node, 'bpmn:Process') || !node.isExecutable) return;

      const violate = (element, message, fix) => {
        const target = element && element.id ? element : node;
        reporter.report(target.id, `${id} ${meta.name} - ${message}. Fix: ${fix}`);
      };

      body(new ProcessModel(node, cfg), violate, cfg);
    }

    return { check, meta: { id, name: meta.name, severity: meta.severity, group: meta.group } };
  };
  factory.configKeys = keys;
  return factory;
}

module.exports = { govRule, table, byId, DEFAULTS };
