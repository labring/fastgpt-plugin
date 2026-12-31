package proxy

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/labring/fastgpt-plugin/sidecars/coworkerd-oss-proxy/internal/config"
	"github.com/labring/fastgpt-plugin/sidecars/coworkerd-oss-proxy/internal/sigv4"
)

func testConfig(endpoint string, fallback config.CreateBucketFallbackMode) *config.Config {
	u, err := url.Parse(endpoint)
	if err != nil {
		panic(err)
	}
	return &config.Config{
		ListenAddr:            "127.0.0.1:0",
		UpstreamURL:           u,
		Region:                "cn-hangzhou",
		DefaultAccessKey:      "DEPLOY_AK",
		DefaultSecretKey:      "DEPLOY_SK_TOP_SECRET",
		Credentials:           map[string]string{"DEPLOY_AK": "DEPLOY_SK_TOP_SECRET", "READER_AK": "READER_SK_TOP_SECRET"},
		CreateBucketFallback:  fallback,
		MaxIdleConnsPerHost:   128,
		IdleConnTimeout:       18 * time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		DialTimeout:           5 * time.Second,
		LogLevel:              slog.LevelInfo,
	}
}

func fixedClock() time.Time {
	return time.Date(2026, 12, 30, 12, 0, 0, 0, time.UTC)
}

func newDialRedirectTransport(cfg *config.Config, targetAddr string) *http.Transport {
	tr := NewTransport(cfg)
	tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "tcp", targetAddr)
	}
	return tr
}

func expectedSigV4Auth(method, canonicalURI, canonicalQuery, payloadHash string, headers http.Header, host, ak, sk, region string, now time.Time) string {
	req, _ := http.NewRequest(method, "http://"+host+canonicalURI, nil)
	req.Host = host
	for k, vals := range headers {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	sigv4.SignRequest(req, canonicalURI, canonicalQuery, payloadHash, ak, sk, region, now)
	return req.Header.Get("Authorization")
}

// Rule 1: Raw TCP wire test confirming virtual-hosted Host and verbatim raw paths
// (%2E, %2E%2E, %252E, //, ./, ../) are never decoded or collapsed.
func TestRule1RawPathPreservationAndVirtualHost(t *testing.T) {
	paths := []struct {
		inPath       string
		inQuery      string
		wantWirePath string
		wantQuery    string
	}{
		{"/coworkerd-hz/a/%2E/x", "", "/a/%2E/x", ""},
		{"/coworkerd-hz/a/%2E%2E/x", "", "/a/%2E%2E/x", ""},
		{"/coworkerd-hz/a/%252E/x", "", "/a/%252E/x", ""},
		{"/coworkerd-hz/a//x", "", "/a//x", ""},
		{"/coworkerd-hz/a/./x", "", "/a/./x", ""},
		{"/coworkerd-hz/a/../x", "", "/a/../x", ""},
		{"/coworkerd-hz//x", "", "//x", ""},
		{"/coworkerd-hz", "list-type=2&prefix=cluster%2F", "/", "list-type=2&prefix=cluster%2F"},
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	type captured struct {
		target string
		host   string
	}
	capCh := make(chan captured, len(paths))
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				br := bufio.NewReader(c)
				for {
					line, err := br.ReadString('\n')
					if err != nil {
						return
					}
					fields := strings.Fields(line)
					target := ""
					if len(fields) >= 2 {
						target = fields[1]
					}
					host := ""
					for {
						h, err := br.ReadString('\n')
						if err != nil || h == "\r\n" {
							break
						}
						if strings.HasPrefix(strings.ToLower(h), "host:") {
							host = strings.TrimSpace(h[5:])
						}
					}
					capCh <- captured{target: target, host: host}
					_, _ = io.WriteString(c, "HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
				}
			}(conn)
		}
	}()

	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, ln.Addr().String())), WithClock(fixedClock))
	proxySrv := httptest.NewServer(h)
	defer proxySrv.Close()

	for _, tc := range paths {
		t.Run(tc.inPath, func(t *testing.T) {
			reqTarget := tc.inPath
			if tc.inQuery != "" {
				reqTarget += "?" + tc.inQuery
			}
			conn, err := net.Dial("tcp", proxySrv.Listener.Addr().String())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			_, err = fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: 127.0.0.1:8333\r\nConnection: close\r\n\r\n", reqTarget)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
			if err != nil {
				t.Fatal(err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("unexpected status %d", resp.StatusCode)
			}

			got := <-capCh
			wantHost := "coworkerd-hz.oss-cn-hangzhou-internal.aliyuncs.com"
			if got.host != wantHost {
				t.Fatalf("got Host=%q, want %q", got.host, wantHost)
			}
			wantTarget := tc.wantWirePath
			if tc.wantQuery != "" {
				wantTarget += "?" + tc.wantQuery
			}
			if got.target != wantTarget {
				t.Fatalf("got wire target=%q, want %q", got.target, wantTarget)
			}
		})
	}
}

