package controller

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"slices"
	"strings"
	"time"
)

const (
	// claudeLogin is the credential the gate holds back: agent computers get a stand-in for it.
	claudeLogin = "anthropic"
	claudeHost  = "api.anthropic.com"
	// oauthBeta is the capability the Claude API requires with a subscription login and Claude Code sends with one.
	oauthBeta = "oauth-2025-04-20"
)

// The stand-ins an agent computer gets for the login. Each has the prefix of the kind it stands for, which is how
// Claude Code and computerd tell a subscription from an API key. They are public: the gate goes by who is calling.
const (
	standInSubscription = "sk-ant-oat01-a12s-stand-in"
	standInAPIKey       = "sk-ant-api03-a12s-stand-in"
)

func isSubscription(login string) bool { return strings.HasPrefix(login, "sk-ant-oat") }

func standIn(login []byte) []byte {
	if isSubscription(strings.TrimSpace(string(login))) {
		return []byte(standInSubscription)
	}
	return []byte(standInAPIKey)
}

// checkClaudeLogin refuses what the gate can't put in a header. It never repeats the value.
func checkClaudeLogin(value []byte) error {
	v := strings.TrimSpace(string(value))
	if v == "" || strings.HasPrefix(v, "{") || strings.ContainsFunc(v, func(r rune) bool { return r <= ' ' || r > '~' }) {
		return errors.New("the " + claudeLogin + " value must be one token: a claude setup-token token or an Anthropic API key, not a login file")
	}
	return nil
}

// claudeRoutes is what a request with the stand-in may reach: the model and what Claude Code asks for beside it. The
// login can do more, such as mint keys and read what others on it made, so anything else is refused. A path ending in / covers what is below it.
var claudeRoutes = []struct{ method, path string }{
	{"POST", "/v1/messages"},
	{"POST", "/v1/messages/count_tokens"},
	{"POST", "/v1/messages/evaluate_safeguards"},
	{"POST", "/v1/messages/threads/"},
	{"GET", "/v1/models"},
	{"GET", "/v1/models/"},
	{"GET", "/api/claude_cli/bootstrap"},
	{"GET", "/api/claude_code/settings"},
	{"GET", "/api/claude_code/policy_limits"},
	{"GET", "/api/claude_code/organizations/metrics_enabled"},
	{"POST", "/api/claude_code/metrics"},
	{"GET", "/api/claude_code_penguin_mode"},
	{"POST", "/api/eval/"},
	{"POST", "/api/eval-authed/"},
	{"POST", "/api/event_logging/"},
}

func claudeRouteOpen(method string, u *url.URL) bool {
	p := u.EscapedPath()
	// A path the server would read differently than it is matched here must not pass.
	if strings.ContainsAny(p, "%\\;") || strings.Contains(p, "//") || slices.ContainsFunc(strings.Split(p, "/"), func(s string) bool { return s == "." || s == ".." }) {
		return false
	}
	return slices.ContainsFunc(claudeRoutes, func(r struct{ method, path string }) bool {
		return r.method == method && (p == r.path || strings.HasSuffix(r.path, "/") && strings.HasPrefix(p, r.path))
	})
}

// ClaudeGate ends the TLS of agent computers' tunnels to the Claude API and puts the login on requests that carry the
// stand-in. Everything else passes through as it came, so a program with a key of its own keeps working.
type ClaudeGate struct {
	// Login is the caller's login now, "" when it may not use one: asked per request, so a change or a withdrawal
	// holds for connections already open.
	Login   func(computer string) string
	Refused func(computer, reason string)

	conns     chan net.Conn
	srv       *http.Server
	transport *http.Transport
}

type gateConn struct {
	net.Conn
	computer string
}

type gateCaller struct{}

// gateCall is one request's caller and, when the stand-in was on it, the login to send instead.
type gateCall struct{ computer, login string }

func NewClaudeGate(cert tls.Certificate, dial func(ctx context.Context) (net.Conn, error), logger *log.Logger) *ClaudeGate {
	g := &ClaudeGate{conns: make(chan net.Conn), transport: &http.Transport{
		DialContext:         func(ctx context.Context, _, _ string) (net.Conn, error) { return dial(ctx) },
		ForceAttemptHTTP2:   true,
		TLSHandshakeTimeout: 10 * time.Second,
		IdleConnTimeout:     90 * time.Second,
		DisableCompression:  true,
	}}
	proxy := &httputil.ReverseProxy{
		Rewrite:       g.rewrite,
		Transport:     g.transport,
		FlushInterval: -1,
		ModifyResponse: func(res *http.Response) error {
			if call, _ := res.Request.Context().Value(gateCaller{}).(gateCall); call.login != "" && res.StatusCode >= 300 && res.StatusCode < 400 && res.StatusCode != http.StatusNotModified {
				return errors.New("the Claude API answered with a redirect, which the gate does not follow")
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			if r.Context().Err() == nil {
				logger.Printf("Claude gate: %s", err)
			}
			gateError(w, http.StatusBadGateway, "api_error", "a12s could not reach the Claude API")
		},
		ErrorLog: logger,
	}
	g.srv = &http.Server{
		Handler:           http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { g.serve(proxy, w, r) }),
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"}},
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       5 * time.Minute,
		ErrorLog:          logger,
		ConnContext: func(ctx context.Context, conn net.Conn) context.Context {
			return context.WithValue(ctx, gateCaller{}, gateCall{computer: conn.(*tls.Conn).NetConn().(*gateConn).computer})
		},
	}
	return g
}

