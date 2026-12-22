package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/coltonkirsten/a12s/internal/api"
	"github.com/coltonkirsten/a12s/internal/computerd"
	"github.com/coltonkirsten/a12s/internal/driver"
)

type runtime struct {
	phase         api.Phase
	failure       *api.Failure
	waiting       *api.Waiting
	activeTurn    string
	resumePending bool
	// background is computerd's live background task count: work the harness runs between Turns.
	background int
	// disk is the home drive's use at computerd's last status.
	disk *api.DiskUsage
	// identity is the cloud principal the Driver last reported for it.
	identity string
	// transition is set while the Controller itself stops, stages or
	// removes the Computer: deaths seen then are expected.
	transition   bool
	cancelEvents context.CancelFunc
	lastEventID  string
	credsHash    string
	// storedSeq is the journal seq of the last event the Controller folded into Turn history; storedCh, made
	// by a waiter, is closed when it moves.
	storedSeq int64
	storedCh  chan struct{}
	// admit is held from a prompt's admission check until computerd accepts it; closed (guarded
	// by Controller.mu) stops admission while the Controller stops or restages the Computer.
	admit  sync.Mutex
	closed bool
	// idleSince is when the current idle run began (zero: not idle); powerBusy marks a
	// power-policy action in flight.
	idleSince time.Time
	powerBusy bool
}

// closeAdmission stops new prompts and waits for one being admitted:
// afterwards computerd's status shows every accepted turn.
func (c *Controller) closeAdmission(name string) {
	c.mu.Lock()
	r := c.rtLocked(name)
	c.mu.Unlock()
	r.admit.Lock()
	c.mu.Lock()
	r.closed = true
	c.mu.Unlock()
	r.admit.Unlock()
}

func (c *Controller) openAdmission(name string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rtLocked(name).closed = false
}

// confirm reads the Computer back through Observe until want holds: a Driver call returning
// is not proof that it took effect.
func (c *Controller) confirm(ctx context.Context, name, what string, want func(st driver.ComputerState, exists bool) bool) error {
	deadline := time.Now().Add(c.timing.ReadBack)
	for {
		st, exists, err := c.observeOne(ctx, name)
		if err == nil && want(st, exists) {
			return nil
		}
		if time.Now().After(deadline) {
			if err == nil {
				err = fmt.Errorf("observed generation %d, power %s, exists %v", st.Generation, st.Power, exists)
			}
			return fmt.Errorf("%s: %s not observed: %w", name, what, err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(c.timing.Poll):
		}
	}
}

func (c *Controller) rtLocked(name string) *runtime {
	r := c.rt[name]
	if r == nil {
		r = &runtime{phase: api.PhaseProvisioning}
		c.rt[name] = r
	}
	return r
}

func (c *Controller) setPhase(name string, phase api.Phase, failure *api.Failure) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.setPhaseLocked(name, phase, failure)
}

func (c *Controller) setPhaseLocked(name string, phase api.Phase, failure *api.Failure) {
	c.setStateLocked(name, phase, failure, nil)
}

// setStateLocked also tells GET /v1/events; the hub has its own lock and never blocks.
func (c *Controller) setStateLocked(name string, phase api.Phase, failure *api.Failure, waiting *api.Waiting) {
	r := c.rtLocked(name)
	if r.phase == phase && (failure == nil) == (r.failure == nil) && (failure == nil || *failure == *r.failure) &&
		sameWaiting(waiting, r.waiting) {
		return
	}
	switch {
	case failure != nil:
		c.logf("%s: %s -> Error: %s (retryable: %v)", name, r.phase, failure.Reason, failure.Retryable)
	case waiting != nil:
		c.logf("%s: %s -> %s: %s", name, r.phase, phase, waiting)
	default:
		c.logf("%s: %s -> %s", name, r.phase, phase)
	}
	r.phase, r.failure, r.waiting = phase, failure, waiting
	if phase != api.PhaseBusy {
		r.activeTurn = ""
	}
	if c.hub != nil {
		c.publishControllerEvent(name, api.EventPhase, api.PhaseData{Phase: phase, Error: failure, Waiting: waiting}, nil, nil)
	}
}

