package config

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CreateBucketFallbackMode controls how signed PUT /<bucket> requests are handled.
type CreateBucketFallbackMode string

const (
	FallbackOff  CreateBucketFallbackMode = "off"
	FallbackHead CreateBucketFallbackMode = "head"
	FallbackOK   CreateBucketFallbackMode = "ok"
)

// Config holds runtime configuration for coworkerd-oss-proxy.
// Secrets are never included in LogValue output.
type Config struct {
	ListenAddr            string
	UpstreamURL           *url.URL
	Region                string
	DefaultAccessKey      string
	DefaultSecretKey      string
	Credentials           map[string]string
	StrictCredentialMatch bool
	AllowedBuckets        map[string]struct{}
	CreateBucketFallback  CreateBucketFallbackMode
	MaxIdleConnsPerHost   int
	IdleConnTimeout       time.Duration
	ResponseHeaderTimeout time.Duration
	DialTimeout           time.Duration
	TLSInsecureSkipVerify bool
	LogLevel              slog.Level
}

// LogValue implements slog.LogValuer while redacting all credentials.
func (c *Config) LogValue() slog.Value {
	upstream := ""
	if c.UpstreamURL != nil {
		upstream = c.UpstreamURL.Scheme + "://" + c.UpstreamURL.Host
	}
	return slog.GroupValue(
		slog.String("listen_addr", c.ListenAddr),
		slog.String("upstream_endpoint", upstream),
		slog.String("region", c.Region),
		slog.Int("credential_count", len(c.Credentials)),
		slog.Bool("strict_credential_match", c.StrictCredentialMatch),
		slog.Int("allowed_bucket_count", len(c.AllowedBuckets)),
		slog.String("create_bucket_fallback", string(c.CreateBucketFallback)),
		slog.Int("max_idle_conns_per_host", c.MaxIdleConnsPerHost),
		slog.Duration("idle_conn_timeout", c.IdleConnTimeout),
		slog.Duration("response_header_timeout", c.ResponseHeaderTimeout),
		slog.Duration("dial_timeout", c.DialTimeout),
		slog.Bool("tls_insecure_skip_verify", c.TLSInsecureSkipVerify),
		slog.String("log_level", c.LogLevel.String()),
	)
}

// LoadFromEnv loads proxy configuration strictly from environment variables.
func LoadFromEnv() (*Config, error) {
	return LoadFromLookup(os.LookupEnv)
}

