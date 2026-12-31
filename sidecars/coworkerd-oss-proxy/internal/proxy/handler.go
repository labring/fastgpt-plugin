package proxy

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/labring/fastgpt-plugin/sidecars/coworkerd-oss-proxy/internal/config"
	"github.com/labring/fastgpt-plugin/sidecars/coworkerd-oss-proxy/internal/sigv4"
)

const (
	maxConflictBodyBytes = 1 * 1024 * 1024  // 1 MiB
	maxListBodyBytes     = 16 * 1024 * 1024 // 16 MiB
	maxDrainBodyBytes    = 256 << 20        // 256 MiB
	drainReadTimeout     = 15 * time.Second
)

var errBodyDetached = errors.New("request body detached")

// detachableBody prevents http.Transport from closing the incoming r.Body when
// upstream responds early (e.g., OSS 409 FileAlreadyExists on a 68 MiB PUT),
// allowing the proxy handler to drain unread client bytes before replying.
type detachableBody struct {
	mu       sync.Mutex
	r        io.ReadCloser
	detached bool
	sawEOF   bool
	readAny  bool
}

func (b *detachableBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.detached {
		return 0, errBodyDetached
	}
	n, err := b.r.Read(p)
	if n > 0 {
		b.readAny = true
	}
	if err == io.EOF {
		b.sawEOF = true
	}
	return n, err
}

func (b *detachableBody) Close() error {
	b.mu.Lock()
	b.detached = true
	b.mu.Unlock()
	return nil
}

func (b *detachableBody) Detach() {
	b.mu.Lock()
	b.detached = true
	b.mu.Unlock()
}

func (b *detachableBody) SawEOF() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.sawEOF
}

func (b *detachableBody) ReadAny() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.readAny
}

func drainUnreadRequestBody(w http.ResponseWriter, r *http.Request, ub *detachableBody) {
	if ub == nil || ub.SawEOF() {
		return
	}
	rc := http.NewResponseController(w)
	// Set the read deadline before Detach so a stalled client read in Transport.writeLoop
	// cannot block holding ub.mu indefinitely.
	_ = rc.SetReadDeadline(time.Now().Add(drainReadTimeout))
	defer func() {
		_ = rc.SetReadDeadline(time.Time{})
	}()

	ub.Detach()
	if ub.SawEOF() {
		return
	}
	if strings.EqualFold(strings.TrimSpace(r.Header.Get("Expect")), "100-continue") && !ub.ReadAny() {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, maxDrainBodyBytes))
}

var hopByHopHeaders = map[string]struct{}{
	"Connection":          {},
	"Keep-Alive":          {},
	"Proxy-Authenticate":  {},
	"Proxy-Authorization": {},
	"Te":                  {},
	"Trailers":            {},
	"Transfer-Encoding":   {},
	"Upgrade":             {},
}

// Option configures a Handler.
type Option func(*Handler)

// WithTransport overrides the upstream RoundTripper (useful for tests).
func WithTransport(rt http.RoundTripper) Option {
	return func(h *Handler) {
		if rt != nil {
			h.transport = rt
		}
	}
}

// WithClock overrides the clock used for SigV4 signing timestamps.
func WithClock(now func() time.Time) Option {
	return func(h *Handler) {
		if now != nil {
			h.now = now
		}
	}
}

// WithLogger overrides the structured logger.
func WithLogger(logger *slog.Logger) Option {
	return func(h *Handler) {
		if logger != nil {
			h.logger = logger
		}
	}
}

// Handler adapts Coworkerd path-style S3 requests to Alibaba Cloud OSS virtual-hosted style.
// It intentionally implements http.Handler directly rather than using http.ServeMux so raw
// paths containing //, /./, /../, %2E, or %2E%2E are never cleaned or redirected.
type Handler struct {
	cfg       *config.Config
	transport http.RoundTripper
	now       func() time.Time
	logger    *slog.Logger
}