// waitForCredentials leaves the Computer stopped in Provisioning; setting the credentials starts it.
func (c *Controller) waitForCredentials(name string, missing []string) error {
	c.mu.Lock()
	w := credentialWait(missing, c.sourcesLocked())
	c.setStateLocked(name, api.PhaseProvisioning, nil, w)
	c.mu.Unlock()
	return &credentialsMissing{w}
}

func (c *Controller) fail(name string, err error, retryable bool) error {
	c.setPhase(name, api.PhaseError, &api.Failure{Reason: err.Error(), Retryable: retryable})
	return err
}

func (c *Controller) phase(name string) api.Phase {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.rtLocked(name).phase
}

func (c *Controller) setTransition(name string, on bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.rtLocked(name).transition = on
}

// credsHash returns "" when some credential material is missing.
func credsHash(names []string, values api.Credentials) string {
	sorted := append([]string(nil), names...)
	sort.Strings(sorted)
	h := sha256.New()
	for _, n := range sorted {
		v := values[n]
		if len(v) == 0 {
			return ""
		}
		fmt.Fprintf(h, "%s %d\n", n, len(v))
		h.Write(v)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// removeFromDriver withdraws the certificate before the Computer goes, and reads the removal back.
func (c *Controller) removeFromDriver(ctx context.Context, name string) error {
	c.unregisterCert(KindComputer, name)
	if err := c.drv.RemoveComputer(ctx, name); err != nil {
		return err
	}
	return c.confirm(ctx, name, "removal", func(_ driver.ComputerState, exists bool) bool { return !exists })
}

func (c *Controller) observeOne(ctx context.Context, name string) (driver.ComputerState, bool, error) {
	obs, err := c.drv.Observe(ctx)
	if err != nil {
		return driver.ComputerState{}, false, err
	}
	st, ok := obs.Computers[name]
	return st, ok, nil
}

func (c *Controller) start(ctx context.Context, name string) error {
	c.mu.Lock()
	comp := c.state.Fleet.Computers[name]
	gen := c.state.Computers[name].Generation
	missing := missingCredentials(comp.Credentials, c.creds)
	c.mu.Unlock()
	if len(missing) > 0 {
		return c.waitForCredentials(name, missing)
	}
	c.setPhase(name, api.PhaseStarting, nil)
	if err := c.drv.SetPower(ctx, name, driver.PowerAwake, gen); err != nil {
		return c.fail(name, err, true)
	}
	c.client(name).CloseIdleConnections()
	if err := c.inject(ctx, name, true); err != nil {
		return c.fail(name, err, true)
	}
	c.mu.Lock()
	c.rtLocked(name).credsHash = credsHash(comp.Credentials, c.agentCredsLocked())
	c.mu.Unlock()
	st, err := c.waitReady(ctx, name)
	if err == nil {
		err = c.confirmRunning(ctx, name, gen)
	}
	if err != nil {
		return c.fail(name, err, true)
	}
	c.observeStatus(name, st)
	c.openAdmission(name)
	c.subscribe(name)
	c.kick(name)
	return nil
}

func (c *Controller) confirmRunning(ctx context.Context, name string, gen int64) error {
	return c.confirm(ctx, name, fmt.Sprintf("generation %d running", gen), func(st driver.ComputerState, exists bool) bool {
		return exists && st.Generation == gen && st.Power == driver.PowerAwake && st.Running
	})
}

func (c *Controller) waitReady(ctx context.Context, name string) (api.ComputerdStatus, error) {
	deadline := time.Now().Add(c.timing.ReadyTimeout)
	cl := c.client(name)
	var last error
	for {
		sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		st, err := cl.Status(sctx)
		cancel()
		if err == nil && st.Phase != "starting" {
			return st, nil
		}
		if err == nil {
			err = errors.New("computerd is starting")
		} else if obs, ok, oerr := c.observeOne(ctx, name); oerr == nil && (!ok || !obs.Running) {
			reason := "container is not running"
			if ok && obs.Failure != "" {
				reason = "container " + obs.Failure
			}
			return st, errors.New(reason)
		}
		last = err
		if time.Now().After(deadline) {
			return st, fmt.Errorf("computerd did not become ready within %s: %v", c.timing.ReadyTimeout, last)
		}
		select {
		case <-ctx.Done():
			return st, ctx.Err()
		case <-time.After(c.timing.Poll):
		}
	}
}

// recordStatus persists computerd's session and resumePending so an asleep Computer shows them.
func (c *Controller) recordStatus(name string, st api.ComputerdStatus) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.recordStatusLocked(name, st)
}

func (c *Controller) recordStatusLocked(name string, st api.ComputerdStatus) {
	r := c.rtLocked(name)
	r.resumePending = st.ResumePending
	r.disk = st.Disk
	r.background = 0
	if st.Background != nil {
		r.background = st.Background.Tasks
	}
	rec := c.state.Computers[name]
	if rec == nil {
		return
	}
	changed := rec.ResumePending != st.ResumePending
	rec.ResumePending = st.ResumePending
	if st.Session != "" && rec.Session != st.Session {
		rec.Session, changed = st.Session, true
	}
	if changed {
		_ = c.saveLocked()
	}
}

func (c *Controller) finalStatus(ctx context.Context, name string) {
	sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if st, err := c.client(name).Status(sctx); err == nil {
		c.recordStatus(name, st)
	}
}

func (c *Controller) observeStatus(name string, st api.ComputerdStatus) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.recordStatusLocked(name, st)
	r := c.rtLocked(name)
	if r.transition {
		return
	}
	if st.Phase == api.ComputerdDiskFull {
		c.setPhaseLocked(name, api.PhaseError, &api.Failure{Reason: diskFullReason(st.Disk), Retryable: true})
		r.activeTurn = ""
		return
	}
	phase := api.PhaseReady
	switch {
	case st.Phase == "busy" || st.ActiveTurn != "":
		phase = api.PhaseBusy
	case st.Phase == "starting":
		phase = api.PhaseStarting
	case st.Phase == "stopping":
		phase = api.PhaseStopping
	}
	c.setPhaseLocked(name, phase, nil)
	r.activeTurn = st.ActiveTurn
}