// LoadFromLookup loads proxy configuration using the given environment lookup function.
func LoadFromLookup(lookup func(string) (string, bool)) (*Config, error) {
	get := func(key string) string {
		v, _ := lookup(key)
		return strings.TrimSpace(v)
	}
	getFallback := func(keys ...string) string {
		for _, k := range keys {
			if v := get(k); v != "" {
				return v
			}
		}
		return ""
	}

	listenAddr := get("OSS_PROXY_LISTEN_ADDR")
	if listenAddr == "" {
		listenAddr = "127.0.0.1:8333"
	}

	rawEndpoint := get("OSS_UPSTREAM_ENDPOINT")
	if rawEndpoint == "" {
		return nil, fmt.Errorf("OSS_UPSTREAM_ENDPOINT is required")
	}
	upstreamURL, err := parseUpstreamEndpoint(rawEndpoint)
	if err != nil {
		return nil, err
	}

	region := get("OSS_REGION")
	if region == "" {
		region = "cn-hangzhou"
	}

	creds := make(map[string]string)

	// Default deploy identity.
	defaultAK := getFallback("OSS_ACCESS_KEY_ID", "AWS_ACCESS_KEY_ID")
	defaultSK := getFallback("OSS_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY")
	if (defaultAK == "") != (defaultSK == "") {
		return nil, fmt.Errorf("both access key and secret key must be set for OSS_ACCESS_KEY_ID/OSS_SECRET_ACCESS_KEY (or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)")
	}
	if defaultAK != "" {
		creds[defaultAK] = defaultSK
	}

	// Optional read/node identity (preserves deploy vs node RAM policy checks during coworkerd check storage).
	readAK := getFallback("OSS_READ_ACCESS_KEY_ID", "COWORKERD_READ_ACCESS_KEY")
	readSK := getFallback("OSS_READ_SECRET_ACCESS_KEY", "COWORKERD_READ_SECRET_KEY")
	if (readAK == "") != (readSK == "") {
		return nil, fmt.Errorf("both read access key and read secret key must be set for OSS_READ_ACCESS_KEY_ID/OSS_READ_SECRET_ACCESS_KEY (or COWORKERD_READ_ACCESS_KEY/COWORKERD_READ_SECRET_KEY)")
	}
	if readAK != "" {
		creds[readAK] = readSK
	}

	// Optional multi-identity JSON map.
	if rawJSON := get("OSS_CREDENTIALS_JSON"); rawJSON != "" {
		var extra map[string]string
		if err := json.Unmarshal([]byte(rawJSON), &extra); err != nil {
			return nil, fmt.Errorf("invalid OSS_CREDENTIALS_JSON: must be a JSON object mapping access key to secret key")
		}
		keys := make([]string, 0, len(extra))
		for ak := range extra {
			keys = append(keys, ak)
		}
		sort.Strings(keys)
		for _, rawAK := range keys {
			ak := strings.TrimSpace(rawAK)
			sk := strings.TrimSpace(extra[rawAK])
			if ak == "" || sk == "" {
				return nil, fmt.Errorf("invalid OSS_CREDENTIALS_JSON: access key and secret key must be non-empty")
			}
			creds[ak] = sk
			if defaultAK == "" {
				defaultAK = ak
				defaultSK = sk
			}
		}
	}

	if len(creds) == 0 {
		return nil, fmt.Errorf("at least one OSS credential pair is required (OSS_ACCESS_KEY_ID/OSS_SECRET_ACCESS_KEY, AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, or OSS_CREDENTIALS_JSON)")
	}

	strictMatch, err := parseBool(get("OSS_STRICT_CREDENTIAL_MATCH"), false, "OSS_STRICT_CREDENTIAL_MATCH")
	if err != nil {
		return nil, err
	}

	allowedBuckets, err := parseAllowedBuckets(get("OSS_ALLOWED_BUCKETS"))
	if err != nil {
		return nil, err
	}

	fallbackMode, err := parseCreateBucketFallback(get("OSS_CREATE_BUCKET_FALLBACK"))
	if err != nil {
		return nil, err
	}

	maxIdle, err := parsePositiveInt(get("OSS_UPSTREAM_MAX_IDLE_CONNS_PER_HOST"), 128, "OSS_UPSTREAM_MAX_IDLE_CONNS_PER_HOST")
	if err != nil {
		return nil, err
	}

	idleTimeout, err := parsePositiveDuration(get("OSS_UPSTREAM_IDLE_CONN_TIMEOUT"), 18*time.Second, "OSS_UPSTREAM_IDLE_CONN_TIMEOUT")
	if err != nil {
		return nil, err
	}

	respHeaderTimeout, err := parsePositiveDuration(get("OSS_UPSTREAM_RESPONSE_HEADER_TIMEOUT"), 60*time.Second, "OSS_UPSTREAM_RESPONSE_HEADER_TIMEOUT")
	if err != nil {
		return nil, err
	}

	dialTimeout, err := parsePositiveDuration(get("OSS_UPSTREAM_DIAL_TIMEOUT"), 10*time.Second, "OSS_UPSTREAM_DIAL_TIMEOUT")
	if err != nil {
		return nil, err
	}

	tlsInsecure, err := parseBool(get("OSS_TLS_INSECURE_SKIP_VERIFY"), false, "OSS_TLS_INSECURE_SKIP_VERIFY")
	if err != nil {
		return nil, err
	}

	logLevel, err := parseLogLevel(get("OSS_PROXY_LOG_LEVEL"))
	if err != nil {
		return nil, err
	}

	return &Config{
		ListenAddr:            listenAddr,
		UpstreamURL:           upstreamURL,
		Region:                region,
		DefaultAccessKey:      defaultAK,
		DefaultSecretKey:      defaultSK,
		Credentials:           creds,
		StrictCredentialMatch: strictMatch,
		AllowedBuckets:        allowedBuckets,
		CreateBucketFallback:  fallbackMode,
		MaxIdleConnsPerHost:   maxIdle,
		IdleConnTimeout:       idleTimeout,
		ResponseHeaderTimeout: respHeaderTimeout,
		DialTimeout:           dialTimeout,
		TLSInsecureSkipVerify: tlsInsecure,
		LogLevel:              logLevel,
	}, nil
}

