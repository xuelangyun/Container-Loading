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
});