// Rule 2 & Rule 3: Conditional write rewrite, SigV4 re-sign, dual identities,
// presigned read conversion, unsigned 403 pass-through, and 409 -> 412 conflict mapping.
func TestRule2And3ConditionalWriteResignUnsignedAndConflict(t *testing.T) {
	var lastReq *http.Request
	var lastBody []byte
	var nextStatus int
	var nextBody string

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		lastReq = r.Clone(context.Background())
		lastReq.Host = r.Host
		lastBody = body
		w.Header().Set("Content-Type", "application/xml")
		w.Header().Set("Content-Length", strconv.Itoa(len(nextBody)))
		w.WriteHeader(nextStatus)
		_, _ = io.WriteString(w, nextBody)
	}))
	defer upstream.Close()

	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	h := NewHandler(cfg,
		WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())),
		WithClock(fixedClock),
		WithLogger(logger),
	)

	t.Run("PutObject If-None-Match:* -> x-oss-forbid-overwrite:true and 409->412", func(t *testing.T) {
		nextStatus = http.StatusConflict
		nextBody = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>FileAlreadyExists</Code><Message>object exists</Message></Error>`

		req := httptest.NewRequest(http.MethodPut, "/coworkerd-hz/do/state/item", strings.NewReader("payload"))
		req.RequestURI = "/coworkerd-hz/do/state/item"
		req.Header.Set("If-None-Match", "*")
		req.Header.Set("X-Amz-Content-Sha256", "239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5")
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusPreconditionFailed {
			t.Fatalf("got status %d, want 412", rec.Code)
		}
		if !strings.Contains(rec.Body.String(), "<Code>PreconditionFailed</Code>") {
			t.Fatalf("expected PreconditionFailed XML, got %s", rec.Body.String())
		}
		if gotCL := rec.Header().Get("Content-Length"); gotCL != strconv.Itoa(rec.Body.Len()) {
			t.Fatalf("Content-Length=%q does not match body len %d", gotCL, rec.Body.Len())
		}
		if lastReq.Header.Get("If-None-Match") != "" {
			t.Fatal("If-None-Match must be removed")
		}
		if lastReq.Header.Get("X-Oss-Forbid-Overwrite") != "true" {
			t.Fatal("X-Oss-Forbid-Overwrite: true must be set")
		}
		wantAuth := expectedSigV4Auth(
			http.MethodPut,
			"/do/state/item",
			"",
			"239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5",
			http.Header{"X-Oss-Forbid-Overwrite": {"true"}},
			"coworkerd-hz.oss-cn-hangzhou-internal.aliyuncs.com",
			"DEPLOY_AK", "DEPLOY_SK_TOP_SECRET", "cn-hangzhou", fixedClock(),
		)
		if lastReq.Header.Get("Authorization") != wantAuth {
			t.Fatalf("signature mismatch:\ngot:  %s\nwant: %s", lastReq.Header.Get("Authorization"), wantAuth)
		}
		if string(lastBody) != "payload" {
			t.Fatalf("unexpected body %q", string(lastBody))
		}
	})

	t.Run("CompleteMultipartUpload If-None-Match:* -> x-oss-forbid-overwrite:true and 409->412", func(t *testing.T) {
		nextStatus = http.StatusConflict
		nextBody = `<Error><Code>FileAlreadyExists</Code></Error>`

		req := httptest.NewRequest(http.MethodPost, "/coworkerd-hz/do/file?uploadId=up-1", strings.NewReader("<CompleteMultipartUpload/>"))
		req.RequestURI = "/coworkerd-hz/do/file?uploadId=up-1"
		req.Header.Set("If-None-Match", "*")
		req.Header.Set("X-Amz-Content-Sha256", "abc123")
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusPreconditionFailed {
			t.Fatalf("got status %d, want 412", rec.Code)
		}
		if lastReq.Header.Get("X-Oss-Forbid-Overwrite") != "true" {
			t.Fatal("X-Oss-Forbid-Overwrite must be set on CompleteMultipartUpload")
		}
		if !strings.Contains(lastReq.Header.Get("Authorization"), "x-oss-forbid-overwrite") {
			t.Fatalf("x-oss-forbid-overwrite must be in SignedHeaders: %s", lastReq.Header.Get("Authorization"))
		}
	})

	t.Run("409 ConditionalRequestConflict left unchanged", func(t *testing.T) {
		nextStatus = http.StatusConflict
		nextBody = `<Error><Code>ConditionalRequestConflict</Code></Error>`

		req := httptest.NewRequest(http.MethodPut, "/coworkerd-hz/do/k", strings.NewReader("x"))
		req.RequestURI = "/coworkerd-hz/do/k"
		req.Header.Set("If-None-Match", "*")
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusConflict {
			t.Fatalf("got status %d, want 409", rec.Code)
		}
		if rec.Body.String() != nextBody {
			t.Fatalf("body modified unexpectedly: %s", rec.Body.String())
		}
	})

	t.Run("UploadPart does not set x-oss-forbid-overwrite", func(t *testing.T) {
		nextStatus = http.StatusConflict
		nextBody = `<Error><Code>FileAlreadyExists</Code></Error>`

		req := httptest.NewRequest(http.MethodPut, "/coworkerd-hz/do/file?partNumber=1&uploadId=up-1", strings.NewReader("part"))
		req.RequestURI = "/coworkerd-hz/do/file?partNumber=1&uploadId=up-1"
		req.Header.Set("If-None-Match", "*")
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if lastReq.Header.Get("X-Oss-Forbid-Overwrite") != "" {
			t.Fatal("UploadPart must not get x-oss-forbid-overwrite")
		}
		if rec.Code != http.StatusConflict {
			t.Fatalf("non-rewritten 409 must remain 409, got %d", rec.Code)
		}
	})

	t.Run("presigned GET preserves Range/If-Match/If-None-Match and re-signs with READER_AK", func(t *testing.T) {
		nextStatus = http.StatusPartialContent
		nextBody = "abc"

		q := "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=READER_AK%2F20261230%2Fcn-hangzhou%2Fs3%2Faws4_request&X-Amz-Date=20261230T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Signature=SECRET_QUERY_SIG"
		req := httptest.NewRequest(http.MethodGet, "/coworkerd-hz/do/blob?"+q, nil)
		req.RequestURI = "/coworkerd-hz/do/blob?" + q
		req.Header.Set("Range", "bytes=0-2")
		req.Header.Set("If-Match", `"etag-1"`)
		req.Header.Set("If-None-Match", `"etag-2"`)

		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusPartialContent {
			t.Fatalf("got status %d, want 206", rec.Code)
		}
		if lastReq.URL.RawQuery != "" {
			t.Fatalf("expected X-Amz-* query params stripped, got %q", lastReq.URL.RawQuery)
		}
		if lastReq.Header.Get("Range") != "bytes=0-2" ||
			lastReq.Header.Get("If-Match") != `"etag-1"` ||
			lastReq.Header.Get("If-None-Match") != `"etag-2"` {
			t.Fatalf("conditional GET headers not preserved: %+v", lastReq.Header)
		}
		if !strings.Contains(lastReq.Header.Get("Authorization"), "Credential=READER_AK/") {
			t.Fatalf("expected READER_AK in Authorization, got %q", lastReq.Header.Get("Authorization"))
		}
	})

	t.Run("unsigned PUT/GET/HEAD pass through unsigned and preserve 403", func(t *testing.T) {
		for _, method := range []string{http.MethodPut, http.MethodGet, http.MethodHead} {
			nextStatus = http.StatusForbidden
			nextBody = ""
			req := httptest.NewRequest(method, "/coworkerd-hz/code/sha", nil)
			req.RequestURI = "/coworkerd-hz/code/sha"
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != http.StatusForbidden {
				t.Fatalf("%s unsigned got status %d, want 403", method, rec.Code)
			}
			if lastReq.Header.Get("Authorization") != "" {
				t.Fatalf("%s unsigned request must NOT be signed", method)
			}
			if strings.Contains(strings.ToLower(lastReq.URL.RawQuery), "x-amz-signature") {
				t.Fatalf("%s unsigned request must NOT gain X-Amz-Signature", method)
			}
			if lastReq.Host != "coworkerd-hz.oss-cn-hangzhou-internal.aliyuncs.com" {
				t.Fatalf("%s unsigned request Host not rewritten: %q", method, lastReq.Host)
			}
		}
	})

	// Ensure logs never leak secrets or presigned signatures.
	logs := logBuf.String()
	if len(logs) == 0 {
		t.Fatal("expected debug proxy_request logs to be captured for redaction check")
	}
	for _, secret := range []string{"DEPLOY_AK", "DEPLOY_SK_TOP_SECRET", "READER_AK", "READER_SK_TOP_SECRET", "SECRET_QUERY_SIG", "AWS4-HMAC-SHA256"} {
		if strings.Contains(logs, secret) {
			t.Fatalf("access log leaked sensitive value %q: %s", secret, logs)
		}
	}
}

// Rule 4: ListMultipartUploads pagination XML echo repair.
func TestRule4ListMultipartUploadsXMLPatch(t *testing.T) {
	cases := []struct {
		name           string
		inXML          string
		keyMarker      string
		uploadIDMarker string
		wantChanged    bool
		wantContains   []string
	}{
		{
			name: "empty pair tags filled with xml escaping",
			inXML: `<?xml version="1.0" encoding="UTF-8"?>` +
				`<ListMultipartUploadsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
				`<Bucket>coworkerd-hz</Bucket><Prefix>do/</Prefix>` +
				`<KeyMarker></KeyMarker><UploadIdMarker></UploadIdMarker>` +
				`<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`,
			keyMarker:      "do/a&b<c",
			uploadIDMarker: "up-123",
			wantChanged:    true,
			wantContains: []string{
				`<KeyMarker>do/a&amp;b&lt;c</KeyMarker>`,
				`<UploadIdMarker>up-123</UploadIdMarker>`,
				`xmlns="http://s3.amazonaws.com/doc/2006-03-01/"`,
			},
		},
		{
			name: "self-closing empty tags filled",
			inXML: `<ListMultipartUploadsResult>` +
				`<KeyMarker/><UploadIdMarker />` +
				`<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`,
			keyMarker:      "do/k1",
			uploadIDMarker: "u1",
			wantChanged:    true,
			wantContains: []string{
				`<KeyMarker>do/k1</KeyMarker>`,
				`<UploadIdMarker>u1</UploadIdMarker>`,
			},
		},
		{
			name: "non-empty markers preserved",
			inXML: `<ListMultipartUploadsResult>` +
				`<KeyMarker>already-set</KeyMarker><UploadIdMarker>u-set</UploadIdMarker>` +
				`</ListMultipartUploadsResult>`,
			keyMarker:      "do/k1",
			uploadIDMarker: "u1",
			wantChanged:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out, changed := PatchListMultipartUploadsXML([]byte(tc.inXML), tc.keyMarker, tc.uploadIDMarker)
			if changed != tc.wantChanged {
				t.Fatalf("got changed=%v, want %v (out=%s)", changed, tc.wantChanged, string(out))
			}
			for _, sub := range tc.wantContains {
				if !strings.Contains(string(out), sub) {
					t.Fatalf("expected %q in %s", sub, string(out))
				}
			}
		})
	}

	// End-to-end via Handler checking Content-Length update.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := `<?xml version="1.0" encoding="UTF-8"?><ListMultipartUploadsResult><KeyMarker></KeyMarker><UploadIdMarker></UploadIdMarker><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`
		w.Header().Set("Content-Type", "application/xml")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, body)
	}))
	defer upstream.Close()

	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())), WithClock(fixedClock))

	req := httptest.NewRequest(http.MethodGet, "/coworkerd-hz?uploads=&prefix=do%2F&key-marker=do%2Fa%26b&upload-id-marker=up-2", nil)
	req.RequestURI = "/coworkerd-hz?uploads=&prefix=do%2F&key-marker=do%2Fa%26b&upload-id-marker=up-2"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("got status %d, want 200", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "<KeyMarker>do/a&amp;b</KeyMarker>") ||
		!strings.Contains(rec.Body.String(), "<UploadIdMarker>up-2</UploadIdMarker>") {
		t.Fatalf("unexpected patched XML: %s", rec.Body.String())
	}
	if rec.Header().Get("Content-Length") != strconv.Itoa(rec.Body.Len()) {
		t.Fatalf("Content-Length=%q does not match len=%d", rec.Header().Get("Content-Length"), rec.Body.Len())
	}
}

