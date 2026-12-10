package controller

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/coltonkirsten/a12s/internal/api"
	"github.com/coltonkirsten/a12s/internal/computerd"
	"github.com/coltonkirsten/a12s/internal/fleet"
	"github.com/coltonkirsten/a12s/internal/inbox"
)

// postTimeout bounds a Turn POST; a slower answer is "outcome unknown" and settled from the journal.
const postTimeout = 10 * time.Second

// drainState coalesces drain requests for one Computer: one drainer runs,
// and a kick while it runs makes it go around once more.
type drainState struct {
	running, again bool
}

// kick runs on every enqueue, eligibility transition and Controller start.
func (c *Controller) kick(name string) {
	c.mu.Lock()
	if c.drains == nil {
		c.drains = map[string]*drainState{}
	}
	d := c.drains[name]
	if d == nil {
		d = &drainState{}
		c.drains[name] = d
	}
	if d.running {
		d.again = true
		c.mu.Unlock()
		return
	}
	d.running = true
	c.mu.Unlock()
	if !c.spawn(func() {
		for {
			retry := c.drainOnce(name)
			c.mu.Lock()
			if !d.again {
				d.running = false
				c.mu.Unlock()
				if retry {
					c.kickLater(name)
				}
				return
			}
			d.again = false
			c.mu.Unlock()
		}
	}) {
		c.mu.Lock()
		d.running = false
		c.mu.Unlock()
	}
}

func (c *Controller) kickLater(name string) {
	c.spawn(func() {
		select {
		case <-c.ctx.Done():
		case <-time.After(c.timing.Poll * 20):
			c.kick(name)
		}
	})
}

func (c *Controller) kickAll() {
	c.mu.Lock()
	var names []string
	if c.state.Fleet != nil {
		names = c.state.Fleet.ComputerNames()
	}
	c.mu.Unlock()
	for _, n := range names {
		c.kick(n)
	}
}

// drainOnce is one idle boundary: settle any claimed Batch, leave a staged generation to
// applyStaged, run an owed continuation, then claim and POST the next Batch.
func (c *Controller) drainOnce(name string) (retry bool) {
	if c.inbox == nil {
		return false
	}
	ctx := c.ctx
	c.mu.Lock()
	known := c.state.Fleet != nil
	steer := false
	if known {
		_, known = c.state.Fleet.Computers[name]
		steer = known && c.state.Fleet.ResolveInbox(name).DuringTurn == fleet.InboxSteer
	}
	c.mu.Unlock()
	if !known {
		return false
	}
	unlock := c.lockComputer(name)
	defer unlock()

	// Settle first: a restart never delivers newer Messages ahead of older claimed ones.
	settled, retry := c.settleOpen(ctx, name)
	if !settled {
		return retry
	}
	// Ended Messages are sealed in the journal before the next drain.
	if c.flushJournal(ctx, name) {
		retry = true
	}
	reason, st := c.deliverable(ctx, name)
	switch {
	case reason == "continuation":
		// Work already in progress runs before the inbox, unless an operator asked for a new
		// session (`inbox resume --new`), which has nothing to continue.
		if ov, err := c.inbox.SessionOverride(ctx, name); err == nil && ov == api.SessionNew {
			cctx, cancel := context.WithTimeout(ctx, postTimeout)
			id, err := c.client(name).CancelContinuation(cctx, "cancelled by a12s inbox resume --new")
			cancel()
			if err != nil {
				c.logf("%s: cancel continuation: %v", name, err)
				return true
			}
			c.logf("%s: continuation %s cancelled (inbox resume --new)", name, id)
			return true
		}
		c.runContinuation(ctx, name, st.Continuation)
		return false
	case reason == "unreachable":
		return true
	case reason == "busy" && steer && st.SteerTurn != "":
		return c.steerOnce(ctx, name, st.SteerTurn) || retry
	case reason == "busy" && st.ActiveTurn == "":
		// Busy with no Turn (a harness restart) ends without an event: look again.
		return true
	case reason == "staged":
		// Whoever finds the Computer idle behind a staged generation starts the apply, so no idle
		// boundary (one that ends without an event, like a harness restart) can leave it waiting.
		c.maybeApplyStaged(name)
		return retry
	case reason == "asleep":
		// An enqueue, a hold lifted or credentials loaded: wake on policy.
		c.maybeAutoWake(ctx, name)
		return retry
	case reason != "":
		return retry
	}
	b, err := c.inbox.Claim(ctx, name)
	if err != nil {
		c.logf("%s: claim: %v", name, err)
		return true
	}
	if b == nil {
		return retry
	}
	c.logf("%s: claimed %s (%d messages)", name, b.ID, len(b.Request.Inbox.Messages))
	outcome := c.postBatch(ctx, name, b)
	return outcome == postUnknown
}

