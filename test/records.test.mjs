import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const data = JSON.parse(await readFile(new URL('../data/records.json', import.meta.url), 'utf8'));

test("复用设备的更正采时以及交界观察资料", () => {
  for (const [collection, rows] of Object.entries(data)) {
    const ids = rows.map((row) => row.id);
    assert.ok(ids.every((id) => typeof id === 'string' && id.length > 0), collection);
    assert.equal(new Set(ids).size, ids.length, collection);
  }
  for (const [collection, field, related] of [
  [
    "bindings",
    "animal",
    "animals"
  ],
  [
    "bindings",
    "tracker",
    "trackers"
  ],
  [
    "signals",
    "tracker",
    "trackers"
  ],
  [
    "animals",
    "phase",
    "policies"
  ],
  [
    "zones",
    "support",
    "zones"
  ],
  [
    "handoverNotes",
    "signal",
    "signals"
  ],
  [
    "patrolNotes",
    "origin",
    "handoverNotes"
  ],
  [
    "patrolNotes",
    "animal",
    "animals"
  ]
]) {
    const ids = new Set(data[related].map((row) => row.id));
    for (const row of data[collection]) {
      for (const id of [row[field]].flat()) {
        assert.ok(ids.has(id), collection + '/' + row.id + '/' + field);
      }
    }
  }
  for (const [collection, id, field, expected] of [
  [
    "bindings",
    "b-41",
    "until",
    "2027-02-03T05:00:00Z"
  ],
  [
    "signals",
    "x4-r2",
    "rev",
    2
  ],
  [
    "sightings",
    "w-62",
    "kind",
    "species"
  ],
  [
    "zones",
    "mud",
    "serves",
    [
      "M1",
      "RG"
    ]
  ]
]) {
    assert.deepEqual(data[collection].find((row) => row.id === id)?.[field], expected);
  }
});
