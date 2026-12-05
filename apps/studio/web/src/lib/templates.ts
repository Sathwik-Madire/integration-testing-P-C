/**
 * What "New template" starts from: a connector that calls a job worker of the same name, for the Camunda version being looked at (that version and newer).
 * Valid as it stands, so it can be saved at once. With no version it names none, and projects are not offered it until one is added.
 */
export const starterTemplate = (camunda?: string | null): string => JSON.stringify(
  {
    $schema: 'https://unpkg.com/@camunda/zeebe-element-templates-json-schema/resources/schema.json',
    name: 'My connector',
    id: 'my.connector',
    description: 'What this connector does, in one sentence.',
    version: 1,
    appliesTo: ['bpmn:ServiceTask'],
    elementType: { value: 'bpmn:ServiceTask' },
    ...(camunda ? { engines: { camunda: `^${camunda}` } } : {}),
    groups: [{ id: 'general', label: 'General' }],
    properties: [
      { type: 'Hidden', value: 'my.connector', binding: { type: 'zeebe:taskDefinition', property: 'type' } },
      { id: 'recipient', label: 'Recipient', group: 'general', type: 'String', feel: 'optional', binding: { type: 'zeebe:input', name: 'recipient' }, constraints: { notEmpty: true } },
    ],
  },
  null,
  2,
);

export const STARTER_README = '# My connector\n\nWhat this connector does and how to use it.\n\n## Setup\n\nThe connector runs as a job worker of type `my.connector`. It must be hosted in your own cluster before a process can use it.\n';

/** What the editor starts with. */
export interface Starter {
  json: string;
  readme: string;
  /** The Camunda version of the project it was asked for from: Settings then shows that version. */
  camunda?: string;
}

/** A template id made from a name: lowercase letters, digits and dashes, after "custom.". */
function idFromName(name: string): string {
  const slug = name.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `custom.${slug === '' ? 'connector' : slug}`;
}

/**
 * A new custom connector for a connector step nothing ready-made fits: named for the system the step talks to, with the same job-worker form as
 * the usual starter, so it is valid as it stands and its name is what the step's choice is matched on.
 */
export function starterFor(title: string, protocol: string, camunda?: string | null): Starter {
  const name = title.replace(/\(.*?\)/g, ' ').replace(/\s+/g, ' ').trim() || 'My connector';
  const id = idFromName(name);
  const template = JSON.parse(starterTemplate(camunda)) as { properties: { value?: string }[]; [k: string]: unknown };
  template.name = name;
  template.id = id;
  template.description = `Connects a workflow to ${name}${protocol && protocol !== 'other' ? ` (${protocol})` : ''}.`;
  template.properties[0].value = id;
  return {
    ...(camunda ? { camunda } : {}),
    json: JSON.stringify(template, null, 2),
    readme: `# ${name}\n\nConnects a workflow to ${name}.\n\n## Setup\n\nThe connector runs as a job worker of type \`${id}\`. It must be hosted in your own cluster before a process can use it.\n`,
  };
}