func (c *Controller) subscribe(name string) {
	ctx, cancel := context.WithCancel(c.ctx)
	c.mu.Lock()
	r := c.rtLocked(name)
	if r.cancelEvents != nil {
		r.cancelEvents()
	}
	r.cancelEvents = cancel
	c.mu.Unlock()
	c.spawn(func() { c.followEvents(ctx, name) })
}

func (c *Controller) stopEvents(name string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if r := c.rt[name]; r != nil && r.cancelEvents != nil {
		r.cancelEvents()
		r.cancelEvents = nil
	}
}

func (c *Controller) followEvents(ctx context.Context, name string) {
	cl := c.client(name)
	for ctx.Err() == nil {
		c.mu.Lock()
		last := c.rtLocked(name).lastEventID
		c.mu.Unlock()
		s, err := cl.Events(ctx, last, "")
		if err == nil {
			// The stream is open, so nothing after this status is missed.
			if st, err := cl.Status(ctx); err == nil {
				c.observeStatus(name, st)
				c.maybeApplyStaged(name)
			}
			c.readEvents(name, s)
			s.Close()
		}
		select {
		case <-ctx.Done():
		case <-time.After(c.timing.Poll):
		}
	}
}

func (c *Controller) readEvents(name string, s *computerd.Stream) {
	for {
		m, err := s.Next()
		if err != nil {
			return
		}
		if m.Event == api.SSEHead {
			// A first subscription has no cursor and starts live: take
			// the head as the cursor, so a reconnect after a malformed
			// first event fetches that event again instead of starting
			// at a later head.
			var head struct {
				Seq *int64 `json:"seq"`
			}
			if json.Unmarshal(m.Data, &head) != nil || head.Seq == nil || *head.Seq < 0 {
				return
			}
			c.mu.Lock()
			if r := c.rtLocked(name); r.lastEventID == "" {
				r.lastEventID = strconv.FormatInt(*head.Seq, 10)
			}
			c.mu.Unlock()
			continue
		}
		if m.Event == api.SSEStatus {
			c.refresh(name)
			continue
		}
		if m.Event != "" {
			continue
		}
		ev, err := m.Decode()
		if err != nil || m.ID == "" || ev.Seq == 0 || ev.Type == "" {
			// Never skip a malformed event: end this stream, and the next
			// one starts again from the last good cursor.
			return
		}
		// The cursor moves only past an event that decoded, so a damaged
		// one is fetched again on the next connection instead of skipped.
		if m.ID != "" {
			c.mu.Lock()
			c.rtLocked(name).lastEventID = m.ID
			c.mu.Unlock()
		}
		// Clients read Turn history once they see turn.finished: store the Turn before the event is published.
		c.foldTurn(name, ev)
		c.markStored(name, ev.Seq)
		c.hub.publish(hubEvent{name: name, data: eventData(name, m.Data)})
		switch ev.Type {
		case api.EventTurnStarted:
			c.mu.Lock()
			if r := c.rtLocked(name); !r.transition {
				c.setPhaseLocked(name, api.PhaseBusy, nil)
				r.activeTurn = ev.Turn
			}
			if rec := c.state.Computers[name]; rec != nil && ev.Session != "" && rec.Session != ev.Session {
				rec.Session = ev.Session
				_ = c.saveLocked()
			}
			c.mu.Unlock()
			// A Turn may take Messages that wait (inbox.duringTurn: steer).
			c.kick(name)
		case api.EventTurnFinished:
			// computerd may already run another Turn (one its harness started by itself, or one queued behind it).
			if st, err := c.statusNow(name); err == nil {
				c.observeStatus(name, st)
			} else {
				c.mu.Lock()
				if r := c.rtLocked(name); !r.transition && r.phase == api.PhaseBusy {
					c.setPhaseLocked(name, api.PhaseReady, nil)
				}
				c.mu.Unlock()
			}
			c.maybeApplyStaged(name)
			c.kick(name)
			if ev.Turn != "" {
				c.spawn(func() { c.afterTurn(name, ev.Turn) })
			}
		case api.EventHarnessRestarted:
			// computerd was busy with no Turn while it restarted: read it again, and apply a staged
			// generation or run the continuation this boundary owes.
			c.refresh(name)
		case api.EventTurnDispatched, api.EventTurnSteered:
			c.kick(name)
		case api.EventTaskStarted, api.EventTaskFinished:
			if ev.Type == api.EventTaskFinished {
				c.reportTimeLimit(name, ev)
			}
			if st, err := c.statusNow(name); err == nil {
				c.observeStatus(name, st)
			}
			c.maybeApplyStaged(name)
		case api.EventContinuationAbandoned:
			var ab struct {
				Cancelled bool `json:"cancelled"`
			}
			_ = json.Unmarshal(ev.Data, &ab)
			if c.inbox != nil && !ab.Cancelled {
				if err := c.inbox.Hold(c.ctx, name, api.HoldResumeFailed, "the restart_harness continuation failed before the harness received it: a12s inbox resume "+name+" (--new for a fresh session)", "controller"); err != nil {
					c.logf("%s: hold: %v", name, err)
				}
			}
		case api.EventSessionChanged:
			// to is null when the session ended without a successor (its harness was switched).
			var d struct {
				To *string `json:"to"`
			}
			if json.Unmarshal(ev.Data, &d) == nil {
				to := ""
				if d.To != nil {
					to = *d.To
				}
				c.mu.Lock()
				if rec := c.state.Computers[name]; rec != nil && rec.Session != to {
					rec.Session = to
					_ = c.saveLocked()
				}
				c.mu.Unlock()
			}
		case api.EventResumeFailed:
			c.mu.Lock()
			c.rtLocked(name).resumePending = true
			if rec := c.state.Computers[name]; rec != nil && !rec.ResumePending {
				rec.ResumePending = true
				_ = c.saveLocked()
			}
			c.mu.Unlock()
		case api.EventLifecycle:
			// computerd journals lifecycle ready when it starts again after a full disk.
			c.refresh(name)
		case api.EventDiskUsage:
			c.reportDiskHigh(name, ev)
		}
	}
}

