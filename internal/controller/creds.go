package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/coltonkirsten/a12s/internal/api"
	"github.com/coltonkirsten/a12s/internal/fleet"
)

// credsFile holds credential values in the state volume, mode 0600: anyone who can read it has Docker access, which
// reaches the Controller anyway, and without it every restart would break the Fleet's apps.
const credsFile = "credentials.json"

// credsTimesFile holds when each value last changed, apart from the values so an older Controller still reads them.
const credsTimesFile = "credentials-updated.json"

func (c *Controller) loadCreds() error {
	p := filepath.Join(c.cfg.StateDir, credsFile)
	if data, err := os.ReadFile(filepath.Join(c.cfg.StateDir, credsTimesFile)); err == nil {
		_ = json.Unmarshal(data, &c.credTimes)
	}
	data, err := os.ReadFile(p)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("load credentials: %w", err)
	}
	var m api.Credentials
	if err := json.Unmarshal(data, &m); err != nil {
		return fmt.Errorf("load credentials %s: %w", p, err)
	}
	for name, value := range m {
		if err := checkCredential(name, value); err != nil {
			c.logf("credential %s: the stored value is dropped: %v", name, err)
			delete(m, name)
		}
	}
	c.creds = m
	return nil
}

// checkCredential refuses a value that whoever uses the credential could not.
func checkCredential(name string, value []byte) error {
	if name != claudeLogin {
		return nil
	}
	if err := checkClaudeLogin(value); err != nil {
		return errorf(http.StatusBadRequest, api.ErrInvalid, "%v", err)
	}
	return nil
}

// agentCredsLocked is what agent computers get: every value but the Claude login, which stays with the gate and has a
// stand-in in its place. The stand-in differs only by the kind of login, so replacing a login with another of its
// kind changes nothing in an agent computer.
func (c *Controller) agentCredsLocked() api.Credentials {
	out := maps.Clone(c.creds)
	if v := out[claudeLogin]; len(v) > 0 {
		out[claudeLogin] = standIn(v)
	}
	return out
}

// setCredsLocked merges values into the store and persists it; nil values delete.
func (c *Controller) setCredsLocked(values api.Credentials) error {
	if c.credTimes == nil {
		c.credTimes = map[string]time.Time{}
	}
	now := time.Now().UTC().Truncate(time.Second)
	for k, v := range values {
		switch {
		case v == nil:
			delete(c.creds, k)
			delete(c.credTimes, k)
		case !bytes.Equal(c.creds[k], v):
			c.creds[k] = v
			c.credTimes[k] = now
		}
	}
	data, err := json.Marshal(c.creds)
	if err != nil {
		return err
	}
	if err := writeFileAtomic(filepath.Join(c.cfg.StateDir, credsFile), data, 0o600); err != nil {
		return err
	}
	times, err := json.Marshal(c.credTimes)
	if err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(c.cfg.StateDir, credsTimesFile), times, 0o600)
}

func (c *Controller) credInfoLocked(name string, users []string) api.CredentialInfo {
	info := api.CredentialInfo{Name: name, Set: len(c.creds[name]) > 0, UsedBy: users}
	if t, ok := c.credTimes[name]; ok && info.Set {
		info.UpdatedAt = &t
	}
	if src, ok := c.sourcedLocked(name); ok {
		info.Source = &src
		read := c.sourced[name]
		info.SourceVersion, info.SourceError = read.version, read.err
	}
	return info
}

// credentialUsers names the agent computers and Services that use a credential.
func (c *Controller) credentialUsersLocked(name string) []string {
	var out []string
	if f := c.state.Fleet; f != nil {
		for _, n := range f.ComputerNames() {
			if slices.Contains(f.Computers[n].Credentials, name) {
				out = append(out, n)
			}
		}
		for _, n := range f.ServiceNames() {
			if slices.Contains(f.Services[n].Credentials, name) {
				out = append(out, n)
			}
		}
	}
	return out
}