// deliverable says why a Computer can't take a Batch now ("" if it can):
// busy, asleep, not_ready, held, continuation (owed), staged (a generation applies first), unreachable. It needs
// the Computer's lock.
func (c *Controller) deliverable(ctx context.Context, name string) (string, api.ComputerdStatus) {
	c.mu.Lock()
	rt := c.rtLocked(name)
	phase, closed, transition := rt.phase, rt.closed, rt.transition
	staged := false
	if rec := c.state.Computers[name]; rec != nil {
		staged = rec.pending()
	}
	c.mu.Unlock()
	switch {
	case phase == api.PhaseAsleep || phase == api.PhaseStopping:
		return "asleep", api.ComputerdStatus{}
	case (phase != api.PhaseReady && phase != api.PhaseBusy) || closed || transition:
		return "not_ready", api.ComputerdStatus{}
	}
	if held, _, err := c.inbox.Held(ctx, name); err == nil && held {
		return "held", api.ComputerdStatus{}
	}
	// Busy is asked of computerd, never taken from the last read: computerd is busy without a Turn
	// while it restarts the harness (credentials applied at the idle boundary), and that ends with no event.
	sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	st, err := c.client(name).Status(sctx)
	cancel()
	if err == nil {
		c.observeStatus(name, st)
	}
	switch {
	case err != nil:
		return "unreachable", st
	case st.ActiveTurn != "" || st.Phase == "busy":
		return "busy", st
	case st.Phase != "ready":
		return "not_ready", st
	case st.Continuation != "":
		// Work in progress (a restart_harness continuation) runs before a staged generation, which
		// waits for it like any Turn (busy counts an owed continuation).
		return "continuation", st
	case staged && (st.Background == nil || st.Background.Tasks == 0):
		// Idle: a staged generation applies first. While background work runs it can't apply, and the
		// inbox keeps flowing: a task that never ends must not hold Messages too.
		return "staged", st
	}
	return "", st
}

// steerOnce hands the next Batch to the running Turn. The claim never takes a fresh Message, and none while a
// session override waits: those need the idle boundary.
func (c *Controller) steerOnce(ctx context.Context, name, turn string) (retry bool) {
	b, err := c.inbox.ClaimSteer(ctx, name, turn)
	if err != nil {
		c.logf("%s: claim for turn %s: %v", name, turn, err)
		return true
	}
	if b == nil {
		return false
	}
	c.logf("%s: claimed %s (%d messages) for running turn %s", name, b.ID, len(b.Request.Inbox.Messages), turn)
	c.mu.Lock()
	rt := c.rtLocked(name)
	c.mu.Unlock()
	rt.admit.Lock()
	defer rt.admit.Unlock()
	c.mu.Lock()
	closed := rt.closed
	c.mu.Unlock()
	if closed {
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "not_ready"})
		return false
	}
	if held, _, err := c.inbox.Held(ctx, name); err != nil || held {
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "held"})
		return false
	}
	_, retry = c.settleSteer(ctx, name, b)
	return retry
}

// settleSteer POSTs a Batch claimed for a running Turn, or replays the POST, and settles it from the outcome:
// joined is delivered in that Turn; a Turn of its own settles like any Batch's; a Batch the harness never received
// goes back to pending without counting an attempt, since its Messages did nothing wrong. Pending waits.
func (c *Controller) settleSteer(ctx context.Context, name string, b *inbox.Batch) (done, retry bool) {
	req := api.TurnInboxRequest{RequestID: b.ID, Prompt: b.Request.Prompt, Inbox: b.Request.Inbox, LookupOnly: b.FencePassed(time.Now())}
	pctx, cancel := context.WithTimeout(ctx, postTimeout)
	res, err := c.client(name).DeliverToTurn(pctx, b.SteerTurn, req)
	cancel()
	var ce *computerd.Error
	switch {
	case err == nil:
	case errors.As(err, &ce) && ce.Status == http.StatusConflict && !strings.Contains(ce.Message, "requestId"):
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "turn_ended"})
		return true, false
	case errors.As(err, &ce) && (ce.Status == http.StatusServiceUnavailable || ce.Status == http.StatusNotFound):
		reason := "not_ready"
		if ce.Status == http.StatusNotFound {
			reason = "refused"
		}
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: reason})
		return true, false
	default:
		c.logf("%s: POST %s into turn %s: %v (settling later)", name, b.ID, b.SteerTurn, err)
		return false, true
	}
	switch res.Outcome {
	case api.InboxJoined:
		if err := c.inbox.Deliver(ctx, b.ID, res.TurnID, "", ""); err != nil {
			c.logf("%s: deliver %s: %v", name, b.ID, err)
			return false, true
		}
		c.logf("%s: %s joined running turn %s", name, b.ID, res.TurnID)
		return true, false
	case api.InboxStarted:
		if err := c.inbox.Accept(ctx, b.ID, res.StartedTurn); err != nil {
			c.logf("%s: accept %s: %v", name, b.ID, err)
			return false, true
		}
		b.Turn, b.State = res.StartedTurn, inbox.BatchAccepted
		c.logf("%s: turn %s ended first; %s runs as turn %s", name, b.SteerTurn, b.ID, res.StartedTurn)
		return c.settleBatch(ctx, name, b)
	case api.InboxMissed:
		c.logf("%s: %s not received by turn %s: %s", name, b.ID, b.SteerTurn, res.Reason)
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "turn_ended"})
		return true, false
	}
	// The harness takes the Batch in at the Turn's next tool boundary, or runs it once the Turn ends.
	return false, true
}

