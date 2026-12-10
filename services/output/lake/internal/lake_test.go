package internal

import (
	"os"
	"testing"

	"github.com/apache/arrow-go/v18/arrow"
	"github.com/apache/iceberg-go"
	"github.com/apache/iceberg-go/table"
	"time"

	proto "github.com/zc8-io/zc8/packages/go-proto"
)

func TestUUID(t *testing.T) {
	cases := map[string]string{
		"019b08df26e7711997da523f9236db80":     "019b08df-26e7-7119-97da-523f9236db80",
		"019b08df-26e7-7119-97da-523f9236db80": "019b08df-26e7-7119-97da-523f9236db80",
		"none":                                 "",
		"":                                     "",
		"not-a-token":                          "not-a-token",
		"019B08DF26E7711997DA523F9236DB80":     "019B08DF26E7711997DA523F9236DB80", // tokens are lowercase
	}
	for in, want := range cases {
		if got := UUID(in); got != want {
			t.Errorf("UUID(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRetentionClass(t *testing.T) {
	if c := RetentionClass("people_count", "iot"); c != "personal" {
		t.Errorf("people_count -> %s", c)
	}
	if c := RetentionClass("air_temp", ""); c != "iot" {
		t.Errorf("air_temp -> %s", c)
	}
	if c := RetentionClass("latitude", "vehicle"); c != "vehicle" {
		t.Errorf("vehicle latitude -> %s", c)
	}
	if c := RetentionClass("latitude", "iot"); c != "personal" {
		t.Errorf("person tracker latitude -> %s", c)
	}
	if c := RetentionClass("air_temp", "testbench"); c != "testbench" {
		t.Errorf("air_temp testbench -> %s", c)
	}
}

func TestFromPayload(t *testing.T) {
	f, i := 21.5, int64(3)
	p := proto.DecodedPayload{EventID: "e1", Org: "019b08df26e7711997da523f9236db80", Team: "none", Device: "01a253aad45b7798949dda8fd27ca992",
		Timestamp: time.Unix(1700000000, 0).UTC(), Records: []proto.SensorRecord{
			{SensorType: "air_temp", ValueType: "float", ValueFloat: &f, DeviceModel: "em300_th"},
			{SensorType: "people_count", ValueType: "int", ValueInt: &i},
			{SensorType: "air_rh", ValueType: "float"}, // no value: skipped
		}}
	rows := FromPayload(p)
	if len(rows) != 2 {
		t.Fatalf("rows = %d", len(rows))
	}
	r := rows[0]
	if r.Org != "019b08df-26e7-7119-97da-523f9236db80" || r.Team != "" || r.Device != "01a253aa-d45b-7798-949d-da8fd27ca992" || *r.Float != 21.5 || r.EventID != "e1" {
		t.Errorf("row 0 = %+v", r)
	}
	if rows[1].Int == nil || *rows[1].Int != 3 || rows[1].Float != nil {
		t.Errorf("row 1 = %+v", rows[1])
	}
}

func TestArrowRoundTrip(t *testing.T) {
	sc := ReadingsSchema()
	if sc.NumFields() != len(readingCols) {
		t.Fatal("schema size")
	}
	f := 1.0
	at := Arrow(mustArrowSchema(t), []Row{{Org: "o", Device: "d", SensorType: "air_temp", Time: time.Now(), Float: &f}})
	defer at.Release()
	if at.NumRows() != 1 || at.NumCols() != int64(len(readingCols)) {
		t.Fatalf("arrow table %dx%d", at.NumRows(), at.NumCols())
	}
}

func TestDecodeSetting(t *testing.T) {
	var a, b map[string]int
	if err := decodeSetting([]byte(`{"iot":100}`), &a); err != nil || a["iot"] != 100 {
		t.Errorf("object: %v %v", a, err)
	}
	if err := decodeSetting([]byte(`"{\"personal\": 30}"`), &b); err != nil || b["personal"] != 30 {
		t.Errorf("string: %v %v", b, err)
	}
	var c map[string]int
	if err := decodeSetting([]byte(`""`), &c); err == nil {
		t.Error("empty string should fail")
	}
}

func TestHoldCovers(t *testing.T) {
	if !(Hold{}).covers("a", "iot") || !(Hold{Org: "a"}).covers("a", "personal") || (Hold{Org: "a"}).covers("b", "iot") ||
		!(Hold{Class: "iot"}).covers("x", "iot") || (Hold{Class: "iot"}).covers("x", "personal") {
		t.Error("covers")
	}
}

func mustArrowSchema(t *testing.T) *arrow.Schema {
	t.Helper()
	sc, err := table.SchemaToArrowSchema(ReadingsSchema(), nil, true, false)
	if err != nil {
		t.Fatal(err)
	}
	return sc
}

// The Helm chart carries a copy of infra/lake/init.sh (charts can't read files outside themselves).
func TestInitScriptCopy(t *testing.T) {
	src, err1 := os.ReadFile("../../../../infra/lake/init.sh")
	dst, err2 := os.ReadFile("../../../../deploy/helm/zc8/files/lake-init.sh")
	if err1 != nil || err2 != nil {
		t.Skipf("not in the monorepo: %v %v", err1, err2)
	}
	if string(src) != string(dst) {
		t.Fatal("deploy/helm/zc8/files/lake-init.sh differs from infra/lake/init.sh: copy it")
	}
}

func TestContextShapeChange(t *testing.T) {
	var assets ctxTable
	for _, c := range ContextTables {
		if c.name == "assets" {
			assets = c
		}
	}
	old := iceberg.NewSchema(0, iceberg.NestedField{ID: 1, Name: "org", Type: iceberg.PrimitiveTypes.String})
	if sameColumns(old, assets.schema()) || !sameColumns(assets.schema(), assets.schema()) {
		t.Fatal("sameColumns")
	}
}