// refresh reads computerd's status into the phase, and does what a Ready agent computer is owed.
func (c *Controller) refresh(name string) {
	if st, err := c.statusNow(name); err == nil {
		c.observeStatus(name, st)
		c.maybeApplyStaged(name)
		c.kick(name)
	}
}

func (c *Controller) statusNow(name string) (api.ComputerdStatus, error) {
	ctx, cancel := context.WithTimeout(c.ctx, 5*time.Second)
	defer cancel()
	return c.client(name).Status(ctx)
}

// stopSettle bounds afterStop: a stopped harness exits within seconds (computerd kills it after 15s at most).
const stopSettle = 30 * time.Second

// afterStop watches a stopped session until its background work is gone, then treats that as the idle boundary
// it is. computerd reports the stopped tasks while the harness still counts them, and the count drops when the
// harness exits, with no event: a change staged behind that work would otherwise wait for an event that never
// comes, and hold the inbox with it.
func (c *Controller) afterStop(name string) {
	deadline := time.Now().Add(stopSettle)
	for time.Now().Before(deadline) {
		select {
		case <-c.ctx.Done():
			return
		case <-time.After(c.timing.Poll):
		}
		st, err := c.statusNow(name)
		if err != nil {
			continue
		}
		c.observeStatus(name, st)
		if st.Background == nil || st.Background.Tasks == 0 {
			c.maybeApplyStaged(name)
			c.kick(name)
			return
		}
	}
}