// Rule 5: Optional CreateBucket fallback modes.
func TestRule5CreateBucketFallback(t *testing.T) {
	var lastReq *http.Request
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastReq = r.Clone(context.Background())
		lastReq.Host = r.Host
		if r.Header.Get("Authorization") == "" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	t.Run("head mode converts signed PUT /<bucket> to signed HEAD / and strips body headers/hash", func(t *testing.T) {
		cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackHead)
		h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())), WithClock(fixedClock))

		xmlBody := `<CreateBucketConfiguration><LocationConstraint>cn-hangzhou</LocationConstraint></CreateBucketConfiguration>`
		req := httptest.NewRequest(http.MethodPut, "/coworkerd-hz", strings.NewReader(xmlBody))
		req.RequestURI = "/coworkerd-hz"
		req.Header.Set("Content-Type", "application/xml")
		req.Header.Set("Content-Md5", "1B2M2Y8AsgTpgAmY7PhCfg==")
		req.Header.Set("Content-Encoding", "aws-chunked")
		req.Header.Set("Expect", "100-continue")
		req.Header.Set("X-Amz-Content-Sha256", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef")
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK || lastReq.Method != http.MethodHead {
			t.Fatalf("got code=%d method=%q", rec.Code, lastReq.Method)
		}
		for _, hdr := range []string{"Content-Md5", "Content-Type", "Content-Encoding", "Expect"} {
			if got := lastReq.Header.Get(hdr); got != "" {
				t.Fatalf("expected %s to be stripped on HEAD rewrite, got %q", hdr, got)
			}
		}
		if got := lastReq.Header.Get("X-Amz-Content-Sha256"); got != sigv4.EmptyPayloadSHA256 {
			t.Fatalf("got X-Amz-Content-Sha256=%q, want EmptyPayloadSHA256", got)
		}
		wantAuth := expectedSigV4Auth(
			http.MethodHead,
			"/",
			"",
			sigv4.EmptyPayloadSHA256,
			http.Header{},
			"coworkerd-hz.oss-cn-hangzhou-internal.aliyuncs.com",
			"DEPLOY_AK", "DEPLOY_SK_TOP_SECRET", "cn-hangzhou", fixedClock(),
		)
		if gotAuth := lastReq.Header.Get("Authorization"); gotAuth != wantAuth {
			t.Fatalf("HEAD rewrite signature mismatch:\ngot:  %s\nwant: %s", gotAuth, wantAuth)
		}

		// PUT /<bucket>?lifecycle must NOT be converted to HEAD.
		req2 := httptest.NewRequest(http.MethodPut, "/coworkerd-hz?lifecycle=", strings.NewReader("<LifecycleConfiguration/>"))
		req2.RequestURI = "/coworkerd-hz?lifecycle="
		req2.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
		rec2 := httptest.NewRecorder()
		h.ServeHTTP(rec2, req2)
		if lastReq.Method != http.MethodPut {
			t.Fatalf("PUT ?lifecycle should remain PUT, got %q", lastReq.Method)
		}
	})

	t.Run("ok mode returns 200 for signed PUT /<bucket>, enforces strict credentials, and still forwards unsigned", func(t *testing.T) {
		lastReq = nil
		cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOK)
		cfg.StrictCredentialMatch = true
		h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())), WithClock(fixedClock))

		// Unknown AK in strict mode must return 403 InvalidAccessKeyId without hitting upstream.
		reqBad := httptest.NewRequest(http.MethodPut, "/coworkerd-hz", nil)
		reqBad.RequestURI = "/coworkerd-hz"
		reqBad.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=UNKNOWN_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
		recBad := httptest.NewRecorder()
		h.ServeHTTP(recBad, reqBad)
		if recBad.Code != http.StatusForbidden || !strings.Contains(recBad.Body.String(), "<Code>InvalidAccessKeyId</Code>") || lastReq != nil {
			t.Fatalf("unknown AK in strict FallbackOK got code=%d body=%q lastReq=%v", recBad.Code, recBad.Body.String(), lastReq)
		}

		// Known AK returns 200 without hitting upstream.
		req := httptest.NewRequest(http.MethodPut, "/coworkerd-hz", nil)
		req.RequestURI = "/coworkerd-hz"
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || lastReq != nil {
			t.Fatalf("expected direct 200 without hitting upstream, got code=%d lastReq=%v", rec.Code, lastReq)
		}

		// Unsigned PUT /<bucket> still hits upstream unsigned and returns 403.
		reqUnsigned := httptest.NewRequest(http.MethodPut, "/coworkerd-hz", nil)
		reqUnsigned.RequestURI = "/coworkerd-hz"
		recUnsigned := httptest.NewRecorder()
		h.ServeHTTP(recUnsigned, reqUnsigned)
		if recUnsigned.Code != http.StatusForbidden || lastReq == nil || lastReq.Method != http.MethodPut || lastReq.Header.Get("Authorization") != "" {
			t.Fatalf("unsigned PUT /<bucket> got code=%d lastReq=%v", recUnsigned.Code, lastReq)
		}
	})
}