// Run serves the tunnels Take hands over until ctx ends.
func (g *ClaudeGate) Run(ctx context.Context) {
	stop := context.AfterFunc(ctx, func() { _ = g.srv.Close() })
	defer stop()
	_ = g.srv.Serve(tls.NewListener(gateListener{ctx, g.conns}, g.srv.TLSConfig))
}

// Take hands over a tunnel whose client is computer.
func (g *ClaudeGate) Take(ctx context.Context, conn net.Conn, computer string) {
	select {
	case g.conns <- &gateConn{conn, computer}:
	case <-ctx.Done():
		conn.Close()
	}
}

func (g *ClaudeGate) serve(next http.Handler, w http.ResponseWriter, r *http.Request) {
	call := r.Context().Value(gateCaller{}).(gateCall)
	if h, _, _ := strings.Cut(r.Host, ":"); normalizeHost(h) != claudeHost {
		gateError(w, http.StatusMisdirectedRequest, "invalid_request_error", "a12s: this connection is to "+claudeHost)
		return
	}
	if carriesStandIn(r.Header) {
		if !claudeRouteOpen(r.Method, r.URL) {
			reason := fmt.Sprintf("the agent's Claude login does not reach %s %.120q", r.Method, r.URL.EscapedPath())
			g.refuse(w, call.computer, reason)
			return
		}
		if call.login = g.Login(call.computer); call.login == "" {
			g.refuse(w, call.computer, "the Fleet gives this agent computer no Claude login")
			return
		}
	}
	next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), gateCaller{}, call)))
}

func (g *ClaudeGate) refuse(w http.ResponseWriter, computer, reason string) {
	if g.Refused != nil {
		go g.Refused(computer, reason)
	}
	gateError(w, http.StatusForbidden, "permission_error", "a12s: "+reason)
}

// carriesStandIn looks at both headers Claude credentials travel in.
func carriesStandIn(h http.Header) bool {
	is := func(v string) bool { return v == standInSubscription || v == standInAPIKey }
	return slices.ContainsFunc(h.Values("X-Api-Key"), func(v string) bool { return is(strings.TrimSpace(v)) }) ||
		slices.ContainsFunc(h.Values("Authorization"), func(v string) bool {
			scheme, token, _ := strings.Cut(strings.TrimSpace(v), " ")
			return strings.EqualFold(scheme, "Bearer") && is(strings.TrimSpace(token))
		})
}

// rewrite runs after ReverseProxy dropped the hop-by-hop headers, so a Connection header can't name the login's.
func (g *ClaudeGate) rewrite(r *httputil.ProxyRequest) {
	r.Out.URL.Scheme, r.Out.URL.Host, r.Out.Host = "https", claudeHost, claudeHost
	call := r.In.Context().Value(gateCaller{}).(gateCall)
	if call.login == "" {
		return
	}
	h := r.Out.Header
	h.Del("Authorization")
	h.Del("X-Api-Key")
	// The agent's Claude Code may have started with the other kind of login than the Fleet has now.
	betas := slices.DeleteFunc(strings.Split(strings.Join(h.Values("Anthropic-Beta"), ","), ","), func(b string) bool {
		b = strings.TrimSpace(b)
		return b == "" || b == oauthBeta
	})
	if isSubscription(call.login) {
		h.Set("Authorization", "Bearer "+call.login)
		betas = append(betas, oauthBeta)
	} else {
		h.Set("X-Api-Key", call.login)
	}
	h.Del("Anthropic-Beta")
	if len(betas) > 0 {
		h.Set("Anthropic-Beta", strings.Join(betas, ","))
	}
}

// gateError answers in the Claude API's error shape, which its clients show.
func gateError(w http.ResponseWriter, status int, kind, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"type": "error", "error": map[string]string{"type": kind, "message": message}})
}

// gateListener feeds the gate's server the tunnels the egress proxy took over.
type gateListener struct {
	ctx   context.Context
	conns <-chan net.Conn
}

func (l gateListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.ctx.Done():
		return nil, net.ErrClosed
	}
}

func (gateListener) Close() error   { return nil }
func (gateListener) Addr() net.Addr { return &net.TCPAddr{} }
