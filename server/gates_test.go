package server

import (
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func newTestGates(t *testing.T, dir string) http.Handler {
	t.Helper()
	g, err := LoadGates(dir)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/gates", g.HandleList)
	mux.HandleFunc("POST /api/gates", g.HandleCreate)
	return mux
}

const gateBody = `{"id":"square-75","name":"Square 75","shape":"square","innerSize":0.75,"tubeWidth":0.05}`

// With no gate types yet the app must still start, so the first can be made.
func TestNoGateTypesIsAnEmptyList(t *testing.T) {
	h := newTestGates(t, filepath.Join(t.TempDir(), "not-made-yet"))
	if got := strings.TrimSpace(do(t, h, "GET", "/api/gates", "", "").Body.String()); got != "[]" {
		t.Fatalf("got %s, want []", got)
	}
	if rec := do(t, h, "POST", "/api/gates", "", gateBody); rec.Code != http.StatusCreated {
		t.Fatalf("creating the first gate type: got %d %s", rec.Code, rec.Body)
	}
}

func TestCreateGateRejectsUnknownShape(t *testing.T) {
	dir := t.TempDir()
	h := newTestGates(t, dir)
	body := strings.Replace(gateBody, `"square"`, `"blob"`, 1)
	if rec := do(t, h, "POST", "/api/gates", "", body); rec.Code != http.StatusBadRequest {
		t.Fatalf("got %d, want 400", rec.Code)
	}
	if files, _ := os.ReadDir(dir); len(files) != 0 {
		t.Fatal("a rejected gate type was written to disk")
	}
}

// A damaged file is skipped at startup, so it isn't a known id — but it is
// still somebody's gate, waiting to be repaired.
func TestCreateGateNeverOverwritesAFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "square-75.json")
	damaged := `{"id":"square-75","innerSize":0.8,}`
	if err := os.WriteFile(path, []byte(damaged), 0o644); err != nil {
		t.Fatal(err)
	}
	h := newTestGates(t, dir)
	if rec := do(t, h, "POST", "/api/gates", "", gateBody); rec.Code != http.StatusConflict {
		t.Fatalf("got %d, want 409", rec.Code)
	}
	if got, _ := os.ReadFile(path); string(got) != damaged {
		t.Fatalf("the damaged file was changed to %s", got)
	}
}

// gateShapes repeats a list that lives in the frontend; this keeps them equal.
func TestGateShapesMatchTheFrontend(t *testing.T) {
	src, err := os.ReadFile("../web/js/gates.js")
	if err != nil {
		t.Fatal(err)
	}
	_, body, ok := strings.Cut(strings.ReplaceAll(string(src), "\r\n", "\n"), "export const shapeBuilders = {\n")
	if !ok {
		t.Fatal("shapeBuilders not found in gates.js")
	}
	body, _, _ = strings.Cut(body, "\n};\n")
	found := regexp.MustCompile(`(?m)^  (\w+)\(def\) \{`).FindAllStringSubmatch(body, -1)
	for _, m := range found {
		if !gateShapes[m[1]] {
			t.Errorf("shape %q can be drawn but not created", m[1])
		}
	}
	if len(found) != len(gateShapes) {
		t.Errorf("%d shapes in gates.js, %d in gateShapes", len(found), len(gateShapes))
	}
}
