// Writes the sensor-type vocabulary (code -> unit, kind, value type; record.Units) as JSON for apps/api,
// which syncs it into public.sensor_types on migrate (D86). Run from the repo root:
//
//	go run ./packages/go-parse/cmd/vocabulary > apps/api/src/registry/sensor-vocabulary.json
package main

import (
	"os"

	"github.com/zc8-io/zc8/packages/go-parse/record"
)

func main() {
	b, err := record.VocabularyJSON()
	if err != nil {
		panic(err)
	}
	os.Stdout.Write(b)
}
