package kron

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"testing"
)

// apps/api builds KS3000 measurement-selection downlinks (DECISIONS.md D33) from the same
// measurement ids this decoder reads, kept as JSON next to the encoder. This test keeps the two
// from drifting; UPDATE_KS3000_IDS=1 rewrites the JSON from ks3000IDMap.
const ks3000IDsJSON = "../../../../apps/api/src/lns/codecs/ks3000-ids.json"

func TestKS3000IDsMatchAPI(t *testing.T) {
	want := map[string]int{}
	for id, st := range ks3000IDMap {
		if id == 0xFF { // error code: reported, never selectable
			continue
		}
		want[st] = int(id)
	}
	if os.Getenv("UPDATE_KS3000_IDS") == "1" {
		b, _ := json.MarshalIndent(want, "", "  ")
		if err := os.WriteFile(ks3000IDsJSON, append(b, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := os.ReadFile(ks3000IDsJSON)
	if err != nil {
		t.Fatalf("read %s: %v", ks3000IDsJSON, err)
	}
	got := map[string]int{}
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s is out of date with ks3000IDMap (run with UPDATE_KS3000_IDS=1): %s", ks3000IDsJSON, fmt.Sprint(len(got), " vs ", len(want)))
	}
}
