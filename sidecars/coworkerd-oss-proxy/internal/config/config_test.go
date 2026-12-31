package config

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"
	"time"
)

func lookupFromMap(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) {
		v, ok := m[k]
		return v, ok
	}
}

func TestLoadFromLookupDefaultsAndFallbacks(t *testing.T) {
	cfg, err := LoadFromLookup(lookupFromMap(map[string]string{
		"OSS_UPSTREAM_ENDPOINT":     "https://oss-cn-hangzhou-internal.aliyuncs.com",
		"AWS_ACCESS_KEY_ID":         "deploy-ak",
		"AWS_SECRET_ACCESS_KEY":     "deploy-sk-secret",
		"COWORKERD_READ_ACCESS_KEY": "reader-ak",
		"COWORKERD_READ_SECRET_KEY": "reader-sk-secret",
	}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.ListenAddr != "127.0.0.1:8333" {
		t.Fatalf("got ListenAddr=%q, want 127.0.0.1:8333", cfg.ListenAddr)
	}
	if cfg.Region != "cn-hangzhou" {
		t.Fatalf("got Region=%q, want cn-hangzhou", cfg.Region)
	}
	if cfg.MaxIdleConnsPerHost != 128 {
		t.Fatalf("got MaxIdleConnsPerHost=%d, want 128", cfg.MaxIdleConnsPerHost)
	}
	if cfg.IdleConnTimeout != 18*time.Second {
		t.Fatalf("got IdleConnTimeout=%v, want 18s", cfg.IdleConnTimeout)
	}
	if cfg.CreateBucketFallback != FallbackOff {
		t.Fatalf("got CreateBucketFallback=%q, want off", cfg.CreateBucketFallback)
	}
	if ak, sk, ok := cfg.ResolveCredential("deploy-ak"); !ok || ak != "deploy-ak" || sk != "deploy-sk-secret" {
		t.Fatalf("deploy credential resolution failed: %v %q %q", ok, ak, sk)
	}
	if ak, sk, ok := cfg.ResolveCredential("reader-ak"); !ok || ak != "reader-ak" || sk != "reader-sk-secret" {
		t.Fatalf("reader credential resolution failed: %v %q %q", ok, ak, sk)
	}
	if ak, sk, ok := cfg.ResolveCredential("unknown-ak"); !ok || ak != "deploy-ak" || sk != "deploy-sk-secret" {
		t.Fatalf("expected fallback to default credential when strict=false: %v %q %q", ok, ak, sk)
	}

	// Ensure LogValue redacts all secrets.
	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, nil))
	logger.Info("cfg", slog.Any("config", cfg))
	logged := buf.String()
	for _, secret := range []string{"deploy-ak", "deploy-sk-secret", "reader-ak", "reader-sk-secret"} {
		if strings.Contains(logged, secret) {
			t.Fatalf("logged config leaked credential %q: %s", secret, logged)
		}
	}
}

func TestLoadFromLookupCredentialsJSONAndStrictMode(t *testing.T) {
	cfg, err := LoadFromLookup(lookupFromMap(map[string]string{
		"OSS_UPSTREAM_ENDPOINT":       "https://oss-cn-hangzhou-internal.aliyuncs.com",
		"OSS_CREDENTIALS_JSON":        `{"ak1":"sk1","ak2":"sk2"}`,
		"OSS_STRICT_CREDENTIAL_MATCH": "true",
		"OSS_ALLOWED_BUCKETS":         "bucket-one, bucket.two",
		"OSS_CREATE_BUCKET_FALLBACK":  "head",
	}))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if _, _, ok := cfg.ResolveCredential("unknown"); ok {
		t.Fatal("expected unknown AK to be rejected in strict mode")
	}
	if ak, sk, ok := cfg.ResolveCredential("ak2"); !ok || ak != "ak2" || sk != "sk2" {
		t.Fatalf("expected ak2 resolution, got %v %q %q", ok, ak, sk)
	}
	if !cfg.IsBucketAllowed("bucket-one") || !cfg.IsBucketAllowed("bucket.two") || cfg.IsBucketAllowed("other") {
		t.Fatal("allowed bucket check mismatch")
	}
	if cfg.CreateBucketFallback != FallbackHead {
		t.Fatalf("got fallback=%q, want head", cfg.CreateBucketFallback)
	}
}

