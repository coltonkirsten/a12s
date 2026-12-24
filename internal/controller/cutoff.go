package controller

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/coltonkirsten/a12s/internal/api"
	"github.com/coltonkirsten/a12s/internal/inbox"
)

// PrincipalA12s is the via of a Message a12s itself writes to an inbox.
const PrincipalA12s = "a12s"

// reportCutOff tells the agent, through its inbox, that a background task ended without finishing and without the
// agent asking for it: stopped at its time limit, or lost with the harness or the agent computer. The harness says
// nothing of it until its next prompt, which may never come. The event's seq keys the Message, so an event read again
// after a reconnect or a Controller restart enqueues it once.
func (c *Controller) reportCutOff(name string, ev api.Event) {
	var t api.TaskData
	if c.inbox == nil || json.Unmarshal(ev.Data, &t) != nil {
		return
	}
	label := t.Description
	if label == "" {
		label = t.ID
	}
	var event, body string
	switch {
	case t.TimeLimit > 0:
		event = "time-limit"
		body = fmt.Sprintf("Your background task %q (%s, id %s) was stopped after %s, its time limit. It did not finish. "+
			"If you still need it, start it again; to give it longer, call the a12s background_tasks tool with its new id and hours (up to 24) right after starting it.",
			label, t.Kind, t.ID, api.ShortDuration(time.Duration(t.TimeLimit)*time.Second))
	case t.Lost:
		event = "lost"
		body = fmt.Sprintf("Your background task %q (%s, id %s) was cut off: your harness or your computer went down while it ran. It did not finish. "+
			"Its files are as it left them. If you still need it, resume it if your harness can (a Claude Code sub-agent goes on from its transcript when you send it a message) or start it again.",
			label, t.Kind, t.ID)
	default:
		return
	}
	req := api.EnqueueRequest{
		Body:           body,
		Sender:         "a12s",
		IdempotencyKey: fmt.Sprintf("%s-%d-%s", event, ev.Seq, t.ID),
		Metadata:       map[string]string{"event": "task." + event, "task": t.ID},
	}
	if _, err := c.inbox.Enqueue(c.ctx, inbox.Enqueue{Computer: name, Principal: PrincipalA12s, Req: req}, nil); err != nil {
		c.logf("%s: %s message for task %s: %v", name, event, t.ID, err)
	}
}
