// Run: node test.mjs
// Checks the status mapping in index.html. Supabase is almost always green, so
// live data never exercises the incident paths; these fixtures do.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('./index.html', import.meta.url), 'utf8')
  .match(/<script>([\s\S]*)<\/script>/)[1]
  .replace(/fetchAll\(\);\s*$/, ''); // don't start the page
const { fromIncidentIo, fromStatuspage, getOverallWorst, esc } =
  new Function(`${script}\nreturn { fromIncidentIo, fromStatuspage, getOverallWorst, esc };`)();

const quiet = { ongoing_incidents: [], in_progress_maintenances: [], scheduled_maintenances: [] };

// Component tree in the shape status.supabase.com serves it.
const items = [
  { component: { component_id: 'auth', name: 'Auth', hidden: false } },
  { group: { name: 'Storage', hidden: false, components: [
    { component_id: 'st-us', name: 'us-east-1' },
    { component_id: 'st-eu', name: 'eu-west-1' },
  ] } },
  { group: { name: 'Internal', hidden: true, components: [{ component_id: 'x', name: 'x' }] } },
];
const incident = (impact, affected_components) => ({
  name: 'Storage errors', url: 'https://status.example.com/incidents/1',
  status: 'identified', current_worst_impact: impact, affected_components,
});

// Nothing happening: every visible row operational, hidden entries dropped.
assert.deepEqual(fromIncidentIo(quiet, items), {
  status: 'operational',
  components: [{ name: 'Auth', status: 'operational' }, { name: 'Storage', status: 'operational' }],
  incidents: [],
});

// One region of a group degraded: the group row carries it and names the region.
let r = fromIncidentIo({ ...quiet, ongoing_incidents: [incident('partial_outage', [
  { id: 'st-us', name: 'us-east-1', group_name: 'Storage', current_status: 'partial_outage' },
])] }, items);
assert.equal(r.status, 'partial_outage');
assert.deepEqual(r.components, [
  { name: 'Auth', status: 'operational' },
  { name: 'Storage (us-east-1)', status: 'partial_outage' },
]);
assert.deepEqual(r.incidents, [{ name: 'Storage errors', url: 'https://status.example.com/incidents/1' }]);

// Whole group hit: no region list. incident.io says full_outage, the page says major_outage.
r = fromIncidentIo({ ...quiet, ongoing_incidents: [incident('full_outage', [
  { id: 'st-us', name: 'us-east-1', group_name: 'Storage', current_status: 'full_outage' },
  { id: 'st-eu', name: 'eu-west-1', group_name: 'Storage', current_status: 'degraded_performance' },
])] }, items);
assert.equal(r.status, 'major_outage');
assert.deepEqual(r.components[1], { name: 'Storage', status: 'major_outage' });
assert.equal(getOverallWorst([r.status]), 'outage');

// Monitoring, components recovered: still not "all clear", and the incident is listed.
r = fromIncidentIo({ ...quiet, ongoing_incidents: [incident('operational', [
  { id: 'auth', name: 'Auth', current_status: 'operational' },
])] }, items);
assert.equal(r.status, 'degraded_performance');
assert.deepEqual(r.components[0], { name: 'Auth', status: 'operational' });
assert.equal(r.incidents.length, 1);

// Incident with no components attached (7 of Supabase's last 25 had none).
assert.equal(fromIncidentIo({ ...quiet, ongoing_incidents: [incident('operational', [])] }, items).status, 'degraded_performance');

// Maintenance counts only while in progress. A scheduled window (real Supabase
// capture: the component is still operational) changes nothing.
const window_ = { name: 'Pooler maintenance', url: 'https://status.example.com/incidents/2', affected_components: [
  { id: 'st-eu', name: 'eu-west-1', group_name: 'Storage', current_status: 'under_maintenance' },
] };
r = fromIncidentIo({ ...quiet, in_progress_maintenances: [window_] }, items);
assert.equal(r.status, 'under_maintenance');
assert.deepEqual(r.components[1], { name: 'Storage (eu-west-1)', status: 'under_maintenance' });
assert.equal(getOverallWorst([r.status, 'operational']), 'operational'); // card says Maintenance, banner stays green
assert.equal(getOverallWorst([r.status, 'degraded_performance']), 'degraded');
r = fromIncidentIo({ ...quiet, scheduled_maintenances: [{ ...window_, affected_components: [
  { id: 'st-eu', name: 'eu-west-1', group_name: 'Storage', current_status: 'operational' },
] }] }, items);
assert.equal(r.status, 'operational');
assert.deepEqual(r.incidents, []);

// An incident outranks maintenance on the same component.
r = fromIncidentIo({ ...quiet,
  in_progress_maintenances: [window_],
  ongoing_incidents: [incident('partial_outage', [
    { id: 'st-eu', name: 'eu-west-1', group_name: 'Storage', current_status: 'partial_outage' },
  ])],
}, items);
assert.equal(r.status, 'partial_outage');
assert.equal(r.components[1].status, 'partial_outage');

// Component tree unavailable: status is unchanged, rows fall back to what is affected.
r = fromIncidentIo({ ...quiet, ongoing_incidents: [incident('partial_outage', [
  { id: 'st-us', name: 'us-east-1', group_name: 'Storage', current_status: 'partial_outage' },
  { id: 'auth', name: 'Auth', current_status: 'degraded_performance' },
])] }, undefined);
assert.equal(r.status, 'partial_outage');
assert.deepEqual(r.components, [
  { name: 'Storage (us-east-1)', status: 'partial_outage' },
  { name: 'Auth', status: 'degraded_performance' },
]);
assert.deepEqual(fromIncidentIo(quiet, undefined), { status: 'operational', components: [], incidents: [] });

// Component tree in a shape we don't know (it is an undocumented feed): same fallback.
for (const odd of [[{ section: {} }], [{ group: { name: 'Storage' } }], { items: [] }, 'nope']) {
  assert.deepEqual(fromIncidentIo({ ...quiet, ongoing_incidents: [incident('partial_outage', [
    { id: 'st-us', name: 'us-east-1', group_name: 'Storage', current_status: 'partial_outage' },
  ])] }, odd), {
    status: 'partial_outage',
    components: [{ name: 'Storage (us-east-1)', status: 'partial_outage' }],
    incidents: [{ name: 'Storage errors', url: 'https://status.example.com/incidents/1' }],
  });
}

// Statuspage path behaves as before.
r = fromStatuspage({ status: { indicator: 'major' }, components: [
  { name: 'API', status: 'partial_outage', group_id: null },
  { name: 'API child', status: 'operational', group_id: 'g1' },
  { name: 'Visit our status site', status: 'operational', group_id: null },
] });
assert.equal(r.status, 'partial_outage');
assert.deepEqual(r.components.map(c => c.name), ['API']);

assert.equal(esc('<img src=x onerror="a()">'), '&#60;img src=x onerror=&#34;a()&#34;&#62;');

console.log('ok');
