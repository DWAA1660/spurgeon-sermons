import assert from 'node:assert/strict';
import test from 'node:test';
import { printedDates } from '../scripts/chronology.mjs';

test('printed issue dates remain distinct from preaching dates', () => {
  assert.deepEqual(printedDates('A SERMON PUBLISHED ON THURSDAY, JANUARY 11, 1917. DELIVERED BY C. H. SPURGEON, AT THE METROPOLITAN TABERNACLE.'), { publishedOn: '1917-01-11' });
  assert.deepEqual(printedDates('PUBLISHED ON THURSDAY, MAY 24TH, 1906. Delivered by C. H. Spurgeon, at the Metropolitan Tabernacle, on Thursday evening, May 19th, 1870.'), { publishedOn: '1906-05-24', preachedOn: '1870-05-19' });
  assert.deepEqual(printedDates('Preached 6th of July, 1873. Published July 14, 1873.'), { preachedOn: '1873-07-06', publishedOn: '1873-07-14' });
  assert.deepEqual(printedDates('Delivered February 31, 1888. Preached March 2, 1902.'), {});
});