type postOutcome int

const (
	postAccepted postOutcome = iota
	postReturned             // computerd refused before acceptance; the Batch went back
	postUnknown              // no answer: settle from the journal later
)

// postBatch holds the admission gate so a sleep or restage that closes it next sees the Turn.
func (c *Controller) postBatch(ctx context.Context, name string, b *inbox.Batch) postOutcome {
	c.mu.Lock()
	rt := c.rtLocked(name)
	c.mu.Unlock()
	rt.admit.Lock()
	defer rt.admit.Unlock()
	c.mu.Lock()
	closed := rt.closed
	c.mu.Unlock()
	if closed {
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "not_ready"})
		return postReturned
	}
	// A hold set after the claim wins: holds take this same gate.
	if held, _, err := c.inbox.Held(ctx, name); err != nil || held {
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "held"})
		return postReturned
	}
	// Even the first POST respects the deadline fence: a Controller paused
	// between claim and POST past notAfter must not start expired work.
	req := b.Request
	if b.FencePassed(time.Now()) {
		req.LookupOnly = true
	}
	return c.sendBatch(ctx, name, b, req)
}

// afterTurn applies the hold a delivered Batch owes once its Turn's end is known: delivery
// settles at dispatch, before an oversized or resume failure exists.
func (c *Controller) afterTurn(name, turn string) {
	if c.inbox == nil || turn == "" {
		return
	}
	ctx, cancel := context.WithTimeout(c.ctx, 10*time.Second)
	defer cancel()
	b, err := c.inbox.BatchByTurn(ctx, turn)
	if err != nil || b == nil || b.Computer != name || b.State != inbox.BatchDelivered {
		return
	}
	sum, err := c.client(name).TurnSummary(ctx, turn)
	if err != nil || !sum.Dispatched {
		return
	}
	switch {
	case sum.ResumeFailed:
		err = c.inbox.Hold(ctx, name, api.HoldResumeFailed, "the harness received the Batch, then its session failed to resume: a12s inbox resume "+name+" (--new for a fresh session)", "controller")
	case sum.Finished == api.TurnFailed && oversizedRE.MatchString(sum.Error):
		err = c.inbox.Hold(ctx, name, api.HoldOversized, "turn "+turn+" failed on the Batch's size ("+itoaBytes(b)+"): "+sum.Error, "controller")
	}
	if err != nil {
		c.logf("%s: hold after turn %s: %v", name, turn, err)
	}
}

func (c *Controller) sendBatch(ctx context.Context, name string, b *inbox.Batch, req api.TurnRequest) postOutcome {
	pctx, cancel := context.WithTimeout(ctx, postTimeout)
	res, err := c.client(name).StartTurn(pctx, req)
	cancel()
	var ce *computerd.Error
	switch {
	case err == nil:
		if err := c.inbox.Accept(ctx, b.ID, res.TurnID); err != nil {
			c.logf("%s: accept %s: %v", name, b.ID, err)
		}
		b.Turn, b.State = res.TurnID, inbox.BatchAccepted
		c.logf("%s: %s accepted as turn %s", name, b.ID, res.TurnID)
		// Events may have raced the answer: settle once now.
		c.settleBatch(ctx, name, b)
		return postAccepted
	case errors.As(err, &ce) && ce.Status == http.StatusConflict && !strings.Contains(ce.Message, "requestId"):
		// Something started a Turn between the status read and the POST.
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "busy"})
		return postReturned
	case errors.As(err, &ce) && (ce.Status == http.StatusServiceUnavailable || ce.Status == http.StatusNotFound):
		// Not accepting turns, or a lookup-only replay found nothing (and
		// tombstoned the requestId).
		reason := "not_ready"
		if ce.Status == http.StatusNotFound {
			reason = "refused"
		}
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: reason})
		return postReturned
	}
	c.logf("%s: POST %s: %v (settling from the journal later)", name, b.ID, err)
	return postUnknown
}

