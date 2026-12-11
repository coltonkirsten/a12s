package controller

import (
	"net/http"
	"slices"
	"testing"

	"github.com/coltonkirsten/a12s/internal/api"
	"github.com/coltonkirsten/a12s/internal/fleet"
)

func driveNames(t *testing.T, res *http.Response) map[string]api.DriveRow {
	t.Helper()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/drives = %d %+v", res.StatusCode, apiError(t, res))
	}
	rows := map[string]api.DriveRow{}
	for _, d := range decodeBody[api.DrivesResponse](t, res).Drives {
		rows[d.Name] = d
	}
	return rows
}

// A narrow drives token on "test*" sees only those agent computers' drives, may make no other call, and removes a
// drive only once the Fleet no longer declares its agent computer.
func TestDrivesTokenRemovesOnlyOrphanedDrivesInItsScope(t *testing.T) {
	h := newHarness(t)
	h.up(labFleet(t, nil), false)
	res := h.api("POST", "/v1/tokens", `{"name":"janitor","actions":["drives"],"computers":["test*"]}`)
	if res.StatusCode != http.StatusCreated {
		t.Fatalf("create = %d %+v", res.StatusCode, apiError(t, res))
	}
	tok := decodeBody[api.Token](t, res)
	janitor := func(method, path string) *http.Response {
		return h.api(method, path, "", "Authorization", "Bearer "+tok.Secret)
	}

	rows := driveNames(t, janitor("GET", "/v1/drives"))
	if _, ok := rows["home-tester"]; !ok || len(rows) != 1 || rows["home-tester"].Orphaned {
		t.Fatalf("drives = %+v, want only home-tester, not orphaned", rows)
	}
	wantForbidden(t, "remove scout's drive", janitor("DELETE", "/v1/drives/home-scout"))
	wantForbidden(t, "status", janitor("GET", "/v1/status"))
	wantForbidden(t, "remove tester", janitor("DELETE", "/v1/agent-computers/tester"))
	wantForbidden(t, "read the Fleet", janitor("GET", "/v1/fleet"))
	if e := apiError(t, janitor("DELETE", "/v1/drives/home-tester")); e.Code != api.ErrInUse || !h.d.hasDrive("home-tester") {
		t.Fatalf("remove a declared agent computer's drive = %+v, want in_use and the drive kept", e)
	}

	h.up(labFleet(t, func(f *fleet.Fleet) { delete(f.Computers, "tester") }), false)
	if rows := driveNames(t, janitor("GET", "/v1/drives")); !rows["home-tester"].Orphaned {
		t.Fatalf("drives = %+v, want home-tester orphaned", rows)
	}
	if r := janitor("DELETE", "/v1/drives/home-tester"); r.StatusCode != http.StatusNoContent || h.d.hasDrive("home-tester") {
		t.Fatalf("remove orphaned home-tester = %d %+v", r.StatusCode, apiError(t, r))
	}
	if !h.d.hasDrive("home-scout") {
		t.Fatal("scout's drive is untouched")
	}
}

// A prefix token lists and removes orphaned drives inside its prefix, and nothing else.
func TestPrefixTokenDrives(t *testing.T) {
	h, biz := prefixHarness(t)
	if r := biz("PUT", "/v1/agent-computers/biz-a", bizSpec+`}`); r.StatusCode != 200 {
		t.Fatalf("create = %d %+v", r.StatusCode, apiError(t, r))
	}
	if e := apiError(t, biz("DELETE", "/v1/drives/home-biz-a", "")); e.Code != api.ErrInUse {
		t.Fatalf("remove a live agent computer's drive = %+v, want in_use", e)
	}
	if r := biz("DELETE", "/v1/agent-computers/biz-a", ""); r.StatusCode != 200 {
		t.Fatalf("remove biz-a = %d", r.StatusCode)
	}
	rows := driveNames(t, biz("GET", "/v1/drives", ""))
	names := []string{}
	for n := range rows {
		names = append(names, n)
	}
	if !slices.Equal(names, []string{"home-biz-a"}) || !rows["home-biz-a"].Orphaned {
		t.Fatalf("drives = %+v, want only home-biz-a, orphaned", rows)
	}
	wantOutOfPrefix(t, "remove scout's drive", biz("DELETE", "/v1/drives/home-scout", ""))
	if r := biz("DELETE", "/v1/drives/home-biz-a", ""); r.StatusCode != http.StatusNoContent || h.d.hasDrive("home-biz-a") {
		t.Fatalf("remove orphaned home-biz-a = %d %+v", r.StatusCode, apiError(t, r))
	}
}

func TestTokenComputerPrefixes(t *testing.T) {
	h := newHarness(t)
	h.up(labFleet(t, nil), false)
	for body, want := range map[string]int{
		`{"name":"a","actions":["status"],"computers":["test*"]}`:  http.StatusCreated,
		`{"name":"b","actions":["status"],"computers":["*"]}`:      http.StatusCreated,
		`{"name":"c","actions":["status"],"computers":["Te*"]}`:    http.StatusBadRequest,
		`{"name":"d","actions":["status"],"computers":["t*st"]}`:   http.StatusBadRequest,
		`{"name":"e","actions":["status"],"computers":["test**"]}`: http.StatusBadRequest,
	} {
		if r := h.api("POST", "/v1/tokens", body); r.StatusCode != want {
			t.Errorf("%s = %d, want %d", body, r.StatusCode, want)
		}
	}
}