// ResolveCredential returns the signing access key and secret key for an incoming access key.
func (c *Config) ResolveCredential(incomingAK string) (ak, sk string, ok bool) {
	if incomingAK != "" {
		if secret, found := c.Credentials[incomingAK]; found {
			return incomingAK, secret, true
		}
	}
	if !c.StrictCredentialMatch && c.DefaultAccessKey != "" {
		return c.DefaultAccessKey, c.DefaultSecretKey, true
	}
	return "", "", false
}

// IsBucketAllowed reports whether the bucket is allowed by OSS_ALLOWED_BUCKETS (empty means all valid buckets).
func (c *Config) IsBucketAllowed(bucket string) bool {
	if len(c.AllowedBuckets) == 0 {
		return true
	}
	_, ok := c.AllowedBuckets[bucket]
	return ok
}

// ValidateBucketName validates an S3/OSS bucket name to prevent host-header injection.
func ValidateBucketName(bucket string) bool {
	if len(bucket) < 3 || len(bucket) > 63 {
		return false
	}
	isAlnum := func(b byte) bool {
		return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
	}
	if !isAlnum(bucket[0]) || !isAlnum(bucket[len(bucket)-1]) {
		return false
	}
	prevDot := false
	for i := 0; i < len(bucket); i++ {
		b := bucket[i]
		if isAlnum(b) || b == '-' {
			prevDot = false
			continue
		}
		if b == '.' {
			if prevDot {
				return false
			}
			prevDot = true
			continue
		}
		return false
	}
	return true
}

func parseUpstreamEndpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("invalid OSS_UPSTREAM_ENDPOINT: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("invalid OSS_UPSTREAM_ENDPOINT: scheme must be http or https")
	}
	if u.Host == "" || u.Hostname() == "" {
		return nil, fmt.Errorf("invalid OSS_UPSTREAM_ENDPOINT: host is required")
	}
	if u.User != nil {
		return nil, fmt.Errorf("invalid OSS_UPSTREAM_ENDPOINT: userinfo is not allowed")
	}
	if u.Path != "" && u.Path != "/" {
		return nil, fmt.Errorf("invalid OSS_UPSTREAM_ENDPOINT: path is not allowed")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("invalid OSS_UPSTREAM_ENDPOINT: query and fragment are not allowed")
	}
	u.Path = ""
	u.RawPath = ""
	return u, nil
}

func parseAllowedBuckets(raw string) (map[string]struct{}, error) {
	out := make(map[string]struct{})
	if raw == "" {
		return out, nil
	}
	for _, part := range strings.Split(raw, ",") {
		b := strings.TrimSpace(part)
		if b == "" {
			continue
		}
		if !ValidateBucketName(b) {
			return nil, fmt.Errorf("invalid bucket name in OSS_ALLOWED_BUCKETS: %q", b)
		}
		out[b] = struct{}{}
	}
	return out, nil
}

func parseCreateBucketFallback(raw string) (CreateBucketFallbackMode, error) {
	switch strings.ToLower(raw) {
	case "", "off", "false":
		return FallbackOff, nil
	case "head", "true":
		return FallbackHead, nil
	case "ok", "noop":
		return FallbackOK, nil
	default:
		return "", fmt.Errorf("invalid OSS_CREATE_BUCKET_FALLBACK: %q (expected off, head, or ok)", raw)
	}
}

func parseBool(raw string, def bool, name string) (bool, error) {
	if raw == "" {
		return def, nil
	}
	v, err := strconv.ParseBool(raw)
	if err != nil {
		return false, fmt.Errorf("invalid %s: %q", name, raw)
	}
	return v, nil
}

func parsePositiveInt(raw string, def int, name string) (int, error) {
	if raw == "" {
		return def, nil
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 1 {
		return 0, fmt.Errorf("invalid %s: must be integer >= 1", name)
	}
	return v, nil
}

func parsePositiveDuration(raw string, def time.Duration, name string) (time.Duration, error) {
	if raw == "" {
		return def, nil
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d <= 0 {
		return 0, fmt.Errorf("invalid %s: must be a positive duration", name)
	}
	return d, nil
}

func parseLogLevel(raw string) (slog.Level, error) {
	switch strings.ToLower(raw) {
	case "", "info":
		return slog.LevelInfo, nil
	case "debug":
		return slog.LevelDebug, nil
	case "warn", "warning":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	default:
		return 0, fmt.Errorf("invalid OSS_PROXY_LOG_LEVEL: %q (expected debug, info, warn, or error)", raw)
	}
}