func (c *Controller) returnBatch(ctx context.Context, name string, b *inbox.Batch, o inbox.ReturnOptions) {
	res, err := c.inbox.Return(ctx, b.ID, o)
	if err != nil {
		c.logf("%s: return %s: %v", name, b.ID, err)
		return
	}
	c.logf("%s: %s returned (%s): %d pending, %d expired, %d replaced", name, b.ID, o.Reason, len(res.Pending), len(res.Expired), len(res.Replaced))
	if res.Held != "" {
		c.logf("%s: inbox held: %s", name, res.Held)
	}
}

// settleOpen reports whether no Batch is left open, and whether to retry later.
func (c *Controller) settleOpen(ctx context.Context, name string) (bool, bool) {
	open, err := c.inbox.OpenBatches(ctx, name)
	if err != nil {
		c.logf("%s: open batches: %v", name, err)
		return false, true
	}
	for _, b := range open {
		done, retry := c.settleBatch(ctx, name, b)
		if !done {
			return false, retry
		}
	}
	return true, false
}

// oversizedRE only chooses the hold reason, never whether the Batch was delivered.
var oversizedRE = regexp.MustCompile(`(?i)prompt is too long|too many tokens|context (window|length)|maximum context|input is too long|too large`)

// settleBatch settles one Batch from computerd's journal: dispatched is
// delivered whatever happened next; finished without dispatch is returned;
// otherwise it waits. A Batch whose POST outcome is unknown is replayed
// first (lookup-only once its fence passed).
func (c *Controller) settleBatch(ctx context.Context, name string, b *inbox.Batch) (done, retry bool) {
	cl := c.client(name)
	if b.SteerTurn != "" && b.Turn == "" {
		return c.settleSteer(ctx, name, b)
	}
	if b.Turn == "" {
		req := b.Request
		if b.FencePassed(time.Now()) {
			req.LookupOnly = true
		}
		switch c.sendBatchReplay(ctx, name, b, req) {
		case postReturned:
			return true, false
		case postUnknown:
			return false, true
		}
	}
	sctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	sum, err := cl.TurnSummary(sctx, b.Turn)
	cancel()
	if err != nil {
		return false, true
	}
	switch {
	case sum.Dispatched:
		hold, diag := "", ""
		switch {
		case sum.ResumeFailed:
			hold, diag = api.HoldResumeFailed, "the harness received the Batch, then its session failed to resume: a12s inbox resume "+name+" (--new for a fresh session)"
		case sum.Finished == api.TurnFailed && oversizedRE.MatchString(sum.Error):
			hold, diag = api.HoldOversized, "turn "+b.Turn+" failed on the Batch's size ("+itoaBytes(b)+"): "+sum.Error
		}
		if err := c.inbox.Deliver(ctx, b.ID, b.Turn, hold, diag); err != nil {
			c.logf("%s: deliver %s: %v", name, b.ID, err)
			return false, true
		}
		c.logf("%s: %s delivered in turn %s", name, b.ID, b.Turn)
		return true, false
	case sum.Finished != "":
		o := inbox.ReturnOptions{CountAttempt: true, Reason: sum.Finished}
		if sum.ResumeFailed {
			o.Hold, o.Diagnostic = api.HoldResumeFailed, "the session could not be resumed, so the Batch was returned: repair it and a12s inbox resume "+name+", or a12s inbox resume "+name+" --new"
		}
		c.returnBatch(ctx, name, b, o)
		return true, false
	}
	return false, false // accepted, not yet dispatched: the next event settles it
}

func itoaBytes(b *inbox.Batch) string {
	return strconv.Itoa(len(b.Request.Prompt)) + " bytes"
}

func (c *Controller) sendBatchReplay(ctx context.Context, name string, b *inbox.Batch, req api.TurnRequest) postOutcome {
	pctx, cancel := context.WithTimeout(ctx, postTimeout)
	res, err := c.client(name).StartTurn(pctx, req)
	cancel()
	var ce *computerd.Error
	switch {
	case err == nil:
		if err := c.inbox.Accept(ctx, b.ID, res.TurnID); err != nil {
			return postUnknown
		}
		b.Turn = res.TurnID
		return postAccepted
	case errors.As(err, &ce) && (ce.Status == http.StatusNotFound || ce.Status == http.StatusConflict && !strings.Contains(ce.Message, "requestId")):
		c.returnBatch(ctx, name, b, inbox.ReturnOptions{Reason: "refused"})
		return postReturned
	}
	return postUnknown
}

