import { expect, it } from 'vitest';

import { dataTileProblem } from '../src/live/data/index.js';

const fields = new Set(['month', 'orders']);
const x = { field: 'month', type: 'ordinal' };
const y = { field: 'orders', type: 'quantitative' };
const plot = { mark: 'bar', encoding: { x, y } };
const check = (spec: unknown) =>
  dataTileProblem({ type: 'chart', title: 'Orders', slot: 'orders', spec }, fields);

it.each(['bar', 'line', 'point', 'area', 'tick', 'rect'])('allows the %s mark', (mark) => {
  expect(check({ ...plot, mark })).toBeUndefined();
});

it('allows an arc chart over declared fields', () => {
  expect(check({ mark: 'arc', encoding: { color: x, theta: y } })).toBeUndefined();
});

it.each([
  ['axis expression', { encoding: { x: { ...x, axis: { labelExpr: 'datum.label' } }, y } }],
  [
    'conditional expression',
    { encoding: { x, y: { ...y, condition: { test: 'datum.orders', value: 0 } } } },
  ],
  ['signal', { mark: { type: 'bar', opacity: { signal: 'datum.orders' } } }],
  ['expression parameter', { params: [{ name: 'p', expr: '1 + 1' }] }],
  ['calculate transform', { transform: [{ calculate: 'datum.orders', as: 'copy' }] }],
  ['filter expression', { transform: [{ filter: 'datum.orders > 3' }] }],
  ['external URL', { data: { url: 'https://example.test/chart.json' } }],
  ['inline values', { data: { values: [{ orders: 1 }] } }],
  ['inline datasets', { datasets: { orders: [{ orders: 1 }] } }],
  ['undeclared field', { encoding: { x, y: { ...y, field: 'other' } } }],
])('rejects %s', (_reason, override) => {
  expect(check({ ...plot, ...override })).toBeDefined();
});