// Streaming: prove upstream receives bytes before client finishes writing (no full buffering).
func TestZeroBufferStreamingPassThrough(t *testing.T) {
	firstChunkSeen := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		buf := make([]byte, 32*1024)
		n, err := r.Body.Read(buf)
		if err != nil && err != io.EOF {
			t.Errorf("upstream read error: %v", err)
			return
		}
		if n > 0 {
			close(firstChunkSeen)
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())), WithClock(fixedClock))
	proxySrv := httptest.NewServer(h)
	defer proxySrv.Close()

	pr, pw := io.Pipe()
	req, err := http.NewRequest(http.MethodPut, proxySrv.URL+"/coworkerd-hz/do/large", pr)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = 4 * 1024 * 1024
	req.Header.Set("X-Amz-Content-Sha256", sigv4.UnsignedPayload)
	req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")

	done := make(chan error, 1)
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			done <- err
			return
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			done <- fmt.Errorf("unexpected status %d", resp.StatusCode)
			return
		}
		done <- nil
	}()

	// Write only 64 KiB first and confirm upstream receives it BEFORE the remaining bytes are written.
	chunk := bytes.Repeat([]byte("A"), 64*1024)
	if _, err := pw.Write(chunk); err != nil {
		t.Fatal(err)
	}
	select {
	case <-firstChunkSeen:
	case <-time.After(3 * time.Second):
		_ = pw.CloseWithError(errors.New("timeout waiting for streamed chunk"))
		t.Fatal("upstream did not receive initial chunk before upload completed (buffering detected)")
	}

	remaining := 4*1024*1024 - len(chunk)
	for remaining > 0 {
		n := len(chunk)
		if n > remaining {
			n = remaining
		}
		if _, err := pw.Write(chunk[:n]); err != nil {
			t.Fatal(err)
		}
		remaining -= n
	}
	_ = pw.Close()

	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// Concurrency: slow large upload must not block fast heartbeat PUT.