// runContinuation uses the continuation's own id as requestId so a replay gets the same Turn back.
func (c *Controller) runContinuation(ctx context.Context, name, id string) {
	c.mu.Lock()
	rt := c.rtLocked(name)
	c.mu.Unlock()
	rt.admit.Lock()
	defer rt.admit.Unlock()
	pctx, cancel := context.WithTimeout(ctx, postTimeout)
	res, err := c.client(name).StartTurn(pctx, api.TurnRequest{RequestID: id, Session: api.SessionCurrent, Continuation: true})
	cancel()
	if err != nil {
		c.logf("%s: continuation %s: %v", name, id, err)
		return
	}
	c.logf("%s: continuation %s started as turn %s", name, id, res.TurnID)
}

// nowOrNeverEnqueue is POST …/inbox with expires: 0: admitted only if the Computer takes it
// at once; the call answers after computerd does.
func (c *Controller) nowOrNeverEnqueue(w http.ResponseWriter, r *http.Request, name string, k caller, req api.EnqueueRequest) {
	ctx := r.Context()
	unlock := c.lockComputer(name)
	reason := ""
	if settled, _ := c.settleOpen(ctx, name); !settled {
		reason = "busy"
	}
	if reason == "" {
		reason, _ = c.deliverable(ctx, name)
		switch reason {
		case "continuation", "staged", "unreachable":
			reason = "not_ready"
		}
	}
	var batch *inbox.Batch
	res, err := c.inbox.Enqueue(ctx, inbox.Enqueue{Computer: name, Principal: k.principal, Req: req}, func(tx *inbox.Tx, m api.Message) *inbox.Error {
		if reason != "" {
			return inbox.NotIdle(name, reason)
		}
		b, e := tx.ClaimNow(m)
		if e != nil {
			return e
		}
		batch = b
		return nil
	})
	if err != nil {
		unlock()
		c.logf("%s: now-or-never from %s refused: %v", name, k.principal, err)
		inboxFail(w, err)
		return
	}
	if !res.Created || batch == nil {
		// An idempotent repeat: report the row as it stands.
		unlock()
		m := res.Message
		writeJSON(w, http.StatusOK, api.EnqueueResponse{ID: m.ID, Seq: m.Seq, CreatedAt: m.CreatedAt, ExpiresAt: m.ExpiresAt, State: m.State, Batch: m.Batch, Turn: m.Turn, Phase: c.phase(name)})
		return
	}
	outcome := c.postBatch(c.ctx, name, batch)
	unlock()
	m := res.Message
	out := api.EnqueueResponse{ID: m.ID, Seq: m.Seq, CreatedAt: m.CreatedAt, ExpiresAt: m.ExpiresAt, State: api.MsgClaimed, Batch: batch.ID, Turn: batch.Turn, Phase: c.phase(name)}
	switch outcome {
	case postAccepted:
		if cur, err := c.inbox.Get(ctx, name, m.ID, "", false); err == nil {
			out.State = cur.State
		}
		writeJSON(w, http.StatusCreated, out)
	case postReturned:
		writeJSON(w, http.StatusConflict, api.Error{Code: api.ErrNotIdle, Message: name + " started another turn first; the message expired unsent",
			Fix: "retry later, or omit expires to queue it", Details: map[string]string{"reason": "busy", "id": m.ID}})
	default:
		out.Outcome = "unknown"
		writeJSON(w, http.StatusAccepted, out)
	}
	c.kick(name)
}

// flushJournal needs the Computer awake; asleep, the records wait in fleet.db and flush before
// the first drain after wake. It reports whether some are still owed.
func (c *Controller) flushJournal(ctx context.Context, name string) bool {
	switch c.phase(name) {
	case api.PhaseReady, api.PhaseBusy:
	default:
		return false
	}
	for range 100 {
		recs, err := c.inbox.Unjournaled(ctx, name, 1<<20)
		if err != nil || len(recs) == 0 {
			return err != nil
		}
		jctx, cancel := context.WithTimeout(ctx, 10*time.Second)
		ids, err := c.client(name).JournalInbox(jctx, recs)
		cancel()
		if err != nil {
			c.logf("%s: journal %d ended messages: %v", name, len(recs), err)
			return true
		}
		if err := c.inbox.MarkJournaled(ctx, ids); err != nil {
			return true
		}
	}
	return true
}
