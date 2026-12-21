import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePlanTS } from './validator';
import type { ContainerType, OrderItem, Placement, RuleConfig } from '../types';

interface VectorCase {
  caseId: string;
  description: string;
  container: ContainerType;
  rules: Partial<RuleConfig>;
  items: OrderItem[];
  placements: Placement[];
  expected: {
    valid: boolean;
    fullyVerified?: boolean;
    requiredCodes: string[];
  };
}

const vectorPath = path.resolve(__dirname, '../../../testdata/validator_vectors.json');
const raw = JSON.parse(fs.readFileSync(vectorPath, 'utf-8')) as { cases: VectorCase[] };

describe('Shared Validator Vectors (Go & TS Parity v2.0)', () => {
  for (const tc of raw.cases) {
    it(`${tc.caseId}: ${tc.description}`, () => {
      const rep = validatePlanTS(tc.container, tc.rules, tc.placements, tc.items);
      expect(rep.valid).toBe(tc.expected.valid);
      if (tc.expected.fullyVerified !== undefined) {
        expect(rep.fullyVerified).toBe(tc.expected.fullyVerified);
      }
      const got = new Set(rep.issues.map((i) => i.code));
      for (const req of tc.expected.requiredCodes) {
        expect(got.has(req)).toBe(true);
      }
    });
  }

  it('allowLiftInsideDoor allows single-item door pass & interior height stacking up to 2698mm', () => {
    const c40hq: ContainerType = {
      id: 3,
      name: '40HQ',
      lengthMm: 12032,
      widthMm: 2352,
      heightMm: 2698,
      doorWidthMm: 2340,
      doorHeightMm: 2585,
      maxWeightKg: 26000,
      loadingMode: 'DOOR',
      builtin: true,
    };
    const ps: Placement[] = [
      { id: 'S6-01', itemCode: 'S6', itemNo: 1, x: 0, y: 0, z: 0, l: 1260, w: 710, h: 885, orient: 'xyz', weightKg: null, maxLoadKg: null, levelTag: 'ANY', priority: 'NORMAL', seq: 1, step: 1 },
      { id: 'S6-02', itemCode: 'S6', itemNo: 2, x: 0, y: 0, z: 885, l: 1260, w: 710, h: 885, orient: 'xyz', weightKg: null, maxLoadKg: null, levelTag: 'ANY', priority: 'NORMAL', seq: 2, step: 1 },
      { id: 'S6-03', itemCode: 'S6', itemNo: 3, x: 0, y: 0, z: 1770, l: 1260, w: 710, h: 885, orient: 'xyz', weightKg: null, maxLoadKg: null, levelTag: 'ANY', priority: 'NORMAL', seq: 3, step: 1 },
    ];
    const strictRep = validatePlanTS(c40hq, { allowLiftInsideDoor: false }, ps, []);
    expect(strictRep.valid).toBe(false);
    expect(strictRep.issues.some((i) => i.code === 'E09')).toBe(true);

    const liftRep = validatePlanTS(c40hq, { allowLiftInsideDoor: true }, ps, []);
    expect(liftRep.valid).toBe(true);
  });
});