func (c *Controller) maybeApplyStaged(name string) {
	c.mu.Lock()
	rec := c.state.Computers[name]
	r := c.rtLocked(name)
	due := rec != nil && rec.pending() && r.phase == api.PhaseReady && !r.transition && r.background == 0
	c.mu.Unlock()
	if due {
		c.spawn(func() { c.applyStaged(name) })
	}
}

// attach picks up a Computer already running after a Controller restart; credentials already
// injected stay in its tmpfs.
func (c *Controller) attach(ctx context.Context, name string) error {
	sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	st, err := c.client(name).Status(sctx)
	if err != nil {
		return err
	}
	c.mu.Lock()
	gen := c.state.Computers[name].Generation
	c.mu.Unlock()
	if err := c.confirmRunning(ctx, name, gen); err != nil {
		return err
	}
	c.observeStatus(name, st)
	c.openAdmission(name)
	c.subscribe(name)
	c.kick(name)
	return nil
}

// sleep closes admission, interrupts the active turn, allows a bounded flush, then stops the Computer.
func (c *Controller) sleep(ctx context.Context, name string) error {
	c.mu.Lock()
	rec := c.state.Computers[name]
	rec.DesiredPower = driver.PowerAsleep
	err := c.saveLocked()
	c.mu.Unlock()
	if err != nil {
		return err
	}
	if err := c.powerOff(ctx, name); err != nil {
		return err
	}
	c.setPhase(name, api.PhaseAsleep, nil)
	return nil
}

// withdrawCredentials stops a running Computer whose credentials lost their value, so nothing keeps using the old
// one, and leaves it waiting for them in Provisioning.
func (c *Controller) withdrawCredentials(ctx context.Context, name string, missing []string) error {
	if err := c.powerOff(ctx, name); err != nil {
		return err
	}
	c.logf("%s: stopped: credentials %v have no value", name, missing)
	return c.waitForCredentials(name, missing)
}

// powerOff stops the Computer after settling its open work, keeping its desired power.
func (c *Controller) powerOff(ctx context.Context, name string) error {
	c.closeAdmission(name)
	obs, ok, err := c.observeOne(ctx, name)
	if err != nil {
		return err
	}
	if !ok || obs.Power != driver.PowerAwake {
		c.stopEvents(name)
		return nil
	}
	c.setPhase(name, api.PhaseStopping, nil)
	c.setTransition(name, true)
	defer c.setTransition(name, false)
	c.interrupt(ctx, name, c.timing.SleepFlush)
	// A claimed, undispatched Batch is returned; a dispatched one is delivered.
	// computerd is still up to answer.
	c.settleOpen(ctx, name)
	c.finalStatus(ctx, name)
	c.stopEvents(name)
	if err := c.stop(ctx, name, obs.Generation); err != nil {
		return c.fail(name, err, true)
	}
	return nil
}