// NewTransport creates a tuned HTTP/1.1 keep-alive transport for upstream OSS.
func NewTransport(cfg *config.Config) *http.Transport {
	maxIdle := cfg.MaxIdleConnsPerHost * 2
	if maxIdle < 256 {
		maxIdle = 256
	}
	return &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   cfg.DialTimeout,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          maxIdle,
		MaxIdleConnsPerHost:   cfg.MaxIdleConnsPerHost,
		IdleConnTimeout:       cfg.IdleConnTimeout,
		ResponseHeaderTimeout: cfg.ResponseHeaderTimeout,
		ExpectContinueTimeout: 1 * time.Second,
		DisableCompression:    true,
		TLSClientConfig: &tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: cfg.TLSInsecureSkipVerify,
		},
	}
}

// NewHandler constructs a new OSS adapter proxy handler.
func NewHandler(cfg *config.Config, opts ...Option) *Handler {
	h := &Handler{
		cfg:       cfg,
		transport: NewTransport(cfg),
		now:       time.Now,
		logger:    slog.Default(),
	}
	for _, opt := range opts {
		opt(h)
	}
	return h
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	rawPath, rawQuery := ExtractRawTarget(r)

	if rawPath == "/healthz" {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeXMLError(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "method not allowed")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, "{\"status\":\"ok\"}\n")
		}
		return
	}

	target, err := ParsePathStyleTarget(rawPath, rawQuery)
	if err != nil {
		writeXMLError(w, http.StatusBadRequest, "InvalidBucketName", err.Error())
		h.logRequest(r.Method, "", http.StatusBadRequest, start, false, "")
		return
	}

	if !h.cfg.IsBucketAllowed(target.Bucket) {
		writeXMLError(w, http.StatusForbidden, "AccessDenied", "bucket is not allowed by proxy configuration")
		h.logRequest(r.Method, target.Bucket, http.StatusForbidden, start, false, "")
		return
	}

	authMode, incomingAK := sigv4.DetectAuth(r.Header, target.RawQuery)
	signed := authMode != sigv4.AuthNone

	canonicalQuery, params, err := sigv4.CleanAndCanonicalizeQuery(target.RawQuery)
	if err != nil {
		writeXMLError(w, http.StatusBadRequest, "InvalidArgument", err.Error())
		h.logRequest(r.Method, target.Bucket, http.StatusBadRequest, start, signed, "")
		return
	}

	var signingAK, signingSK string
	if signed {
		var ok bool
		signingAK, signingSK, ok = h.cfg.ResolveCredential(incomingAK)
		if !ok {
			writeXMLError(w, http.StatusForbidden, "InvalidAccessKeyId", "no matching credential configured")
			h.logRequest(r.Method, target.Bucket, http.StatusForbidden, start, true, "")
			return
		}
	}

	rewritten := ""
	outMethod := r.Method
	outBody := r.Body
	outContentLength := r.ContentLength
	convertedToHead := false

	// Rule 5: optional CreateBucket fallback (only for signed requests).
	if signed && IsCreateBucketRequest(r.Method, target.RawObjectPath, params) {
		switch h.cfg.CreateBucketFallback {
		case config.FallbackOK:
			w.WriteHeader(http.StatusOK)
			h.logRequest(r.Method, target.Bucket, http.StatusOK, start, true, "create_bucket_ok")
			return
		case config.FallbackHead:
			outMethod = http.MethodHead
			outBody = http.NoBody
			outContentLength = 0
			convertedToHead = true
			rewritten = "create_bucket_head"
		}
	}

	var ub *detachableBody
	if outBody != nil && outBody != http.NoBody {
		ub = &detachableBody{r: outBody}
		outBody = ub
	}

	upstreamURL := BuildUpstreamURL(h.cfg.UpstreamURL, target.Bucket, target.RawObjectPath, canonicalQuery)
	outReq, err := http.NewRequestWithContext(r.Context(), outMethod, upstreamURL.String(), outBody)
	if err != nil {
		writeXMLError(w, http.StatusBadRequest, "InvalidRequest", "failed to construct upstream request")
		h.logRequest(r.Method, target.Bucket, http.StatusBadRequest, start, signed, rewritten)
		return
	}
	outReq.URL = upstreamURL
	outReq.Host = upstreamURL.Host
	outReq.ContentLength = outContentLength
	outReq.GetBody = nil // Strictly disable retries on any request body.

	// Copy non-hop-by-hop headers.
	copyRequestHeaders(outReq.Header, r.Header, signed)
	if convertedToHead {
		outReq.Header.Del("Content-Md5")
		outReq.Header.Del("Content-Type")
		outReq.Header.Del("Content-Encoding")
		outReq.Header.Del("Content-Length")
		outReq.Header.Del("Expect")
	}

	// Rule 2: map If-None-Match: * -> x-oss-forbid-overwrite: true on PutObject & CompleteMultipartUpload.
	rewroteForbidOverwrite := false
	if IsConditionalCreateRewrite(outMethod, target.RawObjectPath, params, outReq.Header) {
		outReq.Header.Del("If-None-Match")
		outReq.Header.Set("X-Oss-Forbid-Overwrite", "true")
		rewroteForbidOverwrite = true
		rewritten = appendTag(rewritten, "forbid_overwrite")
	}

	// Re-sign ONLY if the incoming request was signed.
	// Unsigned requests MUST be forwarded unsigned so OSS returns 403.
	if signed {
		payloadHash := resolvePayloadHash(r.Header, outMethod, outContentLength)
		sigv4.SignRequest(outReq, target.RawObjectPath, canonicalQuery, payloadHash, signingAK, signingSK, h.cfg.Region, h.now())
	}

	// Single attempt only — never retry writes (PUT/POST/DELETE).
	resp, err := h.transport.RoundTrip(outReq)
	// Drain any unread client body before replying so half-duplex clients (e.g., Coworkerd KJ)
	// finish sending without hitting TCP RST on early upstream responses (e.g., 409/412).
	drainUnreadRequestBody(w, r, ub)
	if err != nil {
		writeXMLError(w, http.StatusBadGateway, "BadGateway", "upstream object store request failed")
		h.logRequest(r.Method, target.Bucket, http.StatusBadGateway, start, signed, rewritten)
		return
	}
	defer resp.Body.Close()

	// Rule 3: map 409 FileAlreadyExists -> 412 PreconditionFailed when x-oss-forbid-overwrite was sent.
	if rewroteForbidOverwrite && resp.StatusCode == http.StatusConflict {
		body, readErr := readBoundedBody(resp.Body, maxConflictBodyBytes)
		if readErr == nil {
			if patched, changed := RewriteConflictXML(body); changed {
				copyResponseHeaders(w.Header(), resp.Header)
				w.Header().Del("Transfer-Encoding")
				w.Header().Set("Content-Length", strconv.Itoa(len(patched)))
				w.WriteHeader(http.StatusPreconditionFailed)
				if r.Method != http.MethodHead {
					_, _ = w.Write(patched)
				}
				h.logRequest(r.Method, target.Bucket, http.StatusPreconditionFailed, start, signed, appendTag(rewritten, "conflict_409_to_412"))
				return
			}
			// Unchanged conflict response: write buffered bytes directly.
			copyResponseHeaders(w.Header(), resp.Header)
			w.Header().Del("Transfer-Encoding")
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(resp.StatusCode)
			if r.Method != http.MethodHead {
				_, _ = w.Write(body)
			}
			h.logRequest(r.Method, target.Bucket, resp.StatusCode, start, signed, rewritten)
			return
		}
		writeXMLError(w, http.StatusBadGateway, "BadGateway", "failed to read upstream conflict response")
		h.logRequest(r.Method, target.Bucket, http.StatusBadGateway, start, signed, rewritten)
		return
	}

	// Rule 4: patch empty <KeyMarker> / <UploadIdMarker> in ListMultipartUploads XML.
	if keyMarker, uploadIDMarker, shouldPatch := IsListMultipartUploadsWithMarkers(outMethod, target.RawObjectPath, params, resp.StatusCode); shouldPatch {
		body, readErr := readBoundedBody(resp.Body, maxListBodyBytes)
		if readErr == nil {
			if patched, changed := PatchListMultipartUploadsXML(body, keyMarker, uploadIDMarker); changed {
				rewritten = appendTag(rewritten, "list_multipart_markers")
				body = patched
			}
			copyResponseHeaders(w.Header(), resp.Header)
			w.Header().Del("Transfer-Encoding")
			w.Header().Set("Content-Length", strconv.Itoa(len(body)))
			w.WriteHeader(resp.StatusCode)
			_, _ = w.Write(body)
			h.logRequest(r.Method, target.Bucket, resp.StatusCode, start, signed, rewritten)
			return
		}
		writeXMLError(w, http.StatusBadGateway, "BadGateway", "failed to read upstream listing response")
		h.logRequest(r.Method, target.Bucket, http.StatusBadGateway, start, signed, rewritten)
		return
	}

	// Default zero-buffer streaming pass-through.
	copyResponseHeaders(w.Header(), resp.Header)
	w.WriteHeader(resp.StatusCode)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, resp.Body)
	}
	h.logRequest(r.Method, target.Bucket, resp.StatusCode, start, signed, rewritten)
}

