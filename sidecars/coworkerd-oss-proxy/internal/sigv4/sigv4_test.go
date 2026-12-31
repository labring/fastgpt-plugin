package sigv4

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestDetectAuth(t *testing.T) {
	t.Run("unsigned", func(t *testing.T) {
		mode, ak := DetectAuth(http.Header{}, "list-type=2&prefix=cluster%2F")
		if mode != AuthNone || ak != "" {
			t.Fatalf("got (%v, %q), want (none, \"\")", mode, ak)
		}
	})

	t.Run("header sigv4", func(t *testing.T) {
		h := http.Header{}
		h.Set("Authorization", "AWS4-HMAC-SHA256 Credential=AKIDTEST/20261230/cn-hangzhou/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=deadbeef")
		mode, ak := DetectAuth(h, "")
		if mode != AuthHeader || ak != "AKIDTEST" {
			t.Fatalf("got (%v, %q), want (header, AKIDTEST)", mode, ak)
		}
	})

	t.Run("presigned query", func(t *testing.T) {
		q := "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=READAK%2F20261230%2Fcn-hangzhou%2Fs3%2Faws4_request&X-Amz-Date=20261230T000000Z&X-Amz-Expires=60&X-Amz-SignedHeaders=host&X-Amz-Signature=abcd"
		mode, ak := DetectAuth(http.Header{}, q)
		if mode != AuthQuery || ak != "READAK" {
			t.Fatalf("got (%v, %q), want (query, READAK)", mode, ak)
		}
	})
}

func TestCleanAndCanonicalizeQuery(t *testing.T) {
	raw := "uploads&prefix=a%2Bb%2Fc&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=1234&key-marker=do%2Fa+b&max-uploads=100"
	canonical, params, err := CleanAndCanonicalizeQuery(raw)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := "key-marker=do%2Fa%2Bb&max-uploads=100&prefix=a%2Bb%2Fc&uploads="
	if canonical != want {
		t.Fatalf("got canonical=%q, want %q", canonical, want)
	}
	if len(params) != 4 {
		t.Fatalf("got %d params, want 4: %+v", len(params), params)
	}
	for _, p := range params {
		if p.Key == "key-marker" && p.Value != "do/a+b" {
			t.Fatalf("expected literal '+' preserved in key-marker, got %q", p.Value)
		}
	}
}

func TestSignRequestIncludesOSSForbidOverwriteAndPreservesRawURI(t *testing.T) {
	now := time.Date(2026, 12, 30, 8, 15, 30, 0, time.UTC)
	req, err := http.NewRequest(http.MethodPut, "https://my-bucket.oss-cn-hangzhou-internal.aliyuncs.com/a/%2E%2E//x", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Host = "my-bucket.oss-cn-hangzhou-internal.aliyuncs.com"
	req.Header.Set("X-Oss-Forbid-Overwrite", "true")
	req.Header.Set("Content-Md5", "1B2M2Y8AsgTpgAmY7PhCfg==")

	payloadHash := EmptyPayloadSHA256
	SignRequest(req, "/a/%2E%2E//x", "uploadId=abc", payloadHash, "AK123", "SK456", "cn-hangzhou", now)

	auth := req.Header.Get("Authorization")
	if !strings.Contains(auth, "Credential=AK123/20261230/cn-hangzhou/s3/aws4_request") {
		t.Fatalf("unexpected credential scope in %q", auth)
	}
	wantSignedHeaders := "content-md5;host;x-amz-content-sha256;x-amz-date;x-oss-forbid-overwrite"
	if !strings.Contains(auth, "SignedHeaders="+wantSignedHeaders) {
		t.Fatalf("expected SignedHeaders=%s in %q", wantSignedHeaders, auth)
	}

	// Independently verify AWS4-HMAC-SHA256 signature.
	canonicalHeaders := "" +
		"content-md5:1B2M2Y8AsgTpgAmY7PhCfg==\n" +
		"host:my-bucket.oss-cn-hangzhou-internal.aliyuncs.com\n" +
		"x-amz-content-sha256:" + payloadHash + "\n" +
		"x-amz-date:20261230T081530Z\n" +
		"x-oss-forbid-overwrite:true\n"
	canonicalRequest := "PUT\n/a/%2E%2E//x\nuploadId=abc\n" + canonicalHeaders + "\n" + wantSignedHeaders + "\n" + payloadHash
	crSum := sha256.Sum256([]byte(canonicalRequest))
	stringToSign := "AWS4-HMAC-SHA256\n20261230T081530Z\n20261230/cn-hangzhou/s3/aws4_request\n" + hex.EncodeToString(crSum[:])

	mac := func(key []byte, data string) []byte {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(data))
		return h.Sum(nil)
	}
	k := mac(mac(mac(mac([]byte("AWS4SK456"), "20261230"), "cn-hangzhou"), "s3"), "aws4_request")
	wantSig := hex.EncodeToString(mac(k, stringToSign))
	if !strings.Contains(auth, "Signature="+wantSig) {
		t.Fatalf("signature mismatch: got %q, want %s", auth, wantSig)
	}
}