func (c *Controller) handleCredentials(w http.ResponseWriter, r *http.Request) {
	k := callerOf(r)
	c.mu.Lock()
	names := map[string]bool{}
	for n := range c.creds {
		names[n] = true
	}
	if f := c.state.Fleet; f != nil {
		for n := range f.Credentials {
			names[n] = true
		}
		for _, comp := range f.Computers {
			for _, n := range comp.Credentials {
				names[n] = true
			}
		}
		for _, s := range f.Services {
			for _, n := range s.Credentials {
				names[n] = true
			}
		}
	}
	out := []api.CredentialInfo{}
	for _, n := range slices.Sorted(maps.Keys(names)) {
		if !k.mayCredential(n) {
			continue
		}
		users := slices.DeleteFunc(c.credentialUsersLocked(n), func(u string) bool { return !k.sees(u) })
		out = append(out, c.credInfoLocked(n, users))
	}
	c.mu.Unlock()
	writeJSON(w, http.StatusOK, api.CredentialsResponse{Credentials: out})
}

func (c *Controller) handlePutCredential(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !fleet.ValidCredential(name) {
		writeError(w, http.StatusBadRequest, api.ErrInvalid, "credential name "+name+" must be lowercase letters, digits, - and _")
		return
	}
	if !callerOf(r).mayCredential(name) {
		fail(w, outOfPrefix(callerOf(r), "credential "+name))
		return
	}
	var req api.CredentialRequest
	if !decode(w, r, 1<<20, &req) {
		return
	}
	if req.Value == "" {
		writeError(w, http.StatusBadRequest, api.ErrInvalid, "value is required")
		return
	}
	if err := checkCredential(name, []byte(req.Value)); err != nil {
		fail(w, err)
		return
	}
	c.mu.Lock()
	if src, ok := c.sourcedLocked(name); ok {
		c.mu.Unlock()
		fail(w, sourcedError(name, src))
		return
	}
	err := c.setCredsLocked(api.Credentials{name: []byte(req.Value)})
	users := c.credentialUsersLocked(name)
	info := c.credInfoLocked(name, users)
	c.mu.Unlock()
	if err != nil {
		fail(w, err)
		return
	}
	c.logf("credential %s set by %s", name, callerOf(r).principal)
	if len(users) > 0 {
		// The users pick up the new value: running ones have it injected (the Claude login needs no injection), ones that waited for it start.
		_, err, ok := detached(c, r, func(ctx context.Context) (api.PutFleetResponse, error) {
			// The Controller's own follow-up, not the caller's write: a prefix token's credential may be used outside it.
			return c.applySpec(ctx, func(s *fleet.Spec) (*fleet.Spec, error) { return s, nil }, writeOpts{only: users, by: caller{principal: api.PrincipalLocal}})
		})
		if !ok {
			return
		}
		if err != nil {
			fail(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, info)
}

func (c *Controller) handleDeleteCredential(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !callerOf(r).mayCredential(name) {
		fail(w, outOfPrefix(callerOf(r), "credential "+name))
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if src, ok := c.sourcedLocked(name); ok {
		fail(w, sourcedError(name, src))
		return
	}
	if _, ok := c.creds[name]; !ok {
		fail(w, notFound("credential", name))
		return
	}
	if users := c.credentialUsersLocked(name); len(users) > 0 {
		fail(w, &httpError{status: http.StatusConflict, body: api.Error{Code: api.ErrInUse,
			Message: fmt.Sprintf("credential %s is used by %s", name, strings.Join(users, ", ")),
			Fix:     "remove it from their credentials first"}})
		return
	}
	if err := c.setCredsLocked(api.Credentials{name: nil}); err != nil {
		fail(w, err)
		return
	}
	c.logf("credential %s removed by %s", name, callerOf(r).principal)
	w.WriteHeader(http.StatusNoContent)
}