// stop: the Computer's certificate is refused before the stop is issued.
func (c *Controller) stop(ctx context.Context, name string, gen int64) error {
	c.unregisterCert(KindComputer, name)
	if err := c.drv.SetPower(ctx, name, driver.PowerAsleep, gen); err != nil {
		return err
	}
	return c.confirm(ctx, name, "power asleep", func(st driver.ComputerState, exists bool) bool {
		return !exists || st.Power == driver.PowerAsleep
	})
}

// interrupt stops the active turn, if any, and waits up to grace for it
// to finish. It reports whether the Computer is idle.
func (c *Controller) interrupt(ctx context.Context, name string, grace time.Duration) bool {
	cl := c.client(name)
	deadline := time.Now().Add(grace)
	stopped := ""
	for {
		sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		st, err := cl.Status(sctx)
		cancel()
		if err != nil {
			return false
		}
		if st.ActiveTurn == "" && st.Phase != "busy" {
			return true
		}
		if st.ActiveTurn != "" && st.ActiveTurn != stopped {
			sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			if err := cl.Stop(sctx, st.ActiveTurn); err != nil {
				c.logf("%s: stop turn %s: %v", name, st.ActiveTurn, err)
			}
			cancel()
			stopped = st.ActiveTurn
		}
		if time.Now().After(deadline) {
			return false
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(c.timing.Poll):
		}
	}
}

func (c *Controller) watch(ctx context.Context) {
	for ctx.Err() == nil {
		events, err := c.drv.Watch(ctx)
		if err != nil {
			c.logf("watch: %v", err)
		} else {
			for ev := range events {
				if ev.Service {
					if ev.Type == driver.EventDied {
						c.spawn(func() { c.serviceDied(ev) })
					}
					continue
				}
				switch ev.Type {
				case driver.EventDied:
					c.spawn(func() { c.died(ev) })
				case driver.EventRemoved:
					c.removed(ev)
				}
			}
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
}

func (c *Controller) unexpected(ev driver.Event) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec := c.state.Computers[ev.Computer]
	r := c.rt[ev.Computer]
	// One whose credentials lost their value was stopped for that, and waits for them instead of restarting.
	return rec != nil && r != nil && !r.transition && rec.DesiredPower == driver.PowerAwake && ev.Generation == rec.Generation &&
		c.state.Fleet != nil && len(missingCredentials(c.state.Fleet.Computers[ev.Computer].Credentials, c.creds)) == 0
}

func (c *Controller) removed(ev driver.Event) {
	if c.unexpected(ev) {
		c.unregisterCert(KindComputer, ev.Computer)
		c.stopEvents(ev.Computer)
		_ = c.fail(ev.Computer, errors.New("container was removed outside a12s; run a12s up"), true)
	}
}

// died restarts with backoff; after MaxRestarts the Computer stays in Error until an operator acts.
func (c *Controller) died(ev driver.Event) {
	if !c.unexpected(ev) {
		return
	}
	name := ev.Computer
	defer c.lockComputer(name)()
	if !c.unexpected(ev) {
		return
	}
	ctx := c.ctx
	if obs, ok, err := c.observeOne(ctx, name); err != nil || !ok || obs.Running || obs.Generation != ev.Generation {
		return // alive again, gone, or replaced
	}
	c.stopEvents(name)
	c.unregisterCert(KindComputer, name) // dead: its certificate goes before the restart
	c.mu.Lock()
	rec := c.state.Computers[name]
	if rec.Restarts >= c.timing.MaxRestarts {
		c.mu.Unlock()
		_ = c.fail(name, fmt.Errorf("died %d times (exit %d); run a12s wake to retry", rec.Restarts+1, ev.ExitCode), true)
		return
	}
	rec.Restarts++
	n := rec.Restarts
	_ = c.saveLocked()
	c.mu.Unlock()
	c.logf("%s: died (exit %d); restart %d of %d", name, ev.ExitCode, n, c.timing.MaxRestarts)
	c.setPhase(name, api.PhaseStarting, nil)
	select {
	case <-ctx.Done():
		return
	case <-time.After(c.timing.RestartBackoff << (n - 1)):
	}
	_ = c.start(ctx, name)
}