func TestConcurrentHeartbeatNotStarved(t *testing.T) {
	releaseSlow := make(chan struct{})
	slowStarted := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/slow") {
			close(slowStarted)
			<-releaseSlow
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())), WithClock(fixedClock))
	proxySrv := httptest.NewServer(h)
	defer proxySrv.Close()

	slowDone := make(chan struct{})
	go func() {
		defer close(slowDone)
		req, _ := http.NewRequest(http.MethodPut, proxySrv.URL+"/coworkerd-hz/do/slow", strings.NewReader("slow-body"))
		req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
		}
	}()

	<-slowStarted

	start := time.Now()
	hbReq, _ := http.NewRequest(http.MethodPut, proxySrv.URL+"/coworkerd-hz/members/n1/heartbeat", strings.NewReader("hb"))
	hbReq.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
	hbResp, err := http.DefaultClient.Do(hbReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = hbResp.Body.Close()
	if hbResp.StatusCode != http.StatusOK {
		t.Fatalf("heartbeat status=%d", hbResp.StatusCode)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("heartbeat took %v while slow upload was in flight", elapsed)
	}
	close(releaseSlow)
	<-slowDone
}

// No-retry: write methods (PUT/POST/DELETE) must hit upstream strictly once on 503, 500, and dropped connections.
func TestNoRetryOnWriteFailures(t *testing.T) {
	cases := []struct {
		name   string
		method string
		body   string
		mode   string
		want   int
	}{
		{"put 503", http.MethodPut, "data", "503", http.StatusServiceUnavailable},
		{"put empty 503", http.MethodPut, "", "503", http.StatusServiceUnavailable},
		{"post 500", http.MethodPost, "<xml/>", "500", http.StatusInternalServerError},
		{"delete drop", http.MethodDelete, "", "drop", http.StatusBadGateway},
		{"put drop", http.MethodPut, "data", "drop", http.StatusBadGateway},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var hits atomic.Int32
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				switch tc.mode {
				case "503":
					w.WriteHeader(http.StatusServiceUnavailable)
				case "500":
					w.WriteHeader(http.StatusInternalServerError)
				case "drop":
					hj, ok := w.(http.Hijacker)
					if ok {
						conn, _, err := hj.Hijack()
						if err == nil {
							_ = conn.Close()
							return
						}
					}
					w.WriteHeader(http.StatusInternalServerError)
				}
			}))
			defer upstream.Close()

			cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
			h := NewHandler(cfg, WithTransport(newDialRedirectTransport(cfg, upstream.Listener.Addr().String())), WithClock(fixedClock))

			var body io.Reader
			if tc.body != "" {
				body = strings.NewReader(tc.body)
			}
			req := httptest.NewRequest(tc.method, "/coworkerd-hz/do/k", body)
			req.RequestURI = "/coworkerd-hz/do/k"
			req.Header.Set("Authorization", "AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)

			if rec.Code != tc.want {
				t.Fatalf("got status %d, want %d", rec.Code, tc.want)
			}
			if got := hits.Load(); got != 1 {
				t.Fatalf("upstream hit %d times, want strictly 1 (no retries)", got)
			}
		})
	}
}

