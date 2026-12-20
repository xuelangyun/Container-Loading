package validator

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"container-packing/internal/model"
)

type testVectorFile struct {
	Cases []testVectorCase `json:"cases"`
}

type testVectorCase struct {
	CaseID      string              `json:"caseId"`
	Description string              `json:"description"`
	Container   model.ContainerType `json:"container"`
	Rules       model.RuleConfig    `json:"rules"`
	Items       []model.OrderItem   `json:"items"`
	Placements  []model.Placement   `json:"placements"`
	Expected    struct {
		Valid         bool     `json:"valid"`
		FullyVerified *bool    `json:"fullyVerified,omitempty"`
		RequiredCodes []string `json:"requiredCodes"`
	} `json:"expected"`
}

func TestValidatorSharedVectors(t *testing.T) {
	path := filepath.Join("..", "..", "testdata", "validator_vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var vf testVectorFile
	if err := json.Unmarshal(raw, &vf); err != nil {
		t.Fatalf("unmarshal vectors: %v", err)
	}
	if len(vf.Cases) < 16 {
		t.Fatalf("expected at least 16 vector cases, got %d", len(vf.Cases))
	}
	for _, tc := range vf.Cases {
		t.Run(tc.CaseID, func(t *testing.T) {
			rep := ValidatePlan(tc.Container, tc.Rules, tc.Placements, tc.Items)
			if rep.Valid != tc.Expected.Valid {
				t.Errorf("%s: valid=%v, want %v; issues=%+v", tc.CaseID, rep.Valid, tc.Expected.Valid, rep.Issues)
			}
			if tc.Expected.FullyVerified != nil && rep.FullyVerified != *tc.Expected.FullyVerified {
				t.Errorf("%s: fullyVerified=%v, want %v", tc.CaseID, rep.FullyVerified, *tc.Expected.FullyVerified)
			}
			gotCodes := map[string]bool{}
			for _, iss := range rep.Issues {
				gotCodes[iss.Code] = true
			}
			for _, req := range tc.Expected.RequiredCodes {
				if !gotCodes[req] {
					t.Errorf("%s: missing required code %s; got issues=%+v", tc.CaseID, req, rep.Issues)
				}
			}
		})
	}
}

func TestValidateZeroWeightNoDivideByZero(t *testing.T) {
	c := model.ContainerType{LengthMm: 2000, WidthMm: 1000, HeightMm: 1000, DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 1000, LoadingMode: "DOOR"}
	zero := 0.0
	ps := []model.Placement{
		{ID: "A-01", ItemCode: "A", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 1000, W: 1000, H: 500, Orient: model.OrientXYZ, WeightKg: &zero, LevelTag: model.LevelAny, Priority: model.PriorityNormal, Seq: 1, Step: 1},
	}
	rep := ValidatePlan(c, model.DefaultRuleConfig(), ps, nil)
	if !rep.Valid {
		t.Fatalf("expected valid, got %+v", rep.Issues)
	}
	if rep.Summary.COG != nil {
		t.Fatalf("expected nil COG for zero total weight, got %+v", rep.Summary.COG)
	}
}

func TestValidateMultiBoxE13Conservation(t *testing.T) {
	c := model.ContainerType{LengthMm: 2000, WidthMm: 1000, HeightMm: 1000, DoorWidthMm: 1000, DoorHeightMm: 1000, MaxWeightKg: 1000, LoadingMode: "DOOR"}
	w := 10.0
	items := []model.OrderItem{
		{Code: "A", Name: "BoxA", LengthMm: 1000, WidthMm: 1000, HeightMm: 500, Quantity: 2, WeightKg: &w, LevelTag: model.LevelAny, Orientations: []model.Orientation{model.OrientXYZ}, Priority: model.PriorityMust},
	}
	// Duplicate A-01 across 2 containers
	plans := []model.Plan{
		{ContainerNo: 1, Placements: []model.Placement{{ID: "A-01", ItemCode: "A", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 1000, W: 1000, H: 500, Orient: model.OrientXYZ, WeightKg: &w, LevelTag: model.LevelAny, Priority: model.PriorityMust, Seq: 1, Step: 1}}},
		{ContainerNo: 2, Placements: []model.Placement{{ID: "A-01", ItemCode: "A", ItemNo: 1, X: 0, Y: 0, Z: 0, L: 1000, W: 1000, H: 500, Orient: model.OrientXYZ, WeightKg: &w, LevelTag: model.LevelAny, Priority: model.PriorityMust, Seq: 1, Step: 1}}},
	}
	rep, _ := ValidateSolutionSet(c, model.DefaultRuleConfig(), items, plans, nil, false, false)
	if rep.Valid {
		t.Fatalf("expected E13 error for duplicate item across containers")
	}
	foundE13 := false
	for _, iss := range rep.Issues {
		if iss.Code == "E13" {
			foundE13 = true
		}
	}
	if !foundE13 {
		t.Fatalf("expected E13, got %+v", rep.Issues)
	}
}
