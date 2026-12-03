// Vocabulary shared by ingestion, the assessment engine and the HTTP API.

export const SIDES = {
  top: 'top',
  roof: 'top',
  crown: 'top',
  bottom: 'bottom',
  invert: 'bottom',
  north: 'north',
  n: 'north',
  south: 'south',
  s: 'south',
  east: 'east',
  e: 'east',
  west: 'west',
  w: 'west',
  // Chinese spellings used by field paper forms.
  管顶: 'top',
  管底: 'bottom',
  北: 'north',
  南: 'south',
  东: 'east',
  西: 'west',
  // "both sides" is only a claim if the record additionally names the axis.
  both: 'both',
  full: 'full',
  complete: 'full',
  两侧: 'both',
  全断面: 'full',
};

export const HORIZONTAL_PAIRS = [
  ['north', 'south'],
  ['east', 'west'],
];

export const MODES = new Set(['hand', 'excavate', 'machine', 'open']);

export const WORK_STATUS = {
  applied: 'applied',
  surveyed: 'surveyed',
  cleared: 'cleared',
  working: 'working',
  stopped: 'stopped',
  completed: 'completed',
  handed: 'handed',
};

export const PERMIT_STATUS = {
  active: 'active',
  stopped: 'stopped',
  returned: 'returned',
  expired: 'expired',
  superseded: 'superseded',
};

export const DEFAULT_SETTINGS = {
  // Work depth is closed. Equality with the shallowest possible pipe crown
  // is still contact, so the default limit is exclusive: "shallower than 2m".
  allowTouching: false,
  // Optional safety stand-off, in metres, added to every hazard side.
  depthBuffer: 0,
  coordinateBuffer: 0,
  // A permit that is not explicitly given an expiry remains usable for this
  // many clock ticks. `until` in the data is authoritative.
  permitDuration: 12,
  // Time is an integer tick in this synthetic harness.
  clockStart: 0,
};