func TestEarly409ConflictDrainsLargeBodyForHalfDuplexClient(t *testing.T) {
	const bodySize = 4 * 1024 * 1024
	const conflictXML = `<Error><Code>FileAlreadyExists</Code></Error>`

	upstreamLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstreamLn.Close()

	// Mock OSS: read only request headers (never the 4 MiB body), immediately reply 409 and close.
	go func() {
		conn, err := upstreamLn.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		for {
			line, err := br.ReadString('\n')
			if err != nil || line == "\r\n" {
				break
			}
		}
		_, _ = fmt.Fprintf(conn,
			"HTTP/1.1 409 Conflict\r\nContent-Type: application/xml\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s",
			len(conflictXML), conflictXML,
		)
	}()

	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	h := NewHandler(cfg,
		WithTransport(newDialRedirectTransport(cfg, upstreamLn.Addr().String())),
		WithClock(fixedClock),
	)
	proxySrv := httptest.NewServer(h)
	defer proxySrv.Close()

	conn, err := net.Dial("tcp", proxySrv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))

	_, err = fmt.Fprintf(conn,
		"PUT /my-bucket/large/log HTTP/1.1\r\n"+
			"Host: 127.0.0.1:8333\r\n"+
			"Content-Length: %d\r\n"+
			"If-None-Match: *\r\n"+
			"X-Amz-Content-Sha256: %s\r\n"+
			"Authorization: AWS4-HMAC-SHA256 Credential=DEPLOY_AK/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host, Signature=old\r\n"+
			"Connection: close\r\n\r\n",
		bodySize, sigv4.UnsignedPayload,
	)
	if err != nil {
		t.Fatalf("failed writing request headers: %v", err)
	}

	// Write the entire 4 MiB body BEFORE reading a single byte of response (half-duplex client).
	chunk := bytes.Repeat([]byte("X"), 64*1024)
	remaining := bodySize
	for remaining > 0 {
		n := len(chunk)
		if n > remaining {
			n = remaining
		}
		if _, err := conn.Write(chunk[:n]); err != nil {
			t.Fatalf("half-duplex client write failed with %d bytes remaining: %v", remaining, err)
		}
		remaining -= n
	}

	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("failed reading response after writing full body: %v", err)
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("failed reading response body: %v", err)
	}
	if resp.StatusCode != http.StatusPreconditionFailed {
		t.Fatalf("got status %d, want 412 (body=%s)", resp.StatusCode, string(respBody))
	}
	if !strings.Contains(string(respBody), "<Code>PreconditionFailed</Code>") {
		t.Fatalf("expected PreconditionFailed XML, got %s", string(respBody))
	}
}

func TestHealthz(t *testing.T) {
	cfg := testConfig("http://oss-cn-hangzhou-internal.aliyuncs.com", config.FallbackOff)
	h := NewHandler(cfg)

	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	req.RequestURI = "/healthz"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("got status %d, want 200", rec.Code)
	}
	if strings.TrimSpace(rec.Body.String()) != `{"status":"ok"}` {
		t.Fatalf("unexpected healthz body: %q", rec.Body.String())
	}
}
