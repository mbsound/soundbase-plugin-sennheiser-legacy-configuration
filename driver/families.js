// Every device family the plugin drives. Each entry: { id, models, discover,
// createUnit, simulate, buildSettings, reportExtras } (see driver/em373x/family.js).

import { family as em373x } from './em373x/family.js';
import { family as net1 } from './net1/family.js';
import { family as em9046 } from './em9046/family.js';

export const FAMILIES = Object.freeze([em9046, em373x, net1]);