func TestLoadFromLookupDeterministicDefaultFromCredentialsJSON(t *testing.T) {
	rawJSON := `{"zk-ak":"sk-z","ak-first":"sk-1","mk-ak":"sk-m","bk-ak":"sk-b"}`
	for i := 0; i < 20; i++ {
		cfg, err := LoadFromLookup(lookupFromMap(map[string]string{
			"OSS_UPSTREAM_ENDPOINT": "https://oss-cn-hangzhou-internal.aliyuncs.com",
			"OSS_CREDENTIALS_JSON":  rawJSON,
		}))
		if err != nil {
			t.Fatalf("unexpected error on iteration %d: %v", i, err)
		}
		if cfg.DefaultAccessKey != "ak-first" || cfg.DefaultSecretKey != "sk-1" {
			t.Fatalf("iteration %d: got default (%q, %q), want (ak-first, sk-1)", i, cfg.DefaultAccessKey, cfg.DefaultSecretKey)
		}
	}
}

func TestLoadFromLookupValidationErrors(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
	}{
		{
			name: "missing endpoint",
			env:  map[string]string{"OSS_ACCESS_KEY_ID": "a", "OSS_SECRET_ACCESS_KEY": "b"},
		},
		{
			name: "bad scheme",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "ftp://oss.example.com", "OSS_ACCESS_KEY_ID": "a", "OSS_SECRET_ACCESS_KEY": "b"},
		},
		{
			name: "endpoint with path",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "https://oss.example.com/prefix", "OSS_ACCESS_KEY_ID": "a", "OSS_SECRET_ACCESS_KEY": "b"},
		},
		{
			name: "half configured key",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "https://oss.example.com", "OSS_ACCESS_KEY_ID": "a"},
		},
		{
			name: "no credentials",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "https://oss.example.com"},
		},
		{
			name: "invalid fallback mode",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "https://oss.example.com", "OSS_ACCESS_KEY_ID": "a", "OSS_SECRET_ACCESS_KEY": "b", "OSS_CREATE_BUCKET_FALLBACK": "maybe"},
		},
		{
			name: "invalid bucket name in allowlist",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "https://oss.example.com", "OSS_ACCESS_KEY_ID": "a", "OSS_SECRET_ACCESS_KEY": "b", "OSS_ALLOWED_BUCKETS": "UPPER_CASE"},
		},
		{
			name: "invalid idle conns",
			env:  map[string]string{"OSS_UPSTREAM_ENDPOINT": "https://oss.example.com", "OSS_ACCESS_KEY_ID": "a", "OSS_SECRET_ACCESS_KEY": "b", "OSS_UPSTREAM_MAX_IDLE_CONNS_PER_HOST": "0"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := LoadFromLookup(lookupFromMap(tc.env)); err == nil {
				t.Fatalf("expected error for case %q, got nil", tc.name)
			}
		})
	}
}

func TestValidateBucketName(t *testing.T) {
	valid := []string{"abc", "coworkerd-prod-hz", "my.bucket.123", "a0b"}
	for _, b := range valid {
		if !ValidateBucketName(b) {
			t.Errorf("expected %q to be valid", b)
		}
	}
	invalid := []string{"", "ab", "UPPER", "has_underscore", "-lead", "trail-", "a..b", "a/b", "a:80", "a b", strings.Repeat("a", 64)}
	for _, b := range invalid {
		if ValidateBucketName(b) {
			t.Errorf("expected %q to be invalid", b)
		}
	}
}