func resolvePayloadHash(inHeaders http.Header, method string, contentLength int64) string {
	if method == http.MethodHead {
		return sigv4.EmptyPayloadSHA256
	}
	if h := strings.TrimSpace(inHeaders.Get("X-Amz-Content-Sha256")); h != "" {
		return h
	}
	if method == http.MethodGet || contentLength == 0 {
		return sigv4.EmptyPayloadSHA256
	}
	return sigv4.UnsignedPayload
}

func copyRequestHeaders(dst, src http.Header, stripAuth bool) {
	connTokens := connectionHeaderTokens(src)
	for k, vals := range src {
		canon := http.CanonicalHeaderKey(k)
		if isHopByHop(canon, connTokens) || canon == "Host" {
			continue
		}
		if stripAuth {
			switch canon {
			case "Authorization", "X-Amz-Date", "X-Amz-Content-Sha256", "X-Amz-Security-Token":
				continue
			}
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func copyResponseHeaders(dst, src http.Header) {
	connTokens := connectionHeaderTokens(src)
	for k, vals := range src {
		canon := http.CanonicalHeaderKey(k)
		if isHopByHop(canon, connTokens) {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func connectionHeaderTokens(h http.Header) map[string]struct{} {
	var tokens map[string]struct{}
	for _, val := range h.Values("Connection") {
		for _, part := range strings.Split(val, ",") {
			name := http.CanonicalHeaderKey(strings.TrimSpace(part))
			if name == "" {
				continue
			}
			if tokens == nil {
				tokens = make(map[string]struct{})
			}
			tokens[name] = struct{}{}
		}
	}
	return tokens
}

func isHopByHop(canonicalName string, connTokens map[string]struct{}) bool {
	if _, ok := hopByHopHeaders[canonicalName]; ok {
		return true
	}
	if _, ok := connTokens[canonicalName]; ok {
		return true
	}
	return false
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("response body exceeds %d bytes", limit)
	}
	return data, nil
}

func writeXMLError(w http.ResponseWriter, status int, code, message string) {
	body := fmt.Sprintf("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<Error><Code>%s</Code><Message>%s</Message></Error>",
		xmlEscapeText(code), xmlEscapeText(message))
	w.Header().Set("Content-Type", "application/xml")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func appendTag(existing, tag string) string {
	if existing == "" {
		return tag
	}
	return existing + "," + tag
}

func (h *Handler) logRequest(method, bucket string, status int, start time.Time, signed bool, rewritten string) {
	level := slog.LevelDebug
	if status >= http.StatusInternalServerError {
		level = slog.LevelWarn
	}
	h.logger.Log(context.Background(), level, "proxy_request",
		slog.String("method", method),
		slog.String("bucket", bucket),
		slog.Int("status", status),
		slog.Int64("duration_ms", time.Since(start).Milliseconds()),
		slog.Bool("signed", signed),
		slog.String("rewritten", rewritten),
	)
}
